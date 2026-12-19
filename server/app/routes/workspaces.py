"""Authenticated owner-only workspace and history operations."""
import logging
from datetime import timezone
from pathlib import Path
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, delete, func
from sqlalchemy.orm import Session

from app.config import IMAGE_FOLDER, BASE_URL, API_PREFIX, MAX_WORKSPACES_PER_ACCOUNT
from app.database import Document, Message, User, Workspace, get_db, utc_now
from app.routes.auth import get_current_user
from app.utils.workspace_storage import parse_storage_key, IMAGE_NAME_PATTERN
from app.utils.workspace_operations import workspace_access, workspace_deletion
from app.utils.workspace_cleanup import owned_job_ids, stage_workspace_files

logger = logging.getLogger(__name__)


def prevent_private_cache(response: Response):
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/workspaces", tags=["Workspaces"], dependencies=[Depends(prevent_private_cache)])


class WorkspaceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="New workspace", min_length=1, max_length=200)


class WorkspaceRename(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=200)


def iso_utc(value):
    return value.replace(tzinfo=timezone.utc).isoformat() if value is not None else None


def clean_title(title: str) -> str:
    title = title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Workspace title cannot be empty.")
    return title


def normalize_id(workspace_id):
    try:
        return str(UUID(str(workspace_id)))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=404, detail="Workspace not found.") from None


def owned_workspace(db: Session, account: User, workspace_id: str | UUID) -> Workspace:
    """No admin bypass: ordinary workspace operations are owner-only."""
    normalized = normalize_id(workspace_id)
    item = db.scalar(select(Workspace).where(
        Workspace.id == normalized, Workspace.user_id == account.id,
    ))
    if item is None:
        raise HTTPException(status_code=404, detail="Workspace not found.")
    return item


def get_owned_workspace_id(
    session_id: str = Header(..., alias="X-Session-ID"),
    account: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Keep protected upload, retrieval and study requests active until completion."""
    normalized = normalize_id(session_id)
    owned_workspace(db, account, normalized)
    with workspace_access(normalized):
        # Recheck after acquiring access; another request may have just deleted it.
        db.rollback()
        yield owned_workspace(db, account, normalized).id


def workspace_data(item: Workspace) -> dict:
    return {
        "id": item.id, "title": item.title,
        "created_at": iso_utc(item.created_at), "updated_at": iso_utc(item.updated_at),
    }


def message_data(item: Message) -> dict:
    return {
        "id": item.id, "role": item.role, "content": item.content,
        "sources": item.sources, "details": item.details,
        "created_at": iso_utc(item.created_at), "edited_at": iso_utc(item.edited_at),
    }


def document_data(item: Document) -> dict:
    return {
        "id": item.id, "filename": item.original_name, "bytes": item.size_bytes,
        "pages": item.page_count, "status": item.status, "created_at": iso_utc(item.created_at),
    }


def document_images(rows):
    """Reconstruct private preview URLs from ready, owned document records."""
    images = []
    root = Path(IMAGE_FOLDER).resolve()
    for row in rows:
        key = parse_storage_key(row.storage_key)
        if row.status != "ready" or key is None:
            continue
        folder = root / key["job"]
        if folder.is_symlink() or not folder.is_dir() or folder.resolve().parent != root:
            continue
        prefix = f'{key["stem"]}_page'
        for path in sorted(folder.glob(prefix + "*")):
            match = IMAGE_NAME_PATTERN.fullmatch(path.name)
            if match and match["stem"] == key["stem"] and path.is_file() and not path.is_symlink():
                images.append(
                    f"{BASE_URL.rstrip('/')}{API_PREFIX}/images/{key['job']}/{path.name}"
                )
    return list(dict.fromkeys(images))


@router.post("", status_code=201)
def create_workspace(data: WorkspaceCreate, account: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    if db.scalar(select(func.count()).select_from(Workspace).where(Workspace.user_id == account.id)) >= MAX_WORKSPACES_PER_ACCOUNT:
        raise HTTPException(409, "Workspace limit reached. Delete an unused workspace first.")
    item = Workspace(user_id=account.id, title=clean_title(data.title))
    db.add(item)
    db.commit()
    db.refresh(item)
    return workspace_data(item)


@router.get("")
def list_workspaces(account: User = Depends(get_current_user), db: Session = Depends(get_db),
                    limit: int = Query(default=50, ge=1, le=100),
                    offset: int = Query(default=0, ge=0)):
    items = db.scalars(
        select(Workspace).where(Workspace.user_id == account.id)
        .order_by(Workspace.updated_at.desc(), Workspace.id.desc())
        .offset(offset).limit(limit + 1)
    ).all()
    return {"workspaces": [workspace_data(item) for item in items[:limit]],
            "has_more": len(items) > limit}


@router.get("/{workspace_id}")
def get_workspace(workspace_id: UUID, account: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    return workspace_data(owned_workspace(db, account, workspace_id))


@router.patch("/{workspace_id}")
def rename_workspace(workspace_id: UUID, data: WorkspaceRename,
                     account: User = Depends(get_current_user), db: Session = Depends(get_db)):
    item = owned_workspace(db, account, workspace_id)
    with workspace_access(item.id):
        item.title = clean_title(data.title)
        db.commit()
        db.refresh(item)
        return workspace_data(item)


@router.get("/{workspace_id}/messages")
def list_messages(workspace_id: UUID, account: User = Depends(get_current_user),
                  db: Session = Depends(get_db), limit: int = Query(default=50, ge=1, le=100),
                  before_id: int | None = Query(default=None, ge=1)):
    item = owned_workspace(db, account, workspace_id)
    statement = select(Message).where(Message.workspace_id == item.id)
    if before_id is not None:
        statement = statement.where(Message.id < before_id)
    rows = db.scalars(statement.order_by(Message.id.desc()).limit(limit + 1)).all()
    selected = rows[:limit]
    return {"messages": [message_data(row) for row in reversed(selected)],
            "has_more": len(rows) > limit,
            "next_before_id": selected[-1].id if len(rows) > limit and selected else None}


@router.get("/{workspace_id}/documents")
def list_documents(workspace_id: UUID, account: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    item = owned_workspace(db, account, workspace_id)
    with workspace_access(item.id):
        rows = db.scalars(select(Document).where(Document.workspace_id == item.id)
                          .order_by(Document.created_at, Document.id)).all()
        return {"documents": [document_data(row) for row in rows],
                "images": document_images(rows)}


@router.delete("/{workspace_id}/messages/{message_id}")
def delete_message(workspace_id: UUID, message_id: int,
                   account: User = Depends(get_current_user), db: Session = Depends(get_db)):
    item = owned_workspace(db, account, workspace_id)
    with workspace_access(item.id):
        result = db.execute(delete(Message).where(
            Message.workspace_id == item.id, Message.id == message_id,
        ))
        if result.rowcount != 1:
            db.rollback()
            raise HTTPException(status_code=404, detail="Message not found.")
        item.updated_at = utc_now()
        db.commit()
    return {"deleted_message_id": message_id, "memory_reset": True}


@router.delete("/{workspace_id}")
def delete_workspace(workspace_id: UUID, account: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Permanently delete an owned workspace and its indexed content."""
    item = owned_workspace(db, account, workspace_id)
    key = item.id
    with workspace_deletion(key):
        # Refresh ownership and records under the deletion reservation.
        db.rollback()
        item = owned_workspace(db, account, key)
        records = db.scalars(select(Document).where(Document.workspace_id == key)).all()
        known_jobs = set()
        for record in records:
            parsed = parse_storage_key(record.storage_key)
            if parsed is None:
                raise HTTPException(409, "Workspace contains an unrecognized storage key. Administrator review required.")
            known_jobs.add(parsed["job"])

        try:
            jobs = owned_job_ids(key, known_jobs)
            # A job directory must never be shared with another workspace.
            for job in jobs:
                other = db.scalar(select(Document.id).where(
                    Document.workspace_id != key,
                    Document.storage_key.startswith(job + "/"),
                ).limit(1))
                if other is not None:
                    raise HTTPException(409, "Storage ownership conflict. Administrator review required.")
            with stage_workspace_files(key, jobs) as cleanup:
                # Explicit child deletion plus existing foreign-key cascades.
                db.execute(delete(Message).where(Message.workspace_id == key))
                db.execute(delete(Document).where(Document.workspace_id == key))
                db.delete(item)
                db.commit()
        except HTTPException:
            db.rollback()
            raise
        except Exception:
            db.rollback()
            logger.exception("Workspace deletion failed.")
            raise HTTPException(500, "Could not delete workspace. Please retry or contact the administrator.") from None

        return {"deleted_workspace_id": key, "cleanup_pending": cleanup["pending"]}
