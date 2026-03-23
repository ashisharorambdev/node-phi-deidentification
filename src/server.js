const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { z } = require("zod");

const app = express();
app.use(express.json({ limit: "2mb" }));

const DATA_DIR = path.join(__dirname, "..", "data");
const CSV_PATH = path.join(DATA_DIR, "records.csv");
const RULES_PATH = path.join(__dirname, "..", "config", "deid-rules.json");

const INPUT_TYPES = ["json", "nested_json", "patient_note"];

async function ensureCsv() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    await fs.access(CSV_PATH);
  } catch {
    const header = "id,inputType,createdAt,updatedAt,data\n";
    await fs.writeFile(CSV_PATH, header, "utf8");
  }
}

async function loadRules() {
  const content = await fs.readFile(RULES_PATH, "utf8");
  const parsed = JSON.parse(content);

  return {
    redactByKey: parsed.redactByKey || {},
    stringPatterns: Array.isArray(parsed.stringPatterns)
      ? parsed.stringPatterns
      : [],
  };
}

function csvEscape(value) {
  const stringValue = String(value ?? "");
  const escaped = stringValue.replace(/"/g, '""');
  return `"${escaped}"`;
}

function toCsvLine(record) {
  return (
    [
      csvEscape(record.id),
      csvEscape(record.inputType || "json"),
      csvEscape(record.createdAt),
      csvEscape(record.updatedAt),
      csvEscape(JSON.stringify(record.data)),
    ].join(",") + "\n"
  );
}

function parseCsvLine(line) {
  const values = [];
  let current = "";
  let i = 0;
  let inQuotes = false;

  while (i < line.length) {
    const char = line[i];

    if (inQuotes) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i += 2;
        continue;
      }

      if (char === '"') {
        inQuotes = false;
        i += 1;
        continue;
      }

      current += char;
      i += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }

    if (char === ",") {
      values.push(current);
      current = "";
      i += 1;
      continue;
    }

    current += char;
    i += 1;
  }

  values.push(current);
  return values;
}

async function readRecords() {
  await ensureCsv();
  const content = await fs.readFile(CSV_PATH, "utf8");
  const lines = content.split("\n").filter(Boolean);

  if (lines.length <= 1) {
    return [];
  }

  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const legacyFormat = values.length === 4;
    const [id, inputType, createdAt, updatedAt, dataString] = legacyFormat
      ? [values[0], "json", values[1], values[2], values[3]]
      : values;

    return {
      id,
      inputType: inputType || "json",
      createdAt,
      updatedAt,
      data: JSON.parse(dataString || "{}"),
    };
  });
}

async function writeRecords(records) {
  await ensureCsv();
  const header = "id,inputType,createdAt,updatedAt,data\n";
  const body = records.map(toCsvLine).join("");
  await fs.writeFile(CSV_PATH, header + body, "utf8");
}

async function appendRecord(record) {
  await ensureCsv();
  await fs.appendFile(CSV_PATH, toCsvLine(record), "utf8");
}

function deepMerge(target, source) {
  if (Array.isArray(source)) {
    return source.slice();
  }

  if (!source || typeof source !== "object") {
    return source;
  }

  const base =
    target && typeof target === "object" && !Array.isArray(target)
      ? { ...target }
      : {};

  for (const [key, value] of Object.entries(source)) {
    base[key] = deepMerge(base[key], value);
  }

  return base;
}

function deidentifyString(value, rules) {
  return rules.stringPatterns.reduce((output, rule) => {
    const regex = new RegExp(rule.pattern, rule.flags || "g");
    return output.replace(regex, rule.replaceWith || "[REDACTED]");
  }, value);
}

function deidentifyData(input, rules) {
  if (typeof input === "string") {
    return deidentifyString(input, rules);
  }

  if (Array.isArray(input)) {
    return input.map((item) => deidentifyData(item, rules));
  }

  if (input && typeof input === "object") {
    const result = {};

    for (const [key, value] of Object.entries(input)) {
      const normalizedKey = key.toLowerCase();
      if (
        Object.prototype.hasOwnProperty.call(rules.redactByKey, normalizedKey)
      ) {
        result[key] = rules.redactByKey[normalizedKey];
      } else {
        result[key] = deidentifyData(value, rules);
      }
    }

    return result;
  }

  return input;
}

const createRecordSchema = z.discriminatedUnion("inputType", [
  z.object({
    inputType: z.literal("patient_note"),
    payload: z.string().min(1),
  }),
  z.object({
    inputType: z.literal("json"),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    inputType: z.literal("nested_json"),
    payload: z.record(z.string(), z.unknown()),
  }),
]);

const patchRecordSchema = z
  .object({
    inputType: z.enum(INPUT_TYPES).optional(),
    payload: z
      .union([z.record(z.string(), z.unknown()), z.string()])
      .optional(),
  })
  .refine(
    (data) => data.inputType !== undefined || data.payload !== undefined,
    {
      message: "At least one of inputType or payload is required.",
    },
  );

function buildValidationMessage(error) {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
}

function deidentifyByInputType(inputType, payload, rules) {
  if (inputType === "patient_note") {
    return deidentifyString(payload, rules);
  }

  return deidentifyData(payload, rules);
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/records", async (req, res) => {
  const parsed = createRecordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: buildValidationMessage(parsed.error) });
  }

  const rules = await loadRules();
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    inputType: parsed.data.inputType,
    data: deidentifyByInputType(
      parsed.data.inputType,
      parsed.data.payload,
      rules,
    ),
  };

  await appendRecord(record);
  return res.status(201).json(record);
});

app.patch("/records/:id", async (req, res) => {
  const parsed = patchRecordSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ error: buildValidationMessage(parsed.error) });
  }

  const rules = await loadRules();
  const records = await readRecords();
  const index = records.findIndex((record) => record.id === req.params.id);

  if (index < 0) {
    return res.status(404).json({ error: "Record not found." });
  }

  const currentInputType = records[index].inputType || "json";
  const nextInputType = parsed.data.inputType || currentInputType;

  if (
    parsed.data.payload !== undefined &&
    nextInputType === "patient_note" &&
    typeof parsed.data.payload !== "string"
  ) {
    return res
      .status(400)
      .json({
        error: "payload must be a string when inputType is patient_note.",
      });
  }

  if (
    parsed.data.payload !== undefined &&
    nextInputType !== "patient_note" &&
    (typeof parsed.data.payload !== "object" ||
      Array.isArray(parsed.data.payload) ||
      parsed.data.payload === null)
  ) {
    return res
      .status(400)
      .json({
        error: "payload must be a JSON object for json or nested_json.",
      });
  }

  let nextData = records[index].data;

  if (parsed.data.payload !== undefined) {
    const sanitizedPayload = deidentifyByInputType(
      nextInputType,
      parsed.data.payload,
      rules,
    );
    nextData =
      nextInputType === "patient_note"
        ? sanitizedPayload
        : deepMerge(records[index].data, sanitizedPayload);
  }

  records[index] = {
    ...records[index],
    updatedAt: new Date().toISOString(),
    inputType: nextInputType,
    data: nextData,
  };

  await writeRecords(records);
  return res.json(records[index]);
});

app.get("/records", async (_req, res) => {
  const records = await readRecords();
  return res.json(records);
});

app.get("/records/:id", async (req, res) => {
  const records = await readRecords();
  const record = records.find((item) => item.id === req.params.id);

  if (!record) {
    return res.status(404).json({ error: "Record not found." });
  }

  return res.json(record);
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Unexpected server error." });
});

const PORT = process.env.PORT || 9100;

ensureCsv()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`API running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize storage:", err);
    process.exit(1);
  });
