# PHI De-Identification API

Node.js (`Express`) service that:

- Accepts multiple PHI input types on `POST` and `PATCH`: JSON, nested JSON, patient notes, **XML, PDF, and DOCX**
- De-identifies using configurable key mappings and regex rules
- Tracks a `redactions` count per record (how many PHI items were redacted)
- Validates request shape using `zod`
- Stores records in a CSV file with a unique ID
- Provides `GET` (paginated/filterable), `DELETE`, and preview endpoints

## Setup

```bash
npm install
npm start
```

Server runs on `http://localhost:9100` by default.

To use another port:

```bash
PORT=3060 npm start
```

## Input Types

| Type | Payload format | De-identified output |
|------|----------------|----------------------|
| `json` | JSON object | JSON object (key + regex redaction) |
| `nested_json` | JSON object | JSON object, recursive (PATCH deep-merges) |
| `patient_note` | plain text string | redacted text |
| `xml` | XML string | redacted XML string (structure preserved, element/attribute names matched against key rules, text values run through regex rules) |
| `pdf` | **base64-encoded** PDF file | redacted extracted plain text |
| `docx` | **base64-encoded** DOCX file | redacted extracted plain text |

> **Note:** PDF and DOCX cannot be reconstructed with original formatting — the service extracts their text, de-identifies it, and stores the redacted plain text.

## Data Storage

- CSV file: `data/records.csv`
- Columns: `id`, `inputType`, `createdAt`, `updatedAt`, `redactions`, `data`
- `data` is stored as stringified JSON
- Older 4-column and 5-column CSV rows are still read correctly

## Rule Configuration

- Config file: `config/deid-rules.json`
- `redactByKey`: key-based PHI redactions (easy to edit)
- `stringPatterns`: regex rules for free-text de-identification

Rules are cached and hot-reloaded automatically when the file changes — no restart needed.

## API Endpoints

### `POST /records`

Create a new de-identified record.

Example (`json`):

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

Example (`patient_note`):

```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "patient_note",
    "payload": "Patient John Doe, DOB 03/18/1983, phone 415-555-1212, email john@example.com."
  }'
```

Example (`xml`):

```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "xml",
    "payload": "<patient><name>John Doe</name><dob>03/18/1983</dob><diagnosis>Hypertension</diagnosis></patient>"
  }'
```

Example (`pdf` — base64-encode the file first):

```bash
PDF_B64=$(base64 -i report.pdf)
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d "{\"inputType\": \"pdf\", \"payload\": \"$PDF_B64\"}"
```

Example (`docx`):

```bash
DOCX_B64=$(base64 -i note.docx)
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d "{\"inputType\": \"docx\", \"payload\": \"$DOCX_B64\"}"
```

### `POST /deidentify`

Preview de-identification **without storing** the record. Accepts the same body as `POST /records`, returns the redacted data and redaction count.

```bash
curl -X POST http://localhost:9100/deidentify \
  -H "Content-Type: application/json" \
  -d '{"inputType": "patient_note", "payload": "Call Jane at 617-555-9999"}'
```

### `PATCH /records/:id`

Update an existing record after de-identification.

- `json` / `nested_json`: payload is deep-merged into the existing data
- `patient_note` / `xml` / `pdf` / `docx`: payload replaces the existing data
- `redactions` accumulates across updates

```bash
curl -X PATCH http://localhost:9100/records/<id> \
  -H "Content-Type: application/json" \
  -d '{
    "payload": {
      "city": "Boston",
      "extra": "ip 10.1.2.3"
    }
  }'
```

### `GET /records`

List records with pagination and optional filtering.

Query parameters:

- `limit` — page size (default 50, max 500)
- `offset` — number of records to skip (default 0)
- `inputType` — filter by input type

```bash
curl "http://localhost:9100/records?inputType=pdf&limit=10&offset=0"
```

Response shape: `{ "total": N, "limit": N, "offset": N, "records": [...] }`

### `GET /records/:id`

Fetch one record by unique ID.

```bash
curl http://localhost:9100/records/<id>
```

### `DELETE /records/:id`

Delete a record. Returns `204` on success.

```bash
curl -X DELETE http://localhost:9100/records/<id>
```

### `GET /health`

Health check endpoint.

```bash
curl http://localhost:9100/health
```

## Current De-identification Rules

- Redacts direct identifiers by key mapping (`name`, `dob`, `address`, `mrn`, `accountnumber`, etc.) — applies to JSON keys and XML element/attribute names
- Masks common free-text identifiers (`email`, `phone`, `ssn`, date formats, MRN/account labels, `ipv4`)
- Applies recursively for object/array payloads and directly for text extracted from notes, PDFs, and DOCX files

For stricter or custom behavior, edit `config/deid-rules.json`.
