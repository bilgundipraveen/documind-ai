# DocuMind AI — Smart Document Analyzer

A multilingual document assistant combining retrieval-augmented generation (RAG),
OCR, structured invoice/bill/receipt extraction and authenticated workspaces.

## Features

- PDF, PNG and JPEG upload, OCR and multiple documents in existing workspaces.
- Semantic search with FAISS, multilingual embeddings, query reformulation and reranking.
- Streaming answers with citation IDs, persistent conversation history, summaries and quizzes.
- Financial extraction with source evidence and arithmetic consistency checks.
- Guest and registered accounts, private workspace history and deletion.
- Administrator overview, account activation/deactivation, aggregate statistics and audit records.
- PDF conversation export, responsive React interface, and protected image previews.

## Architecture

```mermaid
flowchart LR
    U[React client] --> A[FastAPI API]
    A --> D[(SQLite accounts and workspaces)]
    A --> P[PDF extraction and OCR]
    P --> E[Multilingual embeddings]
    E --> F[(Workspace FAISS index)]
    A --> F
    F --> R[Passage reranking and prompt assembly]
    R --> G[Groq LLM]
    G --> A
```

The LLM provider receives selected document text and prompts. Only upload material
that you are authorized to process. Extraction, citation-ID matching and arithmetic
checks do not certify the authenticity or correctness of a document.

## Existing local installation

Follow [UPDATE_GUIDE.md](UPDATE_GUIDE.md). The default data paths remain unchanged
and no destructive database migration is required for this update. First back up
your local database, FAISS indexes, documents and images with the backend stopped.

## Fresh Windows installation

Prerequisites: Python 3.11, Node.js 22.12+ (or compatible supported Vite version),
Tesseract with eng/hin/kan language packs, Poppler, and a Groq API key.
The embedding model and optional reranker require downloads on first use.

From the project root in PowerShell:

```powershell
cd server
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m pip install -r requirements-dev.txt
Copy-Item .env.example .env
# Edit .env in a local editor: set GROQ_API_KEY and OCR paths if needed.
python -m app.utils.admin_bootstrap
python -m unittest discover -s tests -v
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open another terminal at project root:

```powershell
cd client
npm ci
npm run build
npm run dev
```

Open http://localhost:5173. Swagger: http://127.0.0.1:8000/docs (development only).
Health: http://127.0.0.1:8000/health. Register a user or use ADMIN001 with the
password you entered during bootstrap. There is no default administrator password.
Existing admin accounts are not overwritten.

## Default limits

| Resource | Default |
| --- | --- |
| Files per upload | 3 |
| Each source file | 10 MB |
| PDF pages per document | 150 |
| OCR pages per PDF | 50 |
| Image / scanned page raster | 25 megapixels |
| Extracted characters per document | 500,000 |
| Documents / source bytes per workspace | 30 / 200 MB |
| Workspaces per account | 30 |
| Queued and active upload jobs | 4 |
| Concurrent AI requests per process | 3 |
| AI requests per account | 15/minute |
| Upload requests per account | 8/10 minutes |
| Login attempts per account ID | 15/15 minutes |
| Login attempts per IP | 30/5 minutes |
| Non-upload request body | 64 KiB |

Most processing and storage caps are configurable in server/.env.example.
Rate limits are single-process safeguards, not distributed quotas. Queue and
workspace limits are not a substitute for production-wide budget monitoring.
A 429 means wait and retry; a 413 means reduce/split the request.

## API groups

All API paths below use the /api/v1 prefix.

| Group | Examples |
| --- | --- |
| Authentication | POST /auth/register, /auth/login; GET /auth/me |
| Workspace | GET/POST /workspaces; PATCH/DELETE /workspaces/{id} |
| Documents and messages | GET /workspaces/{id}/documents, /messages |
| Upload | POST /upload; GET /upload/status/{job_id} |
| Document AI | POST /query, /query/stream, /summarize, /quiz |
| Financial | POST /financial/analyze |
| Administration | GET /admin/overview, /admin/users, /admin/audit, /admin/system |

Protected calls use an Authorization: Bearer token. Workspace-scoped AI/upload
calls also use X-Session-ID with the owned workspace UUID. The admin role is
enforced server-side. Administrator summaries exclude raw document/chat content.

## Optional deployment with Docker Compose

This is a deployment template, not a deployed or independently audited service.
Use a Linux host with Docker Compose, sufficient RAM/storage for CPU models,
a public DNS hostname pointing to the host, and ports 80/443 open. Start with
a small trusted audience; restrict administrator access to your fixed IP/VPN.
The example assumes Caddy is directly internet-facing, not behind a CDN.

1. Copy .env.production.example to .env **at the project root**, not server/.env.
2. Set DOCUMIND_DOMAIN to your actual DNS hostname (no scheme or path),
   ADMIN_CIDR to your real fixed administrator IP/CIDR or VPN range, and
   GROQ_API_KEY to your private key. Never commit this file.
3. Production defaults disable public guest creation, registration, and
   interactive API docs. To allow registration, explicitly set ALLOW_REGISTRATION=true
   and rebuild the frontend; similarly for ALLOW_GUESTS. Existing accounts work.
4. Run the following from the project root:

```sh
docker compose build
docker compose run --rm backend python -m app.utils.admin_bootstrap
docker compose up -d
docker compose exec gateway caddy validate --config /etc/caddy/Caddyfile
docker compose ps
docker compose logs --tail=100 backend gateway
```

Navigate to your real HTTPS domain. Verify the login, upload, AI response,
admin allowlist (from an allowed and a denied network), and restart persistence.
Port 8000 is not published. Do not change the private network/proxy IP without
also updating Uvicorn's trusted proxy setting. Run exactly one backend worker;
the local locks, rate limits and upload job registry are process-local.

Docker volumes hold data, model downloads and Caddy state. An existing Windows
installation is not automatically migrated to the Docker volume. Back up
persistent data while writes are stopped, with restricted access and encryption
as appropriate, and test restoring before storing important documents.
Never use docker compose down -v unless intentionally deleting these volumes.

## Security and maintenance

- HTTPS, explicit allowed hosts/origins, anti-framing and no-store API headers,
  non-root backend container, request limits, and admin role checks.
- Password hashing and opaque, expiring, revocable sessions.
- Bounded OCR/preview processing; new embedded previews are decoded/re-encoded.
- Markdown HTML is skipped and remote AI-generated images are not loaded.
- FAISS persistence uses deserialization of application-owned files. Never
  accept externally supplied FAISS indexes or expose the storage directory.
- Backups, provider costs, disk monitoring, dependency advisories, malware
  screening/sandboxing, and a formal security review remain operator duties.
  Do not expose to untrusted public traffic until these are addressed.

Before publishing, run the validation checklist and inspect dependency audit
results (npm audit and pip-audit). The client lockfile is preserved, but several
Python dependencies remain unpinned; create a tested release lock for deployment.
Do not commit passwords, keys, .env files, user databases or real documents.
