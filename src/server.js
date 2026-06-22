const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { z } = require("zod");
const { parseStringPromise, Builder } = require("xml2js");
const { extractText: pdfExtractText } = require("unpdf");
const mammoth = require("mammoth");

const app = express();
app.use(express.json({ limit: "25mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

const DATA_DIR = path.join(__dirname, "..", "data");
const CSV_PATH = path.join(DATA_DIR, "records.csv");
const RULES_PATH = path.join(__dirname, "..", "config", "deid-rules.json");

const INPUT_TYPES = ["json", "nested_json", "patient_note", "xml", "pdf", "docx"];
// Types whose de-identified output is a plain string (PATCH replaces instead of merging).
const TEXT_OUTPUT_TYPES = new Set(["patient_note", "xml", "pdf", "docx"]);

const CSV_HEADER = "id,inputType,createdAt,updatedAt,redactions,data\n";

async function ensureCsv() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    await fs.access(CSV_PATH);
  } catch {
    await fs.writeFile(CSV_PATH, CSV_HEADER, "utf8");
  }
}

let rulesCache = { mtimeMs: -1, rules: null };

async function loadRules() {
  const stat = await fs.stat(RULES_PATH);

  if (rulesCache.rules && stat.mtimeMs === rulesCache.mtimeMs) {
    return rulesCache.rules;
  }

  const parsed = JSON.parse(await fs.readFile(RULES_PATH, "utf8"));
  const rules = {
    redactByKey: parsed.redactByKey || {},
    stringPatterns: (Array.isArray(parsed.stringPatterns)
      ? parsed.stringPatterns
      : []
    ).map((rule) => ({
      regex: new RegExp(rule.pattern, rule.flags || "g"),
      replaceWith: rule.replaceWith || "[REDACTED]",
    })),
  };

  rulesCache = { mtimeMs: stat.mtimeMs, rules };
  return rules;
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
      csvEscape(record.redactions ?? 0),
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

function fromCsvValues(values) {
  // Three on-disk generations: 4 columns (no inputType/redactions),
  // 5 columns (no redactions), 6 columns (current).
  if (values.length === 4) {
    const [id, createdAt, updatedAt, dataString] = values;
    return { id, inputType: "json", createdAt, updatedAt, redactions: 0, dataString };
  }

  if (values.length === 5) {
    const [id, inputType, createdAt, updatedAt, dataString] = values;
    return { id, inputType: inputType || "json", createdAt, updatedAt, redactions: 0, dataString };
  }

  const [id, inputType, createdAt, updatedAt, redactions, dataString] = values;
  return {
    id,
    inputType: inputType || "json",
    createdAt,
    updatedAt,
    redactions: Number(redactions) || 0,
    dataString,
  };
}

async function readRecords() {
  await ensureCsv();
  const content = await fs.readFile(CSV_PATH, "utf8");
  const lines = content.split("\n").filter(Boolean);

  if (lines.length <= 1) {
    return [];
  }

  return lines.slice(1).map((line) => {
    const { dataString, ...record } = fromCsvValues(parseCsvLine(line));
    return { ...record, data: JSON.parse(dataString || "{}") };
  });
}

async function writeRecords(records) {
  await ensureCsv();
  const body = records.map(toCsvLine).join("");
  await fs.writeFile(CSV_PATH, CSV_HEADER + body, "utf8");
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

function deidentifyString(value, rules, stats) {
  return rules.stringPatterns.reduce(
    (output, rule) =>
      output.replace(rule.regex, () => {
        stats.count += 1;
        return rule.replaceWith;
      }),
    value,
  );
}

function deidentifyData(input, rules, stats) {
  if (typeof input === "string") {
    return deidentifyString(input, rules, stats);
  }

  if (Array.isArray(input)) {
    return input.map((item) => deidentifyData(item, rules, stats));
  }

  if (input && typeof input === "object") {
    const result = {};

    for (const [key, value] of Object.entries(input)) {
      const normalizedKey = key.toLowerCase();
      if (
        Object.prototype.hasOwnProperty.call(rules.redactByKey, normalizedKey)
      ) {
        result[key] = rules.redactByKey[normalizedKey];
        stats.count += 1;
      } else {
        result[key] = deidentifyData(value, rules, stats);
      }
    }

    return result;
  }

  return input;
}

class PayloadError extends Error {}

function decodeBase64(payload, label) {
  const buffer = Buffer.from(payload, "base64");
  if (buffer.length === 0) {
    throw new PayloadError(`payload must be base64-encoded ${label} content.`);
  }
  return buffer;
}

async function deidentifyXml(xmlString, rules, stats) {
  let parsed;
  try {
    parsed = await parseStringPromise(xmlString, { explicitArray: false });
  } catch (err) {
    throw new PayloadError(`Invalid XML payload: ${err.message.split("\n")[0]}`);
  }

  const redacted = deidentifyData(parsed, rules, stats);
  return new Builder().buildObject(redacted);
}

async function extractPdfText(payload) {
  const buffer = decodeBase64(payload, "PDF");
  try {
    const { text } = await pdfExtractText(new Uint8Array(buffer), { mergePages: true });
    return text;
  } catch (err) {
    throw new PayloadError(`Invalid PDF payload: ${err.message}`);
  }
}

async function extractDocxText(payload) {
  const buffer = decodeBase64(payload, "DOCX");
  try {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  } catch (err) {
    throw new PayloadError(`Invalid DOCX payload: ${err.message}`);
  }
}

async function deidentifyByInputType(inputType, payload, rules, stats) {
  switch (inputType) {
    case "patient_note":
      return deidentifyString(payload, rules, stats);
    case "xml":
      return deidentifyXml(payload, rules, stats);
    case "pdf":
      return deidentifyString(await extractPdfText(payload), rules, stats);
    case "docx":
      return deidentifyString(await extractDocxText(payload), rules, stats);
    default:
      return deidentifyData(payload, rules, stats);
  }
}

const jsonPayload = z.record(z.string(), z.unknown());
const base64Payload = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9+/=\r\n]+$/, "must be base64-encoded file content");

const createRecordSchema = z.discriminatedUnion("inputType", [
  z.object({ inputType: z.literal("patient_note"), payload: z.string().min(1) }),
  z.object({ inputType: z.literal("json"), payload: jsonPayload }),
  z.object({ inputType: z.literal("nested_json"), payload: jsonPayload }),
  z.object({ inputType: z.literal("xml"), payload: z.string().min(1) }),
  z.object({ inputType: z.literal("pdf"), payload: base64Payload }),
  z.object({ inputType: z.literal("docx"), payload: base64Payload }),
]);

const patchRecordSchema = z
  .object({
    inputType: z.enum(INPUT_TYPES).optional(),
    payload: z.union([jsonPayload, z.string()]).optional(),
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

// Express 4 does not forward rejected promises to the error middleware.
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post(
  "/records",
  asyncHandler(async (req, res) => {
    const parsed = createRecordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: buildValidationMessage(parsed.error) });
    }

    const rules = await loadRules();
    const stats = { count: 0 };
    const data = await deidentifyByInputType(
      parsed.data.inputType,
      parsed.data.payload,
      rules,
      stats,
    );

    const now = new Date().toISOString();
    const record = {
      id: crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
      inputType: parsed.data.inputType,
      redactions: stats.count,
      data,
    };

    await appendRecord(record);
    return res.status(201).json(record);
  }),
);

// Preview de-identification without storing anything.
app.post(
  "/deidentify",
  asyncHandler(async (req, res) => {
    const parsed = createRecordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: buildValidationMessage(parsed.error) });
    }

    const rules = await loadRules();
    const stats = { count: 0 };
    const data = await deidentifyByInputType(
      parsed.data.inputType,
      parsed.data.payload,
      rules,
      stats,
    );

    return res.json({
      inputType: parsed.data.inputType,
      redactions: stats.count,
      data,
    });
  }),
);

app.patch(
  "/records/:id",
  asyncHandler(async (req, res) => {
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
    const isTextType = TEXT_OUTPUT_TYPES.has(nextInputType);

    if (
      parsed.data.payload !== undefined &&
      isTextType &&
      typeof parsed.data.payload !== "string"
    ) {
      return res.status(400).json({
        error: `payload must be a string when inputType is ${nextInputType}.`,
      });
    }

    if (
      parsed.data.payload !== undefined &&
      !isTextType &&
      (typeof parsed.data.payload !== "object" ||
        Array.isArray(parsed.data.payload) ||
        parsed.data.payload === null)
    ) {
      return res.status(400).json({
        error: "payload must be a JSON object for json or nested_json.",
      });
    }

    let nextData = records[index].data;
    const stats = { count: 0 };

    if (parsed.data.payload !== undefined) {
      const sanitizedPayload = await deidentifyByInputType(
        nextInputType,
        parsed.data.payload,
        rules,
        stats,
      );
      nextData = isTextType
        ? sanitizedPayload
        : deepMerge(records[index].data, sanitizedPayload);
    }

    records[index] = {
      ...records[index],
      updatedAt: new Date().toISOString(),
      inputType: nextInputType,
      redactions: (records[index].redactions || 0) + stats.count,
      data: nextData,
    };

    await writeRecords(records);
    return res.json(records[index]);
  }),
);

app.get(
  "/records",
  asyncHandler(async (req, res) => {
    let records = await readRecords();

    const { inputType } = req.query;
    if (inputType) {
      if (!INPUT_TYPES.includes(inputType)) {
        return res.status(400).json({
          error: `inputType must be one of: ${INPUT_TYPES.join(", ")}.`,
        });
      }
      records = records.filter((record) => record.inputType === inputType);
    }

    const total = records.length;
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 50, 1),
      500,
    );
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    return res.json({
      total,
      limit,
      offset,
      records: records.slice(offset, offset + limit),
    });
  }),
);

app.get(
  "/records/:id",
  asyncHandler(async (req, res) => {
    const records = await readRecords();
    const record = records.find((item) => item.id === req.params.id);

    if (!record) {
      return res.status(404).json({ error: "Record not found." });
    }

    return res.json(record);
  }),
);

app.delete(
  "/records/:id",
  asyncHandler(async (req, res) => {
    const records = await readRecords();
    const remaining = records.filter((record) => record.id !== req.params.id);

    if (remaining.length === records.length) {
      return res.status(404).json({ error: "Record not found." });
    }

    await writeRecords(remaining);
    return res.status(204).end();
  }),
);

app.use((err, _req, res, _next) => {
  if (err instanceof PayloadError) {
    return res.status(400).json({ error: err.message });
  }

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
