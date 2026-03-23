# PHI De-Identification API

Simple Node.js (`Express`) service that:

- Accepts multiple PHI input types on `POST` and `PATCH`
- De-identifies using configurable key mappings and regex rules
- Validates request shape using `zod`
- Stores records in a CSV file with a unique ID
- Provides `GET` endpoints for testing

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

## Data Storage

- CSV file: `data/records.csv`
- Columns: `id`, `inputType`, `createdAt`, `updatedAt`, `data`
- `data` is stored as stringified JSON

## Rule Configuration

- Config file: `config/deid-rules.json`
- `redactByKey`: key-based PHI redactions (easy to edit)
- `stringPatterns`: regex rules for free-text/patient-note de-identification

You can update this file anytime to add/remove PHI rules without changing code.

## API Endpoints

### `POST /records`

Create a new de-identified record.

Supported input types:

- `json`
- `nested_json`
- `patient_note`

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

Example (`nested_json`):

```bash
curl -X POST http://localhost:9100/records \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "nested_json",
    "payload": {
      "patient": {
        "name": "John Doe",
        "address": "123 Main St",
        "contacts": [
          { "type": "home", "value": "415-555-1212" }
        ]
      }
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

### `PATCH /records/:id`

Merge updates into an existing record after de-identification.

Example:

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

For note updates:

```bash
curl -X PATCH http://localhost:9100/records/<id> \
  -H "Content-Type: application/json" \
  -d '{
    "inputType": "patient_note",
    "payload": "Follow-up note: call at (415) 999-0000"
  }'
```

### `GET /records`

Fetch all records.

```bash
curl http://localhost:9100/records
```

### `GET /records/:id`

Fetch one record by unique ID.

```bash
curl http://localhost:9100/records/<id>
```

### `GET /health`

Health check endpoint.

```bash
curl http://localhost:9100/health
```

## Current De-identification Rules

- Redacts direct identifiers by key mapping (`name`, `dob`, `address`, `mrn`, `accountnumber`, etc.)
- Masks common free-text identifiers (`email`, `phone`, `ssn`, date formats, MRN/account labels, `ipv4`)
- Applies recursively for object/array payloads and directly for patient note text

For stricter or custom behavior, edit `config/deid-rules.json`.
