"""Durable workspace records. Call only after HTTP workspace ownership is checked."""
import re
from sqlalchemy import select, delete
from sqlalchemy.orm import aliased
from app.database import Document, Message, Workspace, SessionLocal, utc_now

STORAGE_KEY_PATTERN = re.compile(
    r"(?P<job>[0-9a-f]{32})/(?P<stem>[0-9a-f]{32})\.(?P<extension>pdf|jpg|jpeg|png)"
)
IMAGE_NAME_PATTERN = re.compile(
    r"(?P<stem>[0-9a-f]{32})_page[1-9][0-9]*_[0-9]+\.(?P<ext>png|jpg|jpeg|gif|bmp|webp|tiff|jpx)"
)


def parse_storage_key(storage_key):
    return STORAGE_KEY_PATTERN.fullmatch(storage_key or "")


def save_exchange(workspace_id, question, answer, sources=None, details=None):
    """Store a complete exchange atomically, not a partial streamed answer."""
    with SessionLocal.begin() as db:
        workspace = db.get(Workspace, workspace_id)
        if workspace is None:
            raise ValueError("Workspace does not exist.")
        user = Message(workspace_id=workspace_id, role="user", content=question)
        assistant = Message(
            workspace_id=workspace_id, role="assistant", content=answer,
            sources=sources or [], details=details or {},
        )
        db.add(user)
        db.flush()
        db.add(assistant)
        db.flush()
        workspace.updated_at = utc_now()
        return {"user_message_id": user.id, "assistant_message_id": assistant.id}


def clear_persisted_messages(workspace_id):
    with SessionLocal.begin() as db:
        workspace = db.get(Workspace, workspace_id)
        if workspace is None:
            raise ValueError("Workspace does not exist.")
        db.execute(delete(Message).where(Message.workspace_id == workspace_id))
        workspace.updated_at = utc_now()


def save_indexed_documents(workspace_id, records):
    """Commit metadata after indexing. A retry can reconcile an existing row."""
    if not records:
        return
    with SessionLocal.begin() as db:
        workspace = db.get(Workspace, workspace_id)
        if workspace is None:
            raise ValueError("Workspace does not exist.")
        for record in records:
            item = db.scalar(select(Document).where(
                Document.workspace_id == workspace_id,
                Document.sha256 == record["sha256"],
            ))
            if item is None:
                item = Document(workspace_id=workspace_id, **record, status="ready")
                db.add(item)
            else:
                for key, value in record.items():
                    setattr(item, key, value)
                item.status = "ready"
        workspace.updated_at = utc_now()



def get_ready_document_hashes(workspace_id):
    with SessionLocal() as db:
        return set(db.scalars(select(Document.sha256).where(
            Document.workspace_id == workspace_id,
            Document.status == "ready",
        )).all())


def workspace_document_sizes(workspace_id):
    with SessionLocal() as db:
        return dict(db.execute(select(Document.sha256, Document.size_bytes).where(
            Document.workspace_id == workspace_id,
        )).all())

def owns_document_image(workspace_id, job_id, document_stem):
    """Require an exact stored original key, including all supported extensions."""
    if not re.fullmatch(r"[0-9a-f]{32}", job_id) or not re.fullmatch(r"[0-9a-f]{32}", document_stem):
        return False
    keys = [f"{job_id}/{document_stem}.{ext}" for ext in ("pdf", "jpg", "jpeg", "png")]
    with SessionLocal() as db:
        return db.scalar(select(Document.id).where(
            Document.workspace_id == workspace_id,
            Document.status == "ready",
            Document.storage_key.in_(keys),
        ).limit(1)) is not None


MAX_MEMORY_TURNS = 5
UNCITED_HISTORY_MARKER = (
    "[Previous answer unavailable for follow-up: "
    "citation IDs missing or invalid.]"
)


def get_persisted_chat_history(workspace_id: str, limit: int = MAX_MEMORY_TURNS) -> list[dict]:
    """Load recent completed RAG exchanges from SQLite."""
    limit = max(1, min(limit, 20))
    UserMessage = aliased(Message)
    AssistantMessage = aliased(Message)
    with SessionLocal() as db:
        statement = (
            select(UserMessage, AssistantMessage)
            .join(AssistantMessage, AssistantMessage.id == UserMessage.id + 1)
            .where(
                UserMessage.workspace_id == workspace_id,
                AssistantMessage.workspace_id == workspace_id,
                UserMessage.role == "user",
                AssistantMessage.role == "assistant",
                AssistantMessage.details["intent"].as_string() == "query",
                UserMessage.edited_at.is_(None),
                AssistantMessage.edited_at.is_(None),
            )
            .order_by(AssistantMessage.id.desc())
            .limit(limit)
        )
        rows = db.execute(statement).all()
        history = []
        for user_message, assistant_message in reversed(rows):
            details = assistant_message.details or {}
            validation = details.get("citation_validation", {})
            answer = assistant_message.content
            if validation.get("all_citations_valid") is not True:
                answer = UNCITED_HISTORY_MARKER
            history.append({"question": user_message.content, "answer": answer})
        return history
