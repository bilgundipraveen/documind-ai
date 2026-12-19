"""Step 23.5: analyze one ready document in an authenticated workspace."""
import logging
from pathlib import PurePosixPath
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from app.database import Document, SessionLocal
from app.routes.workspaces import get_owned_workspace_id, prevent_private_cache
from app.routes.query import generate_response
from app.utils.vector_store import load_session_vector_store
from app.utils.financial_document import classify_financial_document
from app.utils.financial_extraction import (
    MAX_EXTRACTION_CHARS,
    extract_financial_document,
)
from app.utils.financial_validation import validate_financial_document

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/financial",
    tags=["Financial Analysis"],
    dependencies=[Depends(prevent_private_cache)],
)


class FinancialAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document_id: UUID


def get_ready_document(workspace_id: str, document_id: UUID) -> dict:
    """Resolve the public SQLite document ID to private index metadata."""
    with SessionLocal() as db:
        document = db.scalar(
            select(Document).where(
                Document.id == str(document_id),
                Document.workspace_id == workspace_id,
                Document.status == "ready",
            )
        )

        if document is None:
            raise HTTPException(
                status_code=404,
                detail="Document not found or not ready.",
            )

        return {
            "id": document.id,
            "filename": document.original_name,
            "sha256": document.sha256,
            "file_stem": PurePosixPath(document.storage_key).stem,
            "page_count": document.page_count,
        }


def collect_document_passages(
    workspace_id: str, document: dict, vector_db
) -> list[dict]:
    """Read the selected PDF's indexed chunks in page and index order."""
    if vector_db is None:
        raise HTTPException(
            status_code=409,
            detail="Document index is unavailable.",
        )

    rows = []
    total_chars = 0

    for position, chunk_id in sorted(
        vector_db.index_to_docstore_id.items()
    ):
        chunk = vector_db.docstore.search(chunk_id)
        metadata = getattr(chunk, "metadata", None)

        if not isinstance(metadata, dict):
            continue

        # All identities must match; filenames alone are not unique.
        if (
            metadata.get("session_id") != workspace_id
            or metadata.get("content_hash") != document["sha256"]
            or metadata.get("document_id") != document["file_stem"]
        ):
            continue

        content = getattr(chunk, "page_content", "")
        if not isinstance(content, str) or not content.strip():
            continue
        content = content.strip()

        page = metadata.get("page")
        if type(page) is not int or not 1 <= page <= document["page_count"]:
            raise HTTPException(
                status_code=409,
                detail="Document index has invalid page metadata.",
            )

        total_chars += len(content)
        if total_chars > MAX_EXTRACTION_CHARS:
            raise HTTPException(
                status_code=413,
                detail="Document exceeds the financial analysis text limit.",
            )

        rows.append((page, position, content))

    if not rows:
        raise HTTPException(
            status_code=409,
            detail="No matching indexed text found for this document.",
        )

    rows.sort(key=lambda row: (row[0], row[1]))

    return [
        {
            "source_id": f"S{index}",
            "page": page,
            "source": document["filename"],
            "content": content,
        }
        for index, (page, _, content) in enumerate(rows, start=1)
    ]


def generate_classification(system: str, prompt: str) -> str:
    return generate_response(
        system, prompt, require_complete=True, task="rewrite"
    )


def generate_extraction(system: str, prompt: str) -> str:
    system += (
        "\nPassages may overlap because of document chunking. "
        "Do not count repeated text from overlapping passages as "
        "additional line items. Preserve genuinely separate items."
    )

    return generate_response(
        system, prompt, require_complete=True, task="query"
    )


@router.post("/analyze")
def analyze_financial_document(
    data: FinancialAnalysisRequest,
    workspace_id: str = Depends(get_owned_workspace_id),
):
    try:
        document = get_ready_document(workspace_id, data.document_id)

        vector_db = load_session_vector_store(workspace_id)
        passages = collect_document_passages(
            workspace_id, document, vector_db
        )

        indexed_pages = sorted({item["page"] for item in passages})
        missing_pages = sorted(
            set(range(1, document["page_count"] + 1)) - set(indexed_pages)
        )

        warnings = []
        if missing_pages:
            warnings.append(
                "Some pages have no indexed readable text; "
                "financial analysis may be incomplete."
            )

        text = "\n\n".join(item["content"] for item in passages)

        document_type = classify_financial_document(
            text, generate_classification
        )

        response = {
            "document_id": document["id"],
            "filename": document["filename"],
            "document_type": document_type,
            "coverage": {
                "page_count": document["page_count"],
                "indexed_pages": indexed_pages,
                "missing_pages": missing_pages,
                "chunk_count": len(passages),
            },
            "warnings": warnings,
            "sources": passages,
        }

        if document_type == "unknown":
            return {
                **response,
                "status": "unsupported",
                "analysis": None,
                "validation": None,
                "message": "Document was not classified as a bill, invoice or receipt.",
            }

        try:
            analysis = extract_financial_document(
                passages, document_type, generate_extraction
            )
        except ValueError:
            logger.warning("Financial extraction returned invalid structured data.")
            raise HTTPException(
                status_code=502,
                detail="AI returned invalid financial document data. Please retry.",
            ) from None

        validation = validate_financial_document(analysis, passages)

        if not validation["source_validation"]["passed"]:
            warnings.append("Some extracted fields lack matching literal evidence.")

        if validation["amount_validation"]["status"] == "mismatch":
            warnings.append(
                "Reported amounts do not match the supported arithmetic check."
            )

        return {
            **response,
            "status": "completed",
            "analysis": analysis.model_dump(mode="json"),
            "validation": validation,
        }

    except HTTPException:
        raise
    except Exception as exc:
        # Do not include private financial text or raw LLM output in logs.
        logger.error("Financial analysis failed (%s).", type(exc).__name__)
        raise HTTPException(
            status_code=500,
            detail="Financial analysis failed. Please try again.",
        ) from None
