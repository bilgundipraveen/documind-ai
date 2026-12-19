# Step 25 — Final source update

## 1. Prepare and back up

Stop the FastAPI and Vite servers (Ctrl+C). In File Explorer, make a private
backup of the entire project. In particular preserve server/.env, client/.env
(if any), server/data, server/uploaded_docs, server/extracted_images and
server/faiss_index. If DOCUMIND_DATA_ROOT is set, back up that location too.
Do not delete the old project or its .venv/node_modules.

Extract this ZIP to a **separate** folder. Copy its contents into the existing
smart-doc-analyzer project, merging server and client directories and choosing
Replace for conflicting **source files**. The ZIP contains no .env, databases,
documents, model weights, installed dependencies or compiled client output.
Keep your existing .env settings; the included examples are references only.
Do not change your existing administrator password or recreate the database.

## 2. Check the backend

From project root (PowerShell):

```powershell
cd server
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt -r requirements-dev.txt
python -m pip check
python -m compileall app
python -m unittest discover -s tests -v
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

If your virtual environment is already active, omit Activate.ps1. Existing
admin setup is retained. Development settings default to allowing guest and
registration as before. Check server/.env if you previously configured different
hosts, origins or a custom data directory.

## 3. Check the frontend

In a second PowerShell terminal from project root:

```powershell
cd client
npm ci
npm run build
npm run dev
```

Use http://localhost:5173 and sign in with the existing account. The PDF export
library and admin dashboard are loaded on demand; some build-size warnings may
still appear. Build completion is more important than suppressing warnings.

## 4. Final regression checklist

| Test | Expected |
| --- | --- |
| Existing user login / logout | Correct credentials work; revoked/expired session rejected |
| Existing workspace | Existing documents and previous messages still visible |
| Upload PDF, then PNG/JPEG to same workspace | Existing workspace stays active; new ready documents appear |
| Duplicate file | No duplicate indexed document |
| Unsupported file or over 10 MB | Request rejected with clear error |
| PDF over 150 pages or over OCR limit | Processing fails safely with explanatory status |
| Ask, then follow up after backend restart | Prior completed cited exchanges are available |
| Summarize and quiz | Results and citations display |
| Financial analysis | Correct invoice totals and line items; no unsupported facts invented |
| Nonfinancial upload and analysis | Unknown/nonfinancial result handled |
| Delete a message, then ask follow-up | Deleted turn is excluded from persistent history |
| Delete a disposable workspace | Confirmation, workspace removed, other workspaces unaffected |
| Second ordinary account | Cannot read, query, delete or preview another user's workspace |
| Ordinary account on /api/v1/admin/overview | 403 |
| Signed out on protected routes | 401 |
| Administrator dashboard | Loads, statistics and activation audit work; other users' chat text not shown |
| Export conversation as PDF | PDF downloads on demand |
| Refresh page and restart server | Workspace records persist |
| Request guard tests | Size limits, headers and rate checks pass |

Use a disposable account/workspace for deletion and rate-limit tests. Rate
limits include failed attempts; do not intentionally exhaust your real admin
account's login allowance.

## 5. Validation performed for this package

The uploaded backend and frontend source were inspected together. Python syntax
compilation, isolated request-guard tests, JSX parsing and Compose YAML parsing
were checked in the review environment. Full dependency-based backend tests,
Vite production build, OCR/LLM end-to-end runs and Docker/Caddy deployment require
your local/hosting environment. Prior successful Step 24 tests are not evidence
that the updated release has passed all regression checks.

Once tests and manual checks pass, choose a real deployment host/domain and
follow README.md. Do not publish the app or push private data to GitHub before
checking the security and maintenance guidance.
