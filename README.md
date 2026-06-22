# PHI De-Identification API

A Node.js (Express) service that detects and redacts Protected Health Information (PHI) from multiple document formats before storing records. Built to cover all 18 HIPAA Safe Harbor identifiers plus common clinical document patterns.

## Features

- Accepts **6 input types**: JSON, nested JSON, patient notes, XML, PDF, DOCX
- De-identifies using **configurable key mappings and regex rules** (hot-reloaded — no restart needed)
- Supports **20+ PHI categories**: names, dates, MRN, SSN, NPI, DEA, insurance IDs, addresses, phones, emails, URLs, IPs, and more
- Tracks a `redactions` count per record (cumulative across PATCH updates)
- Validates all request shapes with `zod`
- Stores records in a flat CSV file (`data/records.csv`)
- Includes a **built-in web UI** for testing all endpoints at `http://localhost:9100`

---

## Setup

```bash
npm install
npm start
```

Server and UI run on `http://localhost:9100` by default.

```bash
PORT=3060 npm start   # custom port
npm run dev           # auto-restart on file changes (node --watch)
```

---

## Web UI

Open **http://localhost:9100** in a browser to access the interactive API tester.

The UI includes a panel for every endpoint:

| Panel | Endpoint |
|---|---|
| List Records | `GET /records` — table view with filter, pagination, inline View/Delete |
| Get Record | `GET /records/:id` — fetch by UUID |
| Create Record | `POST /records` — type selector, JSON/text input, file upload for PDF/DOCX |
| Update Record | `PATCH /records/:id` — change type and/or payload |
| Delete Record | `DELETE /records/:id` — confirm dialog |
| Preview | `POST /deidentify` — see redacted output without storing |
| Health | `GET /health` — live status indicator |

---

## Input Types

| Type | Payload format | De-identification method |
|---|---|---|
| `json` | JSON object | Key-name mapping + regex on string values |
| `nested_json` | JSON object (nested) | Recursive key-name mapping + regex; PATCH deep-merges |
| `patient_note` | Plain text string | Regex patterns applied to full text |
| `xml` | XML string | Parsed, key-mapped on element/attribute names, regex on text values, re-serialized |
| `pdf` | Base64-encoded PDF | Text extracted via `unpdf`, then regex-redacted |
| `docx` | Base64-encoded DOCX | Text extracted via `mammoth`, then regex-redacted |

> **Note:** PDF and DOCX lose original formatting — the service extracts their text, de-identifies it, and stores the redacted plain text.

---

## PHI Coverage

### Key-based redaction (`redactByKey`)

Applies to JSON keys and XML element/attribute names (case-insensitive):

| Key | Replacement |
|---|---|
| `name`, `firstname`, `lastname`, `fullname` | `[REDACTED_NAME]` |
| `dob`, `dateofbirth`, `birthdate` | `[REDACTED_DOB]` |
| `ssn`, `socialsecuritynumber` | `[REDACTED_SSN]` |
| `mrn`, `medicalrecordnumber` | `[REDACTED_MRN]` |
| `address`, `street` | `[REDACTED_ADDRESS]` |
| `city`, `state`, `zipcode`, `zip` | `[REDACTED_LOCATION]` |
| `phone`, `telephone`, `mobile`, `fax` | `[REDACTED_PHONE]` |
| `email` | `[REDACTED_EMAIL]` |
| `npi` | `[REDACTED_NPI]` |
| `patientid`, `accountnumber` | `[REDACTED_PATIENT_ID]` / `[REDACTED_ACCOUNT]` |
| `insuranceid`, `memberid`, `policynumber` | `[REDACTED_INSURANCE_ID]` / `[REDACTED_POLICY]` |
| `claimnumber` | `[REDACTED_CLAIM]` |
| `deviceserial`, `serialnumber` | `[REDACTED_DEVICE]` |
| `ipaddress`, `url`, `username` | `[REDACTED_IP]` / `[REDACTED_URL]` / `[REDACTED_USERNAME]` |

### Regex-based redaction (`stringPatterns`)

Applies to free text (patient notes, extracted PDF/DOCX text, XML text nodes, JSON string values):

| Category | Pattern | Replacement |
|---|---|---|
| Patient name | `Patient Name:`, `Name:` followed by proper-case words | `[NAME]` |
| Patient prefix | `Patient <Firstname Lastname>` inline | `Patient [NAME]` |
| MRN (abbrev) | `MRN: 12345678` | `[MRN]` |
| MRN (spelled out) | `Medical Record Number (MRN): 12345678` | `[MRN]` |
| DOB (abbrev) | `DOB: 03/14/1972` | `[DOB]` |
| DOB (spelled out) | `Date of Birth: 03/14/1972` | `[DOB]` |
| Dates | MM/DD/YYYY, YYYY-MM-DD, `June 1 2026`, `Jun. 1 2026` | `[DATE]` |
| Date of Service/Admission etc. | `Date of Service: 05/19/2026` | `[DATE]` |
| Phone | `(214) 555-7821`, `+1-800-555-0000`, bare 10-digit | `[PHONE]` |
| Email | Any valid email address | `[EMAIL]` |
| SSN | `123-45-6789` or labeled `SSN:` | `[SSN]` |
| Address (labeled) | `Address: 1245 Oak Ridge Drive, Dallas, TX 75201` | `[ADDRESS]` |
| Street address (inline) | `1245 Oak Ridge Drive, Dallas, TX 75201` | `[ADDRESS]` |
| ZIP code | `Zip Code: 75201` | `[ZIP]` |
| Age (labeled) | `Age: 57` | `[AGE]` |
| Age (inline) | `57-year-old` | `[AGE]-year-old` |
| Provider name | `Surgeon:`, `Attending:`, `Referring Physician:` etc. | `[PROVIDER_NAME]` |
| Dr. prefix | `Dr. Sarah Thompson, MD` | `Dr. [PROVIDER_NAME]` |
| NPI | `NPI: 1234567890` (10 digits) | `[NPI]` |
| DEA number | `DEA Number: AB1234567` | `[DEA]` |
| Medical/State license | `Medical License Number: MD123456` | `[LICENSE]` |
| Driver's license | `Driver License Number: D1234567` | `[DL_NUMBER]` |
| Passport | `Passport Number: AB1234567` | `[PASSPORT]` |
| Insurance ID | `Insurance ID:`, `Member ID:`, `Policy Number:` | `[INSURANCE_ID]` |
| Claim number | `Claim Number: CLM-20260519-4521` | `[CLAIM_NUMBER]` |
| Account number | `Account Number:`, `Acct #` | `[ACCOUNT]` |
| Device serial | `Serial Number:`, `Device ID:` | `[DEVICE_ID]` |
| URL | Any `http://` or `https://` URL | `[URL]` |
| IPv4 address | `192.168.1.105` | `[IP]` |
| Credit card | Visa, MC, Amex, Discover patterns | `[CREDIT_CARD]` |

---

## API Endpoints

### `POST /records`

De-identify a payload and store it as a new record. Returns the record with its assigned UUID.

**JSON:**
```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "json",
    "payload": {
      "fullName": "John Doe",
      "email": "john@example.com",
      "phone": "(415) 555-1212"
    }
  }'
```

**Patient note:**
```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "patient_note",
    "payload": "Patient Jane Smith, DOB 03/18/1983, SSN 123-45-6789. Surgeon: Dr. Mark Reynolds, MD."
  }'
```

**XML:**
```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "xml",
    "payload": "<patient><name>John Doe</name><dob>03/18/1983</dob><diagnosis>Hypertension</diagnosis></patient>"
  }'
```

**PDF (base64-encode the file first):**
```bash
PDF_B64=$(base64 -i report.pdf)
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d "{\"inputType\": \"pdf\", \"payload\": \"$PDF_B64\"}"
```

**DOCX:**
```bash
DOCX_B64=$(base64 -i note.docx)
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d "{\"inputType\": \"docx\", \"payload\": \"$DOCX_B64\"}"
```

**Response (201):**
```json
{
  "id": "a1b2c3d4-...",
  "inputType": "patient_note",
  "createdAt": "2026-05-19T10:00:00.000Z",
  "updatedAt": "2026-05-19T10:00:00.000Z",
  "redactions": 4,
  "data": "Patient [NAME], DOB [DOB], SSN [SSN]. Surgeon: Dr. [PROVIDER_NAME]."
}
```

---

### `POST /deidentify`

Preview de-identification **without storing** a record. Accepts the same body as `POST /records`.

```bash
curl -X POST http://localhost:9100/deidentify \
  -H "Content-Type: application/json" \
  -d '{"inputType": "patient_note", "payload": "Call Jane at 617-555-9999 or jane@email.com"}'
```

**Response (200):**
```json
{
  "inputType": "patient_note",
  "redactions": 2,
  "data": "Call Jane at [PHONE] or [EMAIL]"
}
```

---

### `PATCH /records/:id`

Update a stored record. The new payload is de-identified before being applied.

- `json` / `nested_json`: payload is **deep-merged** into existing data
- `patient_note` / `xml` / `pdf` / `docx`: payload **replaces** existing data
- `redactions` accumulates across all updates
- Both `inputType` and `payload` are optional; at least one must be provided

```bash
curl -X PATCH http://localhost:9100/records/<id> \
  -H "Content-Type: application/json" \
  -d '{
    "payload": {
      "city": "Boston",
      "note": "Follow-up on 06/01/2026"
    }
  }'
```

**Response (200):** Updated record object.

---

### `GET /records`

List all records with optional filtering and pagination.

| Query param | Default | Description |
|---|---|---|
| `limit` | `50` | Max records to return (max 500) |
| `offset` | `0` | Number of records to skip |
| `inputType` | — | Filter by type: `json`, `nested_json`, `patient_note`, `xml`, `pdf`, `docx` |

```bash
curl "http://localhost:9100/records?inputType=patient_note&limit=10&offset=0"
```

**Response (200):**
```json
{
  "total": 42,
  "limit": 10,
  "offset": 0,
  "records": [...]
}
```

---

### `GET /records/:id`

Fetch a single record by its UUID.

```bash
curl http://localhost:9100/records/<id>
```

**Response (200):** Single record object. **404** if not found.

---

### `DELETE /records/:id`

Permanently delete a record.

```bash
curl -X DELETE http://localhost:9100/records/<id>
```

**Response:** `204 No Content` on success. `404` if not found.

---

### `GET /health`

Check whether the API is running.

```bash
curl http://localhost:9100/health
```

**Response (200):**
```json
{ "ok": true }
```

---

## Data Storage

- File: `data/records.csv`
- Columns: `id`, `inputType`, `createdAt`, `updatedAt`, `redactions`, `data`
- `data` column stores the de-identified output as stringified JSON
- Backward-compatible with older 4-column and 5-column CSV formats

---

## Rule Configuration

Edit `config/deid-rules.json` to customize PHI detection. Rules are **hot-reloaded** on every request when the file changes — no server restart required.

```json
{
  "redactByKey": {
    "ssn": "[REDACTED_SSN]"
  },
  "stringPatterns": [
    {
      "name": "my-pattern",
      "pattern": "\\bPatient\\s+ID\\s*:\\s*\\d{6,10}\\b",
      "flags": "gi",
      "replaceWith": "[PATIENT_ID]"
    }
  ]
}
```

- **`redactByKey`**: matched against JSON object keys and XML element/attribute names (normalized to lowercase). The entire value is replaced.
- **`stringPatterns`**: applied sequentially to free text. Each entry requires `pattern` (regex string), `flags`, and `replaceWith`. Pattern **order matters** — more specific patterns (e.g. MRN, NPI) should appear before general name/number patterns.

---

## Dependencies

| Package | Purpose |
|---|---|
| `express` | HTTP server |
| `zod` | Request validation |
| `xml2js` | XML parsing and serialization |
| `unpdf` | PDF text extraction (Node-compatible, handles modern XRef formats) |
| `mammoth` | DOCX text extraction |
