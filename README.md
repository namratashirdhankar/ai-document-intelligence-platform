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

The Gemini API key is available at https://aistudio.google.com/api-keys. Keep the real key only in your local `.env` (never commit it). The default `AI_PROVIDER=auto` chooses Gemini if its key is present, otherwise OpenAI if configured, otherwise the limited local fallback. You can explicitly select `gemini`, `openai`, or `local`.

To enable the OpenAI provider, set:

```env
AI_PROVIDER=openai
OPENAI_API_KEY=your_key
OPENAI_MODEL=your_model
```

The provider is required to return schema-constrained JSON and is instructed not to invent values missing from OCR text.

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
