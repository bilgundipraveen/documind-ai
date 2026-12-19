<div align="center">

# ✦ DocuMind AI — AI-Powered Document Intelligence

### Turn documents into answers, insights and study material.

**Full-stack Generative AI application · Multilingual RAG · Intelligent document analysis**

Python · FastAPI · React · LangChain · FAISS · Groq · SQLite · Docker

[Features](#features) · [Architecture](#architecture) · [Results](#verified-results) · [Quick start](#quick-start)

</div>

---

## Overview

DocuMind AI is an AI-powered document assistant that lets users upload PDFs and images, ask questions about their content, and receive streamed answers with source references. It combines a Retrieval-Augmented Generation (RAG) pipeline, multilingual OCR, persistent conversations and structured financial analysis in a single React web application.

**Built end to end:** document ingestion, embedding and retrieval, LLM integration, REST APIs, authentication, database persistence, frontend development, testing and container configuration.

| 11/11 tests passed | 49.1% smaller main JS bundle | 3 configured OCR languages |
| :---: | :---: | :---: |
| Backend regression tests | 866.14 KB → 441.17 KB | English · Hindi · Kannada |

**Project status:** Local development and testing completed; cloud deployment pending.

## Features

| Capability | What it does |
| --- | --- |
| **Document AI** | Upload PDFs, PNGs and JPEGs; extract text and process scanned content using OCR. |
| **Intelligent chat** | Ask context-aware questions, receive streaming responses and inspect supporting document references. |
| **Financial analysis** | Classify invoices, bills and receipts; extract vendor details, line items, taxes, totals and payment information. |
| **Study tools** | Generate summaries, revision notes and multiple-choice quizzes from your documents. |
| **Persistent workspaces** | Maintain isolated document collections and chat history across server restarts; rename or delete workspaces and manage messages. |
| **Authentication** | Guest and registered accounts, hashed passwords, expiring sessions and protected workspace access. |
| **Admin dashboard** | View aggregate statistics, manage account activation and inspect audit activity. |
| **User experience** | Responsive interface, light/dark modes, protected image previews and conversation PDF export. |

### Example use cases

- **Students:** convert lecture notes into explanations, summaries and practice questions.
- **Professionals:** search lengthy documents and find supporting passages quickly.
- **Finance teams:** extract structured data from invoices and check arithmetic consistency.

## Architecture

```mermaid
flowchart LR
    U["React UI"] <--> A["FastAPI REST / SSE"]
    A <--> DB[("SQLite<br/>Users · Chats · Workspaces")]
    A --> P["PDF extraction / OCR"]
    P --> C["Text chunking"]
    C --> E["Multilingual embeddings"]
    E --> F[("FAISS<br/>Workspace index")]
    A --> Q["Query reformulation"]
    Q --> F
    F --> R["Passage reranking"]
    R --> L["Groq LLM"]
    L --> V["Citation checks"]
    V --> A
    F --> X["Financial extraction"]
    X --> Y["Field and amount validation"]
    Y --> A
```

### How the RAG pipeline works

1. **Ingest** — Extract text from uploaded documents; OCR scanned pages and images.
2. **Index** — Split text into overlapping chunks and generate multilingual vector embeddings.
3. **Retrieve** — Reformulate follow-up questions, search the workspace's FAISS index and rerank relevant passages.
4. **Generate** — Supply retrieved evidence and recent conversation context to the configured Groq LLM.
5. **Validate and present** — Check citation IDs, stream the answer and persist completed exchanges.

Financial analysis uses a separate structured extraction pipeline and validates reported values against cited text and arithmetic checks.

## Technology stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React, Vite, JavaScript, CSS, Axios |
| **Backend** | Python 3.11, FastAPI, Uvicorn, Pydantic |
| **Generative AI** | Groq API, configurable GPT-OSS-120B model, LangChain |
| **NLP & retrieval** | Sentence Transformers, Hugging Face embeddings, FAISS, cross-encoder reranking |
| **Document processing** | PyMuPDF, Tesseract OCR, Poppler, Pillow |
| **Persistence & auth** | SQLite, SQLAlchemy, Argon2id, opaque bearer sessions |
| **Testing & deployment** | unittest, Docker, Docker Compose, Caddy |

## Verified results

Measured during local development on the updated project; these figures are not a production load benchmark.

| Verification | Result |
| --- | --- |
| Backend automated tests | **11/11 passed** (7 admin and 4 request-guard tests) |
| Frontend production build | **Successful**, no chunk-size warning in the final build |
| Main JavaScript bundle (minified) | 866.14 KB → **441.17 KB** (49.1% reduction) |
| Local Vite build time | 1.72 s → **1.09 s** (observed builds, not a repeated benchmark) |
| Financial extraction | Sample invoice correctly extracted and amount validation matched |

The smaller initial JavaScript bundle comes from loading the administrator dashboard and PDF export library on demand; it does not represent the reduction in total downloaded assets.

### Financial analysis example

A fictional test invoice with two line items was processed end to end:

| Field | Extracted result |
| --- | ---: |
| Subtotal | INR 2,000 |
| GST | INR 360 |
| Total | INR 2,360 |
| Arithmetic difference | INR 0 |

Source-reference and arithmetic checks passed for this sample. They do not establish extraction accuracy across all documents or certify financial authenticity.

## Quick start

**Prerequisites:** Python 3.11, Node.js 22.12+ (a Vite-compatible release), Tesseract with English/Hindi/Kannada language data, Poppler and a Groq API key. The embedding and reranking models may download weights on first use.

### 1. Clone the repository

```powershell
git clone https://github.com/bilgundipraveen/documind-ai.git
cd documind-ai
```

### 2. Start the backend (Windows PowerShell)

```powershell
cd server
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
```

Edit the new local `server/.env` and set `GROQ_API_KEY`. Configure Tesseract/Poppler paths if they are not on PATH. Never commit the real environment file.

```powershell
python -m app.utils.admin_bootstrap
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

The bootstrap command prompts for a password when creating the administrator; existing accounts are not overwritten. There is no default password.

### 3. Start the frontend

Open another terminal at the project root:

```powershell
cd client
npm ci
npm run dev
```

| Service | Local address |
| --- | --- |
| Web application | http://localhost:5173 |
| Backend API | http://127.0.0.1:8000 |
| Swagger API docs | http://127.0.0.1:8000/docs |
| Health check | http://127.0.0.1:8000/health |

For existing installations, preserve your environment files and data; see the [update guide](UPDATE_GUIDE.md).

## Engineering and security

- Workspace ownership enforced on the backend; administrator endpoints require the admin role.
- Argon2id password hashing and opaque, revocable sessions.
- Request-size, login-rate, AI-concurrency and upload-processing limits.
- Protected document previews and safer Markdown rendering.
- Explicit production host/origin settings, HTTPS reverse proxy configuration and non-root backend container.

**Default resource limits:** 3 files per upload, 10 MB per file, 150 PDF pages (up to 50 requiring OCR), 25-megapixel image raster limit, 30 documents and 200 MB of source uploads per workspace, 30 workspaces per account, 3 concurrent AI requests per backend process. See the [server environment example](server/.env.example) for configurable processing and storage limits.

<details>
<summary><strong>API endpoints</strong></summary>

All API paths below are prefixed with `/api/v1`.

| Area | Examples |
| --- | --- |
| Authentication | POST /auth/register, /auth/login; GET /auth/me |
| Workspaces | GET/POST /workspaces; PATCH/DELETE /workspaces/{id} |
| History and documents | GET /workspaces/{id}/messages, /documents |
| Uploads | POST /upload; GET /upload/status/{job_id} |
| AI | POST /query, /query/stream, /summarize, /quiz |
| Financial | POST /financial/analyze |
| Admin | GET /admin/overview, /admin/users, /admin/audit, /admin/system |

Protected calls require an Authorization bearer token. Workspace-scoped AI/upload calls also require the owning workspace UUID in X-Session-ID.

</details>

<details>
<summary><strong>Run tests and build</strong></summary>

From the backend directory, with the virtual environment activated:

```powershell
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
python -m pip check
```

From the client directory:

```powershell
npm ci
npm run build
```

The local development regression checklist is in [UPDATE_GUIDE.md](UPDATE_GUIDE.md). For release validation, inspect dependency audit results (`pip-audit`, `npm audit`) and test the deployment environment independently.

</details>

<details>
<summary><strong>Docker deployment configuration</strong></summary>

The repository contains Dockerfiles, Compose and a Caddy HTTPS gateway. This is a deployment template, not a live deployment or an independently audited service.

On a suitable Linux host with Docker Compose, sufficient RAM/storage, a real DNS hostname and ports 80/443 available:

1. Copy `.env.production.example` to `.env` in the **project root** (not in server/).
2. Set your domain, fixed administrator IP/VPN CIDR and private Groq API key. Keep the gateway directly internet-facing as configured.
3. Public guest creation, registration and API docs are disabled by default in production. Enable public account creation only after evaluating abuse controls and provider budgets; rebuild the frontend if changing its account-creation flags.
4. Run:

```bash
docker compose build
docker compose run --rm backend python -m app.utils.admin_bootstrap
docker compose up -d
docker compose exec gateway caddy validate --config /etc/caddy/Caddyfile
docker compose ps
```

Test HTTPS, logins, document upload, AI responses, admin allowlist from allowed and denied networks, and data persistence across restarts. Keep port 8000 private and use one backend worker (rate limits and job/lock state are process-local). If the trusted proxy IP changes, update Uvicorn's corresponding setting.

Docker volumes hold persistent data, model caches and Caddy state. Existing local data is not migrated automatically. Back up and test restoring private data; do not run `docker compose down -v` unless intentionally deleting the volumes.

</details>

<details>
<summary><strong>Limitations and responsible use</strong></summary>

- Selected document passages and prompts are sent to the configured LLM provider. Upload only authorized material.
- Generated answers, OCR, extraction and citations may be incorrect. Reference checks validate IDs and literal evidence, not semantic truth; financial checks do not verify tax compliance or authenticity.
- FAISS deserialization is intended for trusted application-owned indexes only. Never accept user-supplied indexes.
- Rate limits are single-process safeguards, not distributed quotas. Formal security review, malware screening/sandboxing, dependency lock/audit, backups, monitoring and production load testing remain necessary before serving untrusted public traffic.
- Credentials, user databases, uploaded documents and indexes are excluded from the source release.

</details>

---

<div align="center">

**Developed by [Praveen Bilgundi](https://github.com/bilgundipraveen)**

Generative AI · NLP · RAG · Full-stack AI application development

</div>
