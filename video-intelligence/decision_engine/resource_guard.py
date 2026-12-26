"""Apple Silicon Resource Guard & Semaphores (Phase 4A + Challenge A Hardened).

Caps concurrent OpenCLIP embedding inference, FFmpeg MP4 rendering, and VLM calls
so parallel requests on Apple Silicon (~16GB unified memory) never thrash RAM, while
guaranteeing slot release on exceptions, subprocess termination, and process restarts.
"""

from __future__ import annotations

import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

_OPENCLIP_MAX = 1
_FFMPEG_MAX = 1
_VLM_MAX = 2

_OPENCLIP_SEM = threading.BoundedSemaphore(_OPENCLIP_MAX)
_FFMPEG_SEM = threading.BoundedSemaphore(_FFMPEG_MAX)
_VLM_SEM = threading.BoundedSemaphore(_VLM_MAX)

_LOCK = threading.Lock()
_BOOT_ID = uuid.uuid4().hex[:10]
_STARTED_AT = datetime.now(timezone.utc).isoformat()
_ACTIVE = {"openclip": 0, "ffmpeg": 0, "vlm": 0}
_PEAK_ACTIVE = {"openclip": 0, "ffmpeg": 0, "vlm": 0}
_COMPLETED = {"openclip": 0, "ffmpeg": 0, "vlm": 0}
_FAILED = {"openclip": 0, "ffmpeg": 0, "vlm": 0}
_LAST_ERROR: dict[str, str | None] = {"openclip": None, "ffmpeg": None, "vlm": None}
_ACTIVE_TARGETS: dict[str, list[str]] = {"openclip": [], "ffmpeg": [], "vlm": []}


@contextmanager
def _managed_slot(name: str, sem: threading.BoundedSemaphore, target_id: str | None = None) -> Iterator[None]:
    label = target_id or name
    sem.acquire()
    with _LOCK:
        _ACTIVE[name] += 1
        if _ACTIVE[name] > _PEAK_ACTIVE[name]:
            _PEAK_ACTIVE[name] = _ACTIVE[name]
        _ACTIVE_TARGETS[name].append(label)
    try:
        yield
    except Exception as exc:
        with _LOCK:
            _FAILED[name] += 1
            _LAST_ERROR[name] = str(exc)
        raise
    else:
        with _LOCK:
            _COMPLETED[name] += 1
    finally:
        with _LOCK:
            _ACTIVE[name] = max(0, _ACTIVE[name] - 1)
            if label in _ACTIVE_TARGETS[name]:
                _ACTIVE_TARGETS[name].remove(label)
        sem.release()


@contextmanager
def openclip_slot(target_id: str | None = None) -> Iterator[None]:
    with _managed_slot("openclip", _OPENCLIP_SEM, target_id):
        yield


@contextmanager
def ffmpeg_slot(target_id: str | None = None) -> Iterator[None]:
    with _managed_slot("ffmpeg", _FFMPEG_SEM, target_id):
        yield


@contextmanager
def vlm_slot(target_id: str | None = None) -> Iterator[None]:
    with _managed_slot("vlm", _VLM_SEM, target_id):
        yield


def reset_resource_guard_state() -> None:
    """Re-initializes fresh in-process resource semaphores & telemetry (simulating clean service startup)."""
    global _OPENCLIP_SEM, _FFMPEG_SEM, _VLM_SEM, _BOOT_ID, _STARTED_AT
    with _LOCK:
        _OPENCLIP_SEM = threading.BoundedSemaphore(_OPENCLIP_MAX)
        _FFMPEG_SEM = threading.BoundedSemaphore(_FFMPEG_MAX)
        _VLM_SEM = threading.BoundedSemaphore(_VLM_MAX)
        _BOOT_ID = uuid.uuid4().hex[:10]
        _STARTED_AT = datetime.now(timezone.utc).isoformat()
        for k in ("openclip", "ffmpeg", "vlm"):
            _ACTIVE[k] = 0
            _PEAK_ACTIVE[k] = 0
            _COMPLETED[k] = 0
            _FAILED[k] = 0
            _LAST_ERROR[k] = None
            _ACTIVE_TARGETS[k].clear()


def get_resource_telemetry() -> dict[str, Any]:
    mem_avail_mb: float | None = None
    try:
        import os

        pages = os.sysconf("SC_AVPHYS_PAGES")
        pg_size = os.sysconf("SC_PAGE_SIZE")
        if pages > 0 and pg_size > 0:
            mem_avail_mb = round((pages * pg_size) / (1024 * 1024), 1)
    except Exception:
        pass
    with _LOCK:
        active_copy = dict(_ACTIVE)
        targets_copy = {k: list(v) for k, v in _ACTIVE_TARGETS.items()}
        completed_copy = dict(_COMPLETED)
        failed_copy = dict(_FAILED)
        peak_copy = dict(_PEAK_ACTIVE)
        err_copy = dict(_LAST_ERROR)
    return {
        "boot_id": _BOOT_ID,
        "started_at": _STARTED_AT,
        "available_memory_mb": mem_avail_mb,
        "has_running_work": sum(active_copy.values()) > 0,
        "limits": {"openclip": _OPENCLIP_MAX, "ffmpeg": _FFMPEG_MAX, "vlm": _VLM_MAX},
        "active": active_copy,
        "peak_active": peak_copy,
        "completed": completed_copy,
        "failed": failed_copy,
        "active_targets": targets_copy,
        "last_error": err_copy,
    }
