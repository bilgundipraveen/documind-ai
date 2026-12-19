import logging
import re
import shutil
import time
import uuid
from io import BytesIO

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock
from typing import List, Annotated

import pymupdf
import pytesseract
from PIL import Image, ImageOps, UnidentifiedImageError

from fastapi import (
    APIRouter,
    UploadFile,
    File,
    HTTPException,
    BackgroundTasks,
    Depends,
)
from fastapi.responses import FileResponse
from pydantic import WithJsonSchema
from pdf2image import convert_from_path

from app.config import (
    UPLOAD_FOLDER,
    IMAGE_FOLDER,
    BASE_URL,
    API_PREFIX,
    MAX_FILES,
    MAX_FILE_SIZE_MB,
    MAX_FILE_SIZE_BYTES,
    TESSERACT_CMD,
    POPPLER_PATH,
    OCR_LANGUAGES,
    JOB_EXPIRY_SECONDS, MAX_PDF_PAGES, MAX_OCR_PAGES,
    MAX_DOCUMENT_TEXT_CHARS, MAX_WORKSPACE_DOCUMENTS, MAX_WORKSPACE_UPLOAD_MB,
)

from app.routes.workspaces import get_owned_workspace_id, prevent_private_cache
from app.utils.workspace_storage import save_indexed_documents, owns_document_image, get_ready_document_hashes, workspace_document_sizes
from app.utils.workspace_operations import begin_upload, finish_upload
from app.utils.chunking import chunk_text
from app.utils.vector_store import (
    create_vector_store,
    get_session_document_hashes,
    IndexRollbackError,
)

from app.utils.file_hash import calculate_file_hash

DocumentUploadFile = Annotated[
    UploadFile,
    WithJsonSchema({
        "type": "string",
        "format": "binary",
    }),
]

# ==========================================
# INITIALIZATION
# ==========================================

router = APIRouter(dependencies=[Depends(prevent_private_cache)])
logger = logging.getLogger(__name__)

UPLOAD_FOLDER.mkdir(parents=True, exist_ok=True)
IMAGE_FOLDER.mkdir(parents=True, exist_ok=True)

if TESSERACT_CMD:
    pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD

jobs = {}
jobs_lock = Lock()

executor = ThreadPoolExecutor(max_workers=1)
READ_CHUNK_SIZE = 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".jpg", ".jpeg", ".png"}
MAX_IMAGE_PIXELS = 25_000_000
MAX_PREVIEW_SIZE = (1600, 1600)
MAX_EMBEDDED_PREVIEWS = 24
MAX_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024
MAX_EMBEDDED_PREVIEW_BYTES = 16 * 1024 * 1024


class DocumentProcessingError(Exception):
    pass


# ==========================================
# EXPIRED JOB CLEANUP
# ==========================================

def cleanup_expired_jobs():
    now = time.monotonic()

    with jobs_lock:
        expired_jobs = [
            job_id for job_id, job in jobs.items()
            if job.get("finished_at") is not None
            and now - job["finished_at"] > JOB_EXPIRY_SECONDS
        ]
        for job_id in expired_jobs:
            jobs.pop(job_id, None)


# ==========================================
# SECURE FILE UPLOAD
# ==========================================

async def save_upload(file: UploadFile, job_folder: Path):
    original_name = Path(
        (file.filename or "").replace("\\", "/")
    ).name

    if not original_name or any(ord(c) < 32 or ord(c) == 127 for c in original_name):
        raise HTTPException(400, "Invalid filename.")
    if len(original_name) > 260:
        raise HTTPException(400, "Filename exceeds 260 characters.")
    extension = Path(original_name).suffix.lower()

    if extension not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Only PDF, JPG, JPEG and PNG files are supported.",
        )

    header = await file.read(8)
    await file.seek(0)

    valid_header = (
        (extension == ".pdf" and header.startswith(b"%PDF-"))
        or (extension in {".jpg", ".jpeg"} and header.startswith(b"\xff\xd8\xff"))
        or (extension == ".png" and header == b"\x89PNG\r\n\x1a\n")
    )

    if not valid_header:
        raise HTTPException(
            status_code=400,
            detail=f"'{original_name}' does not match its file format.",
        )

    file_id = uuid.uuid4().hex
    file_path = job_folder / f"{file_id}{extension}"

    size = 0

    try:
        with file_path.open("xb") as buffer:

            while True:
                chunk = await file.read(READ_CHUNK_SIZE)

                if not chunk:
                    break

                size += len(chunk)

                if size > MAX_FILE_SIZE_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=(
                            f"'{original_name}' exceeds "
                            f"{MAX_FILE_SIZE_MB} MB limit."
                        ),
                    )

                buffer.write(chunk)

        return file_path, original_name

    except Exception:
        file_path.unlink(missing_ok=True)
        raise


# ==========================================
# PDF TEXT AND IMAGE EXTRACTION
# ==========================================

def process_pdf(
    file_path: Path,
    original_name: str,
    job_id: str,
):
    texts = []
    metadatas = []
    image_paths = []

    logger.info(
        "Job %s: extracting document text.",
        job_id,
    )

    try:
        # Use the same sorted PyMuPDF extraction verified in debug_pdf.py.
        # It reconstructs the visual reading order before text chunking.
        with pymupdf.open(str(file_path)) as pdf_document:

            if pdf_document.needs_pass or pdf_document.is_encrypted:
                raise DocumentProcessingError(
                    f"'{original_name}' is password protected."
                )

            page_count = len(pdf_document)
            if not 1 <= page_count <= MAX_PDF_PAGES:
                raise DocumentProcessingError(f"PDF must contain 1–{MAX_PDF_PAGES} pages.")
            ocr_pages = 0
            extracted_chars = 0

            for page_num, page in enumerate(pdf_document):

                page_text = page.get_text("text", sort=True) or ""

                if not page_text.strip():
                    ocr_pages += 1
                    if ocr_pages > MAX_OCR_PAGES:
                        raise DocumentProcessingError(f"OCR exceeds the {MAX_OCR_PAGES}-page limit. Split the PDF and retry.")
                    rect = page.rect
                    # Bound the decoded raster before invoking Poppler.
                    if rect.width <= 0 or rect.height <= 0 or (rect.width * 300 / 72 + 2) * (rect.height * 300 / 72 + 2) > MAX_IMAGE_PIXELS:
                        raise DocumentProcessingError("A scanned PDF page is too large for OCR.")

                    logger.info(
                        "Job %s: OCR on page %s of %s.",
                        job_id,
                        page_num + 1,
                        page_count,
                    )

                    try:
                        images = convert_from_path(
                            str(file_path),
                            first_page=page_num + 1,
                            last_page=page_num + 1,
                            poppler_path=POPPLER_PATH,
                            dpi=300,
                            timeout=60,
                        )

                        try:
                            if images:
                                page_text = (
                                    pytesseract.image_to_string(
                                        images[0],
                                        lang=OCR_LANGUAGES,
                                        timeout=30,
                                    )
                                )
                        finally:
                            for image in images:
                                image.close()

                    except Exception:
                        logger.exception(
                            "OCR failed on page %s.",
                            page_num + 1,
                        )

                extracted_chars += len(page_text)
                if extracted_chars > MAX_DOCUMENT_TEXT_CHARS:
                    raise DocumentProcessingError("PDF extracted text exceeds the supported limit. Split the PDF and retry.")
                if page_text.strip():

                    for chunk in chunk_text(page_text):

                        texts.append(chunk)

                        metadatas.append({
                            "page": page_num + 1,
                            "source": original_name,
                            "document_id": file_path.stem,
                        })

    except DocumentProcessingError:
        raise

    except Exception as exc:
        logger.exception("PDF text extraction failed.")

        raise DocumentProcessingError(
            f"'{original_name}' could not be read."
        ) from exc

    if not texts:
        raise DocumentProcessingError(
            f"No readable text found in '{original_name}'."
        )

    logger.info(
        "Job %s: extracted %s chunks from %s pages.",
        job_id,
        len(texts),
        page_count,
    )

    image_directory = IMAGE_FOLDER / job_id

    logger.info(
        "Job %s: extracting embedded images.",
        job_id,
    )

    try:
        image_directory.mkdir(
            parents=True,
            exist_ok=True,
        )

        preview_bytes = 0
        seen_xrefs = set()
        with pymupdf.open(str(file_path)) as pdf_document:
            for page_index, page in enumerate(pdf_document):
                if len(image_paths) >= MAX_EMBEDDED_PREVIEWS or preview_bytes >= MAX_EMBEDDED_PREVIEW_BYTES:
                    break
                for img_index, img in enumerate(page.get_images(full=True)):
                    if len(image_paths) >= MAX_EMBEDDED_PREVIEWS or preview_bytes >= MAX_EMBEDDED_PREVIEW_BYTES:
                        break
                    try:
                        xref, width, height = img[0], img[2], img[3]
                        if xref in seen_xrefs or width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
                            continue
                        seen_xrefs.add(xref)
                        base_image = pdf_document.extract_image(xref)
                        if not base_image or len(base_image["image"]) > MAX_EMBEDDED_IMAGE_BYTES:
                            continue
                        # Only render decoded raster images; never serve raw embedded files.
                        with Image.open(BytesIO(base_image["image"])) as decoded:
                            if decoded.width * decoded.height > MAX_IMAGE_PIXELS:
                                continue
                            decoded.thumbnail(MAX_PREVIEW_SIZE, Image.Resampling.LANCZOS)
                            with decoded.convert("RGB") as rgb, BytesIO() as output:
                                rgb.save(output, format="JPEG", quality=85)
                                payload = output.getvalue()
                        if preview_bytes + len(payload) > MAX_EMBEDDED_PREVIEW_BYTES:
                            continue
                        image_name = f"{file_path.stem}_page{page_index + 1}_{img_index}.jpg"
                        (image_directory / image_name).write_bytes(payload)
                        preview_bytes += len(payload)
                        image_paths.append(
                            f"{BASE_URL.rstrip('/')}{API_PREFIX}/images/{job_id}/{image_name}"
                        )
                    except Exception:
                        logger.warning("Skipped an unreadable embedded image.")
    except Exception:
        logger.exception("PDF image extraction failed.")

    logger.info(
        "Job %s: extracted %s images.",
        job_id,
        len(image_paths),
    )

    return texts, metadatas, image_paths, page_count


# ==========================================
# IMAGE OCR (one logical page per image)
# ==========================================

def process_image(file_path: Path, original_name: str, job_id: str):
    expected_format = {
        ".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG",
    }[file_path.suffix.lower()]

    try:
        # Validate the decoded format and dimensions before allocating pixels.
        with Image.open(file_path) as uploaded:
            if uploaded.format != expected_format:
                raise DocumentProcessingError(
                    f"'{original_name}' does not match its image format."
                )
            width, height = uploaded.size
            if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
                raise DocumentProcessingError(
                    f"'{original_name}' exceeds the 25-megapixel image limit."
                )
            if getattr(uploaded, "n_frames", 1) != 1:
                raise DocumentProcessingError(
                    f"'{original_name}' must be a single-frame image."
                )
            uploaded.verify()

        with Image.open(file_path) as uploaded:
            # Correct phone-camera orientation and flatten PNG transparency.
            oriented = ImageOps.exif_transpose(uploaded)
            try:
                if "A" in oriented.getbands() or "transparency" in oriented.info:
                    with oriented.convert("RGBA") as rgba:
                        rgb = Image.new("RGB", rgba.size, "white")
                        with rgba.getchannel("A") as alpha:
                            rgb.paste(rgba, mask=alpha)
                else:
                    rgb = oriented.convert("RGB")
                with rgb:
                    logger.info("Job %s: OCR on uploaded image.", job_id)
                    with ImageOps.grayscale(rgb) as grayscale:
                        text = pytesseract.image_to_string(
                            grayscale, lang=OCR_LANGUAGES, timeout=30
                        )
                    if not text.strip():
                        raise DocumentProcessingError(
                            f"No readable text found in '{original_name}'."
                        )
                    if len(text) > MAX_DOCUMENT_TEXT_CHARS:
                        raise DocumentProcessingError("Image OCR text exceeds the supported limit.")
                    texts = list(chunk_text(text))
                    if not texts:
                        raise DocumentProcessingError(
                            f"No readable text found in '{original_name}'."
                        )

                    # Save a sanitized thumbnail at the existing private image
                    # endpoint, using its required naming convention.
                    image_directory = IMAGE_FOLDER / job_id
                    image_directory.mkdir(parents=True, exist_ok=True)
                    image_name = f"{file_path.stem}_page1_0.png"
                    with rgb.copy() as preview:
                        preview.thumbnail(MAX_PREVIEW_SIZE, Image.Resampling.LANCZOS)
                        preview.save(image_directory / image_name, format="PNG")
            finally:
                oriented.close()

    except DocumentProcessingError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError) as exc:
        raise DocumentProcessingError(
            f"'{original_name}' is invalid or could not be read."
        ) from exc
    except Exception as exc:
        logger.exception("Image OCR failed.")
        raise DocumentProcessingError(
            f"OCR failed for '{original_name}'. Please use a clearer image and retry."
        ) from exc

    metadatas = [
        {"page": 1, "source": original_name, "document_id": file_path.stem}
        for _ in texts
    ]
    image_url = (
        f"{BASE_URL.rstrip('/')}{API_PREFIX}/images/{job_id}/{image_name}"
    )
    return texts, metadatas, [image_url], 1


def process_document(file_path: Path, original_name: str, job_id: str):
    if file_path.suffix.lower() == ".pdf":
        return process_pdf(file_path, original_name, job_id)
    return process_image(file_path, original_name, job_id)


# ==========================================
# SESSION KNOWLEDGE BASE
# ==========================================

def process_documents(
    job_id: str,
    file_paths: list,
    session_id: str,
):

    all_texts = []
    all_metadatas = []
    all_images = []

    indexed_files = []
    document_records = []
    skipped_duplicates = []

    total_pages = 0

    # Retrieve hashes already indexed in this session.
    # A duplicate must exist in both the index and the durable document table.
    existing_hashes = (
        get_session_document_hashes(session_id)
        & get_ready_document_hashes(session_id)
    )

    stored_sizes = workspace_document_sizes(session_id)
    workspace_bytes = sum(stored_sizes.values())
    for file_path, original_name in file_paths:

        # Generate the document fingerprint.
        file_hash = calculate_file_hash(file_path)

        # Skip duplicate documents.
        if file_hash in existing_hashes:

            logger.info(
                "Duplicate document skipped in job %s",
                job_id,
            )

            skipped_duplicates.append(original_name)

            file_path.unlink(missing_ok=True)

            continue

        size = file_path.stat().st_size
        new_count = len(stored_sizes) + (file_hash not in stored_sizes)
        new_bytes = workspace_bytes - stored_sizes.get(file_hash, 0) + size
        if new_count > MAX_WORKSPACE_DOCUMENTS or new_bytes > MAX_WORKSPACE_UPLOAD_MB * 1024 * 1024:
            raise DocumentProcessingError("Workspace document or storage limit reached. Use another workspace or delete an unused one.")
        stored_sizes[file_hash] = size
        workspace_bytes = new_bytes

        # Process new documents.
        texts, metadatas, images, pages = process_document(
            file_path,
            original_name,
            job_id,
        )

        # Store the document hash in chunk metadata.
        for metadata in metadatas:
            metadata["content_hash"] = file_hash

        all_texts.extend(texts)
        all_metadatas.extend(metadatas)
        all_images.extend(images)

        total_pages += pages

        indexed_files.append({
            "filename": original_name,
            "bytes": file_path.stat().st_size,
            "pages": pages,
        })

        document_records.append({
            "original_name": original_name,
            "storage_key": f"{job_id}/{file_path.name}",
            "sha256": file_hash,
            "size_bytes": file_path.stat().st_size,
            "page_count": pages,
        })

        # Prevent duplicates within the same upload.
        existing_hashes.add(file_hash)

    # Generate embeddings only for new documents.
    if all_texts:

        logger.info(
            "Generating embeddings for %s new chunks.",
            len(all_texts),
        )

        create_vector_store(
            all_texts,
            all_metadatas,
            session_id,
            on_indexed=lambda: save_indexed_documents(session_id, document_records),
        )

    message = (
        "Documents uploaded successfully"
        if indexed_files
        else "No new documents indexed. Duplicates skipped."
    )

    return {
        "message": message,
        "filenames": [
            file["filename"] for file in indexed_files
        ],
        "indexed_files": indexed_files,
        "skipped_duplicates": skipped_duplicates,
        "total_chunks": len(all_texts),
        "pages": total_pages,
        "images": all_images,
    }
# ==========================================
# BACKGROUND PROCESSING
# ==========================================

def run_processing_job(job_id: str, file_paths: list, session_id: str):
    """Hold the reservation until the actual worker completes."""
    logger.info("Job %s: background processing started.", job_id)
    try:
        result = executor.submit(process_documents, job_id, file_paths, session_id).result()
        if not result["indexed_files"]:
            shutil.rmtree(UPLOAD_FOLDER / job_id, ignore_errors=True)
            shutil.rmtree(IMAGE_FOLDER / job_id, ignore_errors=True)
        status = {"status": "completed", "result": result}
        logger.info("Job %s completed.", job_id)
    except Exception as exc:
        logger.exception("Job %s failed.", job_id)
        if isinstance(exc, IndexRollbackError):
            error = "Index recovery requires administrator attention. Original files retained."
        else:
            shutil.rmtree(UPLOAD_FOLDER / job_id, ignore_errors=True)
            shutil.rmtree(IMAGE_FOLDER / job_id, ignore_errors=True)
            error = str(exc) if isinstance(exc, DocumentProcessingError) else "Document processing failed. Please try again."
        status = {"status": "failed", "error": error}
    finally:
        finish_upload(session_id)

    with jobs_lock:
        jobs[job_id] = {
            **status, "session_id": session_id, "finished_at": time.monotonic()
        }


# ==========================================
# UPLOAD ENDPOINT
# ==========================================

@router.post("/upload", status_code=202)
async def upload_documents(
    background_tasks: BackgroundTasks,
    files: List[DocumentUploadFile] = File(...),
    session_id: str = Depends(get_owned_workspace_id),
):
    cleanup_expired_jobs()

    if not files or len(files) > MAX_FILES:
        raise HTTPException(
            status_code=400,
            detail=f"Upload between 1 and {MAX_FILES} documents (PDF, JPG, JPEG or PNG).",
        )

    job_id = uuid.uuid4().hex
    job_folder = UPLOAD_FOLDER / job_id
    file_paths = []
    reserved = False
    scheduled = False

    try:
        begin_upload(session_id)
        reserved = True
        job_folder.mkdir(parents=True, exist_ok=False)
        # Persist the owner workspace for deletion/recovery even if indexing fails.
        (job_folder / ".workspace-id").write_text(session_id, encoding="ascii")
        for file in files:
            file_paths.append(await save_upload(file, job_folder))

        with jobs_lock:
            jobs[job_id] = {"status": "processing", "session_id": session_id}
        background_tasks.add_task(run_processing_job, job_id, file_paths, session_id)
        scheduled = True
        logger.info("Upload accepted: %s", job_id)
        return {"job_id": job_id, "status": "processing"}

    finally:
        if reserved and not scheduled:
            finish_upload(session_id)
            shutil.rmtree(job_folder, ignore_errors=True)
            with jobs_lock:
                jobs.pop(job_id, None)
        for file in files:
            await file.close()


# ==========================================
# JOB STATUS ENDPOINT
# ==========================================

@router.get("/upload/status/{job_id}")
async def upload_status(
    job_id: str,
    session_id: str = Depends(get_owned_workspace_id),
):
    cleanup_expired_jobs()

    with jobs_lock:
        job = jobs.get(job_id)

    if not job or job.get("session_id") != session_id:
        raise HTTPException(
            status_code=404,
            detail="Job not found or expired.",
        )

    return {
        key: value
        for key, value in job.items()
        if key not in {"finished_at", "session_id"}
    }


# Private document images: the old public /images mount must be removed.
IMAGE_NAME_PATTERN = re.compile(
    r"(?P<stem>[0-9a-f]{32})_page[1-9][0-9]*_[0-9]+\.(?P<ext>png|jpg|jpeg|gif|bmp|webp|tiff|jpx)"
)
IMAGE_MEDIA_TYPES = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
    "gif": "image/gif", "bmp": "image/bmp", "webp": "image/webp",
    "tiff": "image/tiff", "jpx": "image/jpx",
}


@router.get("/images/{job_id}/{image_name}")
def private_image(job_id: str, image_name: str,
                  session_id: str = Depends(get_owned_workspace_id)):
    match = IMAGE_NAME_PATTERN.fullmatch(image_name)
    if not re.fullmatch(r"[0-9a-f]{32}", job_id) or match is None:
        raise HTTPException(status_code=404, detail="Image not found.")
    if not owns_document_image(session_id, job_id, match["stem"]):
        raise HTTPException(status_code=404, detail="Image not found.")
    root = IMAGE_FOLDER.resolve()
    path = (root / job_id / image_name).resolve()
    if not path.is_relative_to(root) or path.parent != root / job_id or not path.is_file():
        raise HTTPException(status_code=404, detail="Image not found.")
    return FileResponse(path, media_type=IMAGE_MEDIA_TYPES[match["ext"]],
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
