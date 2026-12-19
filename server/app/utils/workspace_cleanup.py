"""Stage workspace-owned files for deletion; rollback on database failure."""
import logging
import re
import shutil
from contextlib import contextmanager
from pathlib import Path
from uuid import UUID, uuid4

from app.config import UPLOAD_FOLDER, IMAGE_FOLDER
from app.utils.vector_store import get_session_index_path, store_lock

logger = logging.getLogger(__name__)
JOB_PATTERN = re.compile(r"[0-9a-f]{32}")
MARKER = ".workspace-id"


def owned_job_ids(workspace_id, known_jobs):
    """Discover newly created jobs, even if they never committed document rows."""
    jobs = set(known_jobs)
    root = Path(UPLOAD_FOLDER).resolve()
    if root.is_dir():
        for path in root.iterdir():
            if not JOB_PATTERN.fullmatch(path.name) or path.is_symlink() or not path.is_dir():
                continue
            marker = path / MARKER
            if marker.is_file() and not marker.is_symlink():
                try:
                    if marker.stat().st_size <= 36 and marker.read_text(encoding="ascii") == workspace_id:
                        jobs.add(path.name)
                except (OSError, UnicodeError):
                    logger.warning("Could not read a workspace job marker.")
    return jobs


def _safe_dir(root, name):
    root = Path(root).resolve()
    path = root / name
    if path.is_symlink() or path.resolve().parent != root:
        raise OSError("Unsafe workspace storage path.")
    if path.exists() and not path.is_dir():
        raise OSError("Invalid workspace storage directory.")
    return path


@contextmanager
def stage_workspace_files(workspace_id, jobs):
    """Move directories out of live paths, then commit or restore them."""
    token = UUID(workspace_id).hex
    staged = []
    cleanup = {"pending": False}

    def move(path):
        if path.exists():
            destination = path.parent / f".deleted-{token}-{uuid4().hex}"
            path.rename(destination)
            staged.append((path, destination))

    try:
        for job in sorted(jobs):
            if not JOB_PATTERN.fullmatch(job):
                raise OSError("Invalid workspace job ID.")
            for root in {Path(UPLOAD_FOLDER).resolve(), Path(IMAGE_FOLDER).resolve()}:
                move(_safe_dir(root, job))

        # Coordinate with all vector-store readers and writers.
        with store_lock:
            index = get_session_index_path(workspace_id)
            root = index.parent.resolve()
            move(_safe_dir(root, index.name))
            if root.exists():
                for path in root.iterdir():
                    if re.fullmatch(rf"\.(?:stage|backup)-{token}-[0-9a-f]{{32}}", path.name):
                        move(_safe_dir(root, path.name))
        yield cleanup
    except BaseException:
        for original, destination in reversed(staged):
            try:
                destination.rename(original)
            except OSError:
                logger.exception("Workspace deletion rollback could not restore a directory.")
        raise
    else:
        for _, destination in staged:
            try:
                shutil.rmtree(destination)
            except OSError:
                cleanup["pending"] = True
                logger.exception("Workspace removed, but physical cleanup needs administrator attention.")
