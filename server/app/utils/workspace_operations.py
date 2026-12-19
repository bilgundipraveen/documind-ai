"""In-process workspace coordination. Run the API with one worker."""
from contextlib import contextmanager
from threading import Lock

from fastapi import HTTPException
from app.config import MAX_PENDING_UPLOADS

_lock = Lock()
_active = {}
_uploads = set()
_deleting = set()


@contextmanager
def workspace_access(workspace_id: str):
    with _lock:
        if workspace_id in _deleting:
            raise HTTPException(409, "Workspace is being deleted.")
        _active[workspace_id] = _active.get(workspace_id, 0) + 1
    try:
        yield
    finally:
        with _lock:
            count = _active[workspace_id] - 1
            if count:
                _active[workspace_id] = count
            else:
                del _active[workspace_id]


def begin_upload(workspace_id: str):
    with _lock:
        if workspace_id in _deleting or workspace_id in _uploads:
            raise HTTPException(409, "This workspace already has an upload or deletion in progress. Please wait.")
        if len(_uploads) >= MAX_PENDING_UPLOADS:
            raise HTTPException(429, "Upload queue is full. Please retry shortly.", headers={"Retry-After": "15"})
        _uploads.add(workspace_id)


def finish_upload(workspace_id: str):
    with _lock:
        _uploads.discard(workspace_id)


@contextmanager
def workspace_deletion(workspace_id: str):
    with _lock:
        if workspace_id in _deleting or workspace_id in _uploads or _active.get(workspace_id):
            raise HTTPException(409, "Workspace is busy. Wait for the current operation to finish and retry.")
        _deleting.add(workspace_id)
    try:
        yield
    finally:
        with _lock:
            _deleting.discard(workspace_id)
