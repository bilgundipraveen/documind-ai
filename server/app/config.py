
import os
from pathlib import Path
from urllib.parse import urlsplit
from dotenv import load_dotenv

# ==========================================
# PROJECT DIRECTORIES
# ==========================================

BASE_DIR = Path(__file__).resolve().parent.parent

load_dotenv(BASE_DIR / ".env")

# Default paths are unchanged for existing local data.
DATA_ROOT = Path(os.getenv("DOCUMIND_DATA_ROOT", str(BASE_DIR))).expanduser().resolve()
UPLOAD_FOLDER = DATA_ROOT / "uploaded_docs"
IMAGE_FOLDER = DATA_ROOT / "extracted_images"
FAISS_INDEX_PATH = DATA_ROOT / "faiss_index"

# ==========================================
# API CONFIGURATION
# ==========================================

API_PREFIX = "/api/v1"

BASE_URL = os.getenv(
    "BASE_URL", "http://127.0.0.1:8000"
).rstrip("/")

APP_ENV = os.getenv("APP_ENV", "development").strip().lower()
if APP_ENV not in {"development", "production"}:
    raise ValueError("APP_ENV must be development or production.")
PRODUCTION = APP_ENV == "production"

def env_flag(name, default):
    value = os.getenv(name, "true" if default else "false").strip().lower()
    if value not in {"true", "false", "1", "0"}:
        raise ValueError(f"{name} must be true or false.")
    return value in {"true", "1"}

def bounded_int(name, default, minimum, maximum):
    value = int(os.getenv(name, str(default)))
    if not minimum <= value <= maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}.")
    return value

def origin(value):
    parsed = urlsplit(value)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username or parsed.password or parsed.path not in {"", "/"}
            or parsed.query or parsed.fragment or "*" in value or any(c.isspace() for c in value)):
        raise ValueError("Origins and BASE_URL must be explicit HTTP(S) origins.")
    # Force validation of port.
    _ = parsed.port
    if PRODUCTION and parsed.scheme != "https":
        raise ValueError("Production origins must use HTTPS.")
    return value.rstrip("/")

BASE_URL = origin(BASE_URL)
default_origins = "" if PRODUCTION else "http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174"
ALLOWED_ORIGINS = [origin(v.strip()) for v in os.getenv("ALLOWED_ORIGINS", default_origins).split(",") if v.strip()]
ALLOWED_HOSTS = [v.strip() for v in os.getenv("ALLOWED_HOSTS", "" if PRODUCTION else "localhost,127.0.0.1,[::1],testserver").split(",") if v.strip()]
if PRODUCTION and (not ALLOWED_HOSTS or any("*" in h for h in ALLOWED_HOSTS)):
    raise ValueError("Production requires explicit ALLOWED_HOSTS.")
ALLOW_GUESTS = env_flag("ALLOW_GUESTS", not PRODUCTION)
ALLOW_REGISTRATION = env_flag("ALLOW_REGISTRATION", not PRODUCTION)
ENABLE_API_DOCS = env_flag("ENABLE_API_DOCS", not PRODUCTION)
MAX_AI_CONCURRENCY = bounded_int("MAX_AI_CONCURRENCY", 3, 1, 8)
MAX_PENDING_UPLOADS = bounded_int("MAX_PENDING_UPLOADS", 4, 1, 16)
MAX_PDF_PAGES = bounded_int("MAX_PDF_PAGES", 150, 1, 500)
MAX_OCR_PAGES = bounded_int("MAX_OCR_PAGES", 50, 1, 150)
MAX_DOCUMENT_TEXT_CHARS = bounded_int("MAX_DOCUMENT_TEXT_CHARS", 500000, 10000, 2000000)
MAX_WORKSPACE_DOCUMENTS = bounded_int("MAX_WORKSPACE_DOCUMENTS", 30, 1, 100)
MAX_WORKSPACE_UPLOAD_MB = bounded_int("MAX_WORKSPACE_UPLOAD_MB", 200, 10, 1000)
MAX_WORKSPACES_PER_ACCOUNT = bounded_int("MAX_WORKSPACES_PER_ACCOUNT", 30, 1, 100)
LLM_TIMEOUT_SECONDS = bounded_int("LLM_TIMEOUT_SECONDS", 60, 10, 180)


# ==========================================
# GROQ CONFIGURATION
# ==========================================

GROQ_API_KEY = os.getenv("GROQ_API_KEY")

LLM_MODEL = os.getenv(
    "LLM_MODEL", "openai/gpt-oss-120b"
)

TEMPERATURE = 0.1
MAX_TOKENS = 800

# ==========================================
# EMBEDDING CONFIGURATION
# ==========================================

EMBEDDING_MODEL = os.getenv(
    "EMBEDDING_MODEL",
    "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
)

# ==========================================
# RAG CONFIGURATION
# ==========================================

CHUNK_SIZE = 1200
CHUNK_OVERLAP = 250

RETRIEVAL_K = 6
FETCH_K = 20
MMR_LAMBDA = 0.7
MAX_CONTEXT_CHARS = 6000

# ==========================================
# FILE UPLOAD CONFIGURATION
# ==========================================

MAX_FILES = bounded_int("MAX_FILES", 3, 1, 10)

MAX_FILE_SIZE_MB = bounded_int("MAX_FILE_SIZE_MB", 10, 1, 50)

MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024

if MAX_FILES <= 0 or MAX_FILE_SIZE_MB <= 0:
    raise ValueError("Upload limits must be positive.")

# ==========================================
# OCR CONFIGURATION
# ==========================================

TESSERACT_CMD = os.getenv("TESSERACT_CMD") or None
POPPLER_PATH = os.getenv("POPPLER_PATH") or None

OCR_LANGUAGES = "eng+hin+kan"

# ==========================================
# BACKGROUND PROCESSING
# ==========================================

JOB_EXPIRY_SECONDS = 3600
