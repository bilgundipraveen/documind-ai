import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app.config import (
    API_PREFIX, ALLOWED_ORIGINS, ALLOWED_HOSTS, UPLOAD_FOLDER, IMAGE_FOLDER,
    ENABLE_API_DOCS, PRODUCTION, MAX_FILES, MAX_FILE_SIZE_BYTES, MAX_AI_CONCURRENCY,
)
from app.utils.request_guard import RequestGuard, WindowLimiter
from app.database import initialize_database
from app.routes import auth, workspaces, admin
from app.routes.upload import router as upload_router
from app.routes.query import router as query_router
from app.routes.financial import router as financial_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s | %(levelname)s | %(message)s")
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    UPLOAD_FOLDER.mkdir(parents=True, exist_ok=True)
    IMAGE_FOLDER.mkdir(parents=True, exist_ok=True)
    # AdminAuditEvent is registered by the admin router before this call.
    # create_all and counter seeding are repeatable; existing rows are preserved.
    initialize_database()
    logger.info("Required directories and database schema initialized.")
    logger.info("DocuMind AI — Document Intelligence API is starting up...")
    yield
    logger.info("DocuMind AI — Document Intelligence API is shutting down.")


app = FastAPI(
    title="DocuMind AI — Document Intelligence API",
    description="Multilingual RAG-based document analysis API with OCR, semantic search and streaming responses.",
    version="1.0.0",
    lifespan=lifespan,
    docs_url="/docs" if ENABLE_API_DOCS else None,
    redoc_url="/redoc" if ENABLE_API_DOCS else None,
    openapi_url="/openapi.json" if ENABLE_API_DOCS else None,
)
app.state.request_limiter = WindowLimiter()
app.add_middleware(
    RequestGuard, limiter=app.state.request_limiter, api_prefix=API_PREFIX,
    upload_body_limit=MAX_FILES * MAX_FILE_SIZE_BYTES + 1024 * 1024,
    max_ai_concurrency=MAX_AI_CONCURRENCY, production=PRODUCTION,
)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=ALLOWED_HOSTS)
app.add_middleware(
    CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Session-ID"],
    expose_headers=["Retry-After"],
)
@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    # Do not reflect input values (passwords, tokens or document content).
    return JSONResponse(status_code=422, content={"detail": [
        {"loc": list(item.get("loc", ())), "msg": "Invalid or missing value.", "type": item.get("type", "validation_error")}
        for item in exc.errors()
    ]}, headers={"Cache-Control": "no-store"})

app.include_router(upload_router, prefix=API_PREFIX, tags=["Upload"])
app.include_router(query_router, prefix=API_PREFIX, tags=["Query"])
app.include_router(auth.router, prefix=API_PREFIX, tags=["Authentication"])
app.include_router(workspaces.router, prefix=API_PREFIX, tags=["Workspaces"])
app.include_router(financial_router, prefix=API_PREFIX)
app.include_router(admin.router, prefix=API_PREFIX)


@app.get("/", tags=["Root"])
def home():
    return {"status": "running", "service": "DocuMind AI — Document Intelligence API",
            "version": app.version, "docs": "/docs" if ENABLE_API_DOCS else None}


@app.get("/health", tags=["Health"])
def health_check():
    # Do not disclose absolute local storage paths in a public health endpoint.
    return {"status": "healthy", "images_dir_exists": IMAGE_FOLDER.exists(),
            "uploads_directory_exists": UPLOAD_FOLDER.exists()}
