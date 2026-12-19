"""Bounded read-only storage metrics. Never return private paths or filenames."""
import os
import shutil
import stat
from pathlib import Path
from time import monotonic

from app.config import DATA_ROOT, UPLOAD_FOLDER, IMAGE_FOLDER, FAISS_INDEX_PATH


def directory_stats(root: Path, *, deadline=None, max_entries=50_000) -> dict:
    root = Path(root)
    result = {"bytes": 0, "files": 0, "complete": True, "status": "available"}
    if deadline is None:
        deadline = monotonic() + 2.0
    try:
        if not root.exists():
            return {**result, "status": "missing"}
        if not root.is_dir() or root.is_symlink() or (
            getattr(root.lstat(), "st_file_attributes", 0)
            & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
        ):
            return {**result, "status": "unavailable", "complete": False}
        stack = [root]
        seen = 0
        while stack:
            if monotonic() >= deadline:
                result["complete"] = False
                break
            current = stack.pop()
            try:
                with os.scandir(current) as entries:
                    for entry in entries:
                        seen += 1
                        if seen > max_entries or monotonic() >= deadline:
                            result["complete"] = False
                            return result
                        try:
                            info = entry.stat(follow_symlinks=False)
                            if stat.S_ISLNK(info.st_mode) or (
                                getattr(info, "st_file_attributes", 0)
                                & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
                            ):
                                continue
                            if stat.S_ISDIR(info.st_mode):
                                stack.append(Path(entry.path))
                            elif stat.S_ISREG(info.st_mode):
                                result["files"] += 1
                                result["bytes"] += info.st_size
                        except OSError:
                            result["complete"] = False
            except OSError:
                result["complete"] = False
        if not result["complete"]:
            result["status"] = "partial"
    except OSError:
        result["complete"] = False
        result["status"] = "unavailable"
    return result


def storage_snapshot() -> dict:
    deadline = monotonic() + 4.0
    groups = {
        "uploads": directory_stats(UPLOAD_FOLDER, deadline=deadline),
        "images": directory_stats(IMAGE_FOLDER, deadline=deadline),
        "indexes": directory_stats(FAISS_INDEX_PATH, deadline=deadline),
    }
    try:
        usage = shutil.disk_usage(DATA_ROOT)
        disk = {"total_bytes": usage.total, "used_bytes": usage.used, "free_bytes": usage.free}
    except OSError:
        disk = None
    return {"directories": groups, "disk": disk}
