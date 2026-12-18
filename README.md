# AI Document Intelligence Platform

A Docker-first, Kubernetes-ready document processing platform that turns invoice and receipt **images or PDFs** into structured JSON using OCR + LLM extraction.

## Problem

Business teams often receive invoices, receipts, purchase documents, and scanned forms that require manual data entry. This project demonstrates how to convert those unstructured documents into structured data through an asynchronous microservice pipeline.

## Architecture

```text
                         +----------------+
                         |     Browser    |
                         +-------+--------+
                                 |
                                 v
                         +----------------+
                         |    Frontend    |
                         |     Nginx      |
                         +-------+--------+
                                 |
                                 v
                         +----------------+
                         |      API       |
                         | Node.js/Express|
                         +---+--------+---+
                             |        |
                    metadata|        |enqueue
                             v        v
                      +------+--+  +--+-------+
                      |PostgreSQL|  | Redis /  |
                      +------^--+  | BullMQ   |
                             |     +----+-----+
                             |          |
                             |          v
                             |     +----+-----+
                             |     |  Worker  |
                             |     +----+-----+
                             |          |
                         +---+----------+---+
                         |                  |
                         v                  v
                   +-----------+      +-----------+
                   |    OCR    |----->|    LLM    |
                   | Tesseract | text | Extraction|
                   +-----------+      +-----------+
```

## What it demonstrates

- Node.js API and background worker
- BullMQ/Redis asynchronous processing
- PostgreSQL lifecycle and result storage
- Python/FastAPI OCR microservice
- Tesseract OCR for images and PDFs
- LLM-based schema extraction with a deterministic local fallback
- Docker and Docker Compose
- Kubernetes Deployments, Services, ConfigMaps, Secrets and PVCs
- Readiness/liveness probes
- CPU/memory requests and limits
- Horizontal Pod Autoscaling
- Ingress
- GitHub Actions CI

## Run locally

```bash
cp .env.example .env
docker compose up --build
```

Open `http://localhost:8080`.

API health check:

```bash
curl http://localhost:3000/health
```

## API

```text
POST /documents          multipart form field: file
GET  /documents
GET  /documents/:id
POST /documents/:id/chat   JSON: {"question":"What is the total?"}
```

Example upload:

```bash
curl -F "file=@/path/to/invoice.png" http://localhost:3000/documents
```

The upload responds immediately with a queued document:

```json
{
  "id": "<uuid>",
  "status": "queued"
}
```

The worker then moves it through:

```text
queued -> processing -> completed
                       \-> failed
```

Example extraction:

```json
{
  "provider": "mock",
  "documentType": "invoice",
  "invoiceNumber": "INV-42",
  "total": 1250.5,
  "summary": "Invoice INV-42 Total 1,250.50"
}
```

## LLM integration

Without an API key, the extraction service uses a deterministic local extractor, which keeps the entire project runnable for free.

To enable Google Gemini for both extraction and invoice chat, set: 

```env
AI_PROVIDER=gemini
GEMINI_API_KEY=your_google_ai_studio_key
GEMINI_MODEL=gemini-2.5-flash
```

The Gemini API key is available at https://aistudio.google.com/api-keys. Keep the real key only in your local `.env` (never commit it). The default `AI_PROVIDER=auto` chooses Gemini if its key is present, otherwise OpenAI if configured, otherwise OpenRouter if configured, otherwise the limited local fallback. You can explicitly select `gemini`, `openai`, `openrouter`, or `local`.

To enable the OpenAI provider, set:

```env
AI_PROVIDER=openai
OPENAI_API_KEY=your_key
OPENAI_MODEL=your_model
```

The provider is required to return schema-constrained JSON and is instructed not to invent values missing from OCR text.

### OpenRouter

To use an [OpenRouter](https://openrouter.ai/keys) key for prescription extraction, `/extract` and invoice chat, set in your local `.env` (never commit it):

```env
AI_PROVIDER=openrouter
OPENROUTER_API_KEY=your_openrouter_key
OPENROUTER_MODEL=openai/gpt-4o-mini
# OPENROUTER_BASE_URL=https://openrouter.ai/api/v1  (default)
```

`OPENROUTER_MODEL` takes any provider-prefixed OpenRouter model id. OpenRouter does not implement OpenAI's Responses API, so this provider uses Chat Completions with a strict `json_schema` `response_format`. Models that ignore the schema are tolerated: the reply is parsed even when wrapped in code fences or prose, then validated against the same Pydantic schema. Choose a model that supports structured outputs for the most reliable drafts. OpenRouter rate limits, exhausted (free-tier) quota and upstream 503s return HTTP 503 `model busy or quota exhausted`; a missing `OPENROUTER_API_KEY` or a non-http(s) `OPENROUTER_BASE_URL` returns 503; timeouts return 504; other provider failures return 502. Requests are not retried and time out after 25 s for chat and 50 s for extraction, inside the API's 30 s / 60 s budgets; the API answers 504 `AI service timed out` and passes 503 through. Invoice fields are type-checked: amounts must be numbers (numeric strings are converted), text fields must be strings, anything else becomes null. Provider error text and keys are never returned to clients.

For every provider, prescription drafts turn placeholder strings such as `"None"`, `"null"`, `"N/A"`, `"NA"`, `"nil"`, `"Not specified"`, `"Not mentioned"` and `"-"` into JSON `null`, and medicines whose name is a placeholder are dropped.

The Ask My Prescriptions demo below still requires `OPENAI_API_KEY`; it does not use OpenRouter. An OpenRouter chat key does not enable embeddings; see [Semantic and hybrid retrieval](#semantic-and-hybrid-retrieval).

## Ask My Prescriptions — synthetic demo

The web demo is **off by default**. To try it locally, set `OPENAI_API_KEY` in your local `.env` (do not commit it), then rebuild with the opt-in flag and the tracked loopback-only port override (`docker-compose.local.yml` binds the API and frontend to `127.0.0.1`; its `!override` tag requires Docker Compose v2.24.4 or newer):

```bash
ASK_PRESCRIPTIONS_DEMO_ENABLED=true AI_PROVIDER=local \
  docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
```

Open `http://localhost:8080` and look for **Ask My Prescriptions — synthetic demo**. Try “When is the next recorded follow-up?” or “What fictional medicines are recorded for Dr. Rao?” Omitting the opt-in flag (or setting it to `false` in `.env`) and rebuilding closes the chat route and hides the panel. `AI_PROVIDER=local` above keeps invoice processing on its local provider; the demo uses `OPENAI_MODEL` (default `gpt-4o-mini`) independently.

- The browser uses the existing same-origin `/api/` proxy. Express passes only the question to the internal LLM service. The server selects Alice's fictional records; neither the request nor the model can select a profile. The two tools search records and find the next recorded follow-up. The displayed source IDs come from tool results, not model text.
- This is a single-turn, read-only demo. It does not use OCR, uploaded documents, the database, or authentication, and cannot change records or book appointments. Model answers may be wrong and are not medical advice. A question and the fictional tool results are sent to OpenAI when the demo runs. **Do not enter real prescription details or personal information.** Do not expose the enabled demo publicly; it has no per-user access or usage quotas.

To run the scripted-model tests without credentials or live provider calls:

```bash
cd apps/llm-service
python -m pip install -r requirements.txt -r requirements-agent.txt
python -m pytest -q test_prescription_demo.py
```

The original standalone CLI is still available as `python prescription_agent_demo.py --demo-user alice 'When is my next recorded follow-up?'` with the agent requirements installed and an OpenAI key configured.

## Kubernetes

Starter manifests live in `kubernetes/`.

```bash
kubectl apply -k kubernetes/
```

The example ingress uses:

```text
aidoc.local
```

and expects an NGINX ingress controller.

> The sample upload PVC requests `ReadWriteMany`. On EKS, use an RWX-capable storage class such as EFS. A production evolution would replace the shared upload volume with S3/object storage.

## Repository structure

```text
apps/
  api/
  worker/
  ocr-service/
  llm-service/
  frontend/
kubernetes/
docs/
samples/
.github/workflows/
docker-compose.yml
```

## Tests and CI

CI runs:

- Node API/worker tests
- Python OCR/LLM tests
- `docker compose config`
- Docker builds for the full stack

## Next improvements

- S3/MinIO object storage
- Authentication and per-user isolation
- Prometheus/Grafana/OpenTelemetry
- KEDA worker scaling based on queue depth
- Dead-letter queue and replay tooling
- Helm chart and dev/staging overlays

## Authenticated document ownership

Set `API_TOKENS` to a JSON object mapping independently generated random bearer
tokens (at least 32 characters) to stable user IDs. Provision these outside source
control, use HTTPS, and send `Authorization: Bearer <token>` on API calls. This is
a service-token foundation; browser login and token issuance are not implemented.
The server derives ownership from the validated token, never a request body or LLM.
Invalid credentials return 401. Owned documents are visible only to their owner
(including listing and chat). Existing anonymous invoice demo records stay separate
and remain accessible without a token. Never upload medical records anonymously.
No existing documents are automatically claimed by a user.

Startup applies additive SQL migrations. Ownership tests execute these migrations
and real PostgreSQL queries through PGlite, including repeated startup and
cross-user access attempts. Run `npm test` from the repository root.

## Prescription APIs

Authenticated routes are available under `/api/v1/prescriptions` (also
`/prescriptions`). Create accepts `documentId`, optional `prescriptionDate`
(YYYY-MM-DD), `doctorName`, `diagnosis`, `notes`, `verificationStatus` and
`medicines` (1–100 named items with nullable dosage/frequency/duration/instructions).
Documents must belong to the caller and be fully processed. Missing details stay
null. Identical creation retries return the existing record; conflicting payloads
return 409. One prescription is allowed per document, including deleted records.

GET collection supports medicine, doctor, fromDate, toDate, limit and offset.
GET `/:id` retrieves a record. PATCH `/:id` requires its current `version` and
changed fields. DELETE `/:id` requires `{ "version": 1, "confirm": true }` and
soft-deletes the record. Stale updates/deletes return 409, other-owner records 404.
POST `/compare` accepts two ordered `ids` (before, after) and returns documented
medicine differences with source references. GET `/api/v1/medical-history` uses
the same paginated filters. Create/update/delete write metadata-only audit events
atomically with the record mutation. This stores records; it does not prescribe.

POST `/api/v1/documents/:id/extract` returns a validated prescription draft from
an owned, completed document's OCR text. It never saves a prescription. The
response marks all extraction as requiring verification and includes uncertainty
warnings. OpenAI, Gemini and OpenRouter use constrained structured extraction. The local
fallback accepts only clearly labelled synthetic examples (`Doctor:`, `Date:`,
`Medicine: Example | Dosage: ...`); it does not parse handwriting or infer missing
fields. If no medicines can be extracted, the API returns a null draft for manual
entry. LLM failures return an error rather than fabricated records.

## Semantic and hybrid retrieval

`POST /api/v1/documents/:id/index` indexes an owned, processed document. Embeddings
come from any OpenAI-compatible `/embeddings` endpoint configured on the API service:

| Variable | Default | Notes |
| --- | --- | --- |
| `EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | another OpenAI-compatible endpoint, if your provider serves embeddings |
| `EMBEDDING_API_KEY` | falls back to `OPENAI_API_KEY` | the `OPENAI_API_KEY` fallback applies only to the default OpenAI URL, so it is never sent to another host |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | use the provider's model id |

Indexing uses overlapping OCR chunks and real embeddings; reindexing replaces chunk
content without duplicates. `POST /api/v1/search/semantic` accepts
`{ "query": "...", "mode": "hybrid", "limit": 5 }`. Modes are `semantic`, `hybrid`
and `keyword`. Results include original document/chunk references. Deleted
prescription sources are excluded, and results are always limited to the caller's
own documents.

Without any embedding key (for example with only an OpenRouter chat key), search
degrades instead of failing:

- indexing still stores the chunks, with no vector and `embedding_model`
  `keyword-only`; the response has `"embeddings": false` and a warning;
- semantic and hybrid queries run as keyword search and say so:
  `{ "mode": "keyword", "requestedMode": "hybrid", "fallback": "embeddings_unavailable", "results": [...] }`;
- if a configured embedding provider fails (rate limit, quota or outage), search
  also falls back, with `"fallback": "embeddings_error"`; indexing returns the error.

Once embeddings are configured, hybrid search still includes chunks indexed as
keyword-only: they are matched by words and scored on the keyword part only
(vector similarity 0). Semantic search excludes them and reports it:
`"skipped": { "keywordOnlyChunks": 3, "note": "..." }`. Reindex documents after
configuring embeddings to give them vectors.

The initial implementation stores vectors as PostgreSQL arrays and computes exact
cosine similarity, combining keyword and vector ranks for hybrid search. It is
appropriate for a small portfolio dataset. Move to pgvector/HNSW before large-scale
indexing; this implementation does not claim approximate-nearest-neighbor indexing.

## Original documents and S3

Owned originals can be downloaded through authenticated
`GET /api/v1/documents/:id/source`. Set `S3_BUCKET` and `AWS_REGION` to retain
private AES256-encrypted source copies in S3; the API uses the AWS default
credential chain (an IAM role is preferred). No public ACL or permanent public
URL is created. Without S3, originals stay on the shared upload volume. The
worker continues using that shared volume as its processing spool. S3 failure
fails the upload rather than claiming the source was persisted. Synthetic tests
verify ownership and SDK command parameters; live S3 access needs deployment
credentials and has not been exercised locally.
