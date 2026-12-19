import logging
import shutil
from pathlib import Path
from threading import Lock
from uuid import UUID, uuid4

from langchain_community.vectorstores import FAISS
from app.config import FAISS_INDEX_PATH
from app.utils.embeddings import embedding_model

logger = logging.getLogger(__name__)
store_lock = Lock()
SESSION_INDEX_ROOT = FAISS_INDEX_PATH / "sessions"


class IndexRollbackError(RuntimeError):
    """Index rollback failed; preserve original documents for recovery."""


def get_session_index_path(session_id: str) -> Path:
    return SESSION_INDEX_ROOT / UUID(session_id).hex


def _load(index_path: Path):
    # The index contains a pickle. Only application-generated private indexes
    # may be loaded. Refuse redirected index paths/files (not a signature check).
    root = SESSION_INDEX_ROOT.resolve()
    if index_path.is_symlink() or index_path.resolve().parent != root:
        raise ValueError("Invalid index location.")
    for filename in ("index.faiss", "index.pkl"):
        path = index_path / filename
        if path.is_symlink() or not path.is_file() or path.resolve().parent != index_path.resolve():
            raise ValueError("Invalid index file.")
    return FAISS.load_local(
        str(index_path), embedding_model, allow_dangerous_deserialization=True,
    )


def _remove_backup(path: Path):
    try:
        if path.exists():
            shutil.rmtree(path)
    except OSError:
        logger.exception("Could not remove temporary index directory.")


def create_vector_store(texts, metadatas, session_id: str, *, on_indexed=None):
    """Append, stage and publish an index; roll back if metadata commit fails."""
    if not texts or len(texts) != len(metadatas):
        raise ValueError("Nonempty text and matching metadata are required.")

    index_path = get_session_index_path(session_id)
    metadata = [{**item, "session_id": session_id} for item in metadatas]
    logger.info("Generating embeddings for %s chunks.", len(texts))
    new_store = FAISS.from_texts(
        texts=texts, embedding=embedding_model, metadatas=metadata,
    )

    with store_lock:
        SESSION_INDEX_ROOT.mkdir(parents=True, exist_ok=True)
        stage = SESSION_INDEX_ROOT / f".stage-{index_path.name}-{uuid4().hex}"
        backup = SESSION_INDEX_ROOT / f".backup-{index_path.name}-{uuid4().hex}"
        old_moved = False
        published = False
        try:
            if index_path.exists():
                existing_store = _load(index_path)
                # Remove orphan chunks if a previous interrupted upload left an
                # indexed hash without a ready document row. Ordinary appends
                # never contain hashes already indexed and recorded.
                incoming_hashes = {m["content_hash"] for m in metadata if m.get("content_hash")}
                stale_ids = [
                    doc_id for doc_id in existing_store.index_to_docstore_id.values()
                    if getattr(existing_store.docstore.search(doc_id), "metadata", {}).get("content_hash") in incoming_hashes
                ]
                if stale_ids:
                    existing_store.delete(ids=stale_ids)
                existing_store.merge_from(new_store)
                combined = existing_store
            else:
                combined = new_store

            stage.mkdir()
            combined.save_local(str(stage))

            if index_path.exists():
                index_path.rename(backup)
                old_moved = True
            stage.rename(index_path)
            published = True

            if on_indexed is not None:
                on_indexed()
        except Exception:
            try:
                if published:
                    shutil.rmtree(index_path)
                if old_moved:
                    backup.rename(index_path)
            except OSError as exc:
                logger.exception("Index rollback failed.")
                raise IndexRollbackError("Index rollback failed.") from exc
            raise
        finally:
            _remove_backup(stage)

        _remove_backup(backup)
        logger.info("Session FAISS index saved.")
        return combined


def load_session_vector_store(session_id: str):
    path = get_session_index_path(session_id)
    with store_lock:
        return _load(path) if path.exists() else None


def get_session_document_hashes(session_id: str) -> set[str]:
    vector_db = load_session_vector_store(session_id)
    if vector_db is None:
        return set()
    hashes = set()
    for doc_id in vector_db.index_to_docstore_id.values():
        document = vector_db.docstore.search(doc_id)
        file_hash = getattr(document, "metadata", {}).get("content_hash")
        if file_hash:
            hashes.add(file_hash)
    return hashes
