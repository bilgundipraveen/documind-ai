import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.routes.upload import router as upload_router
from app.routes.query import router as query_router

# ─── Logging ───────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
)
logger = logging.getLogger(__name__)

# ─── Constants ─────────────────────────────────────────────────────────────────
API_PREFIX = "/api/v1"
IMAGES_DIR = Path("extracted_images")

ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]

# ─── Lifespan (startup / shutdown) ────────────────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    IMAGES_DIR.mkdir(parents=True, exist_ok=True)
    logger.info(f"Ensured '{IMAGES_DIR}' directory exists.")
    logger.info("Smart Document Analyzer API is starting up...")
    yield
    # Shutdown
    logger.info("Smart Document Analyzer API is shutting down.")


# ─── App ───────────────────────────────────────────────────────────────────────
app = FastAPI(
    title="Smart Document Analyzer API",
    version="1.0.0",
    lifespan=lifespan,
)

# ─── CORS (must be added before mounting static files) ────────────────────────
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── Static Files (mounted once, after CORS) ──────────────────────────────────
app.mount(
    "/images",
    StaticFiles(directory=str(IMAGES_DIR)),
    name="images",
)

# ─── Routers ───────────────────────────────────────────────────────────────────
app.include_router(upload_router, prefix=API_PREFIX, tags=["Upload"])
app.include_router(query_router, prefix=API_PREFIX, tags=["Query"])


# ─── Base Routes ───────────────────────────────────────────────────────────────
@app.get("/", tags=["Root"])
def home():
    return {
        "status": "running",
        "service": "Smart Document Analyzer API",
        "version": "1.0.0",
        "docs": "/docs",
    }


@app.get("/health", tags=["Health"])
def health_check():
    return {
        "status": "healthy",
        "images_directory": str(IMAGES_DIR),
        "images_dir_exists": IMAGES_DIR.exists(),
    }