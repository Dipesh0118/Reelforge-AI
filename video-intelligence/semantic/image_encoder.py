"""Cache-backed image encoder hashing actual image bytes with concurrent-request deduplication."""

from __future__ import annotations

import hashlib
import os
import threading

from semantic.embedding_provider import get_embedding_provider
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.semantic_cache import SemanticCache

_CACHE = SemanticCache()
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT: dict[str, threading.Event] = {}


def _image_content_key(image_path: str) -> str:
    h = hashlib.sha256()
    try:
        with open(image_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        digest = h.hexdigest()
    except Exception:
        digest = hashlib.sha256(str(image_path).encode("utf-8")).hexdigest()
    provider = get_embedding_provider()
    return _CACHE.make_key(
        digest,
        modality="image",
        model_id=provider.model_id,
        model_version=provider.model_version,
        dimension=provider.dimension,
    )


def encode_images(image_paths: list[str]) -> list[SemanticResult]:
    provider = get_embedding_provider()
    results: list[SemanticResult | None] = [None] * len(image_paths)
    missing_indices: list[int] = []
    missing_paths: list[str] = []
    keys: list[str] = []
    waited_keys: list[tuple[int, str]] = []

    for i, p in enumerate(image_paths):
        if not p or not os.path.exists(str(p)):
            keys.append("")
            results[i] = SemanticResult(
                vector=None,
                status=EmbeddingStatus.NOT_EVALUATED,
                model_id=provider.model_id,
                model_version=provider.model_version,
                dimension=0,
                reason="Image path missing",
            )
            continue
        key = _image_content_key(p)
        keys.append(key)
        cached = _CACHE.get(key)
        if cached is not None:
            results[i] = SemanticResult(
                vector=cached,
                status=EmbeddingStatus.CACHE_HIT,
                model_id=provider.model_id,
                model_version=provider.model_version,
                dimension=len(cached),
            )
            continue

        with _INFLIGHT_LOCK:
            ev = _INFLIGHT.get(key)
            if ev is None:
                _INFLIGHT[key] = threading.Event()
                missing_indices.append(i)
                missing_paths.append(p)
            else:
                waited_keys.append((i, key))

    for idx_w, key_w in waited_keys:
        with _INFLIGHT_LOCK:
            ev = _INFLIGHT.get(key_w)
        if ev is not None:
            ev.wait(timeout=15.0)
        cached = _CACHE.get(key_w)
        if cached is not None:
            results[idx_w] = SemanticResult(
                vector=cached,
                status=EmbeddingStatus.CACHE_HIT,
                model_id=provider.model_id,
                model_version=provider.model_version,
                dimension=len(cached),
            )

    if missing_paths:
        try:
            encoded = provider.encode_images(missing_paths)
            for j, orig_i in enumerate(missing_indices):
                res = encoded[j]
                if res.status == EmbeddingStatus.MODEL_APPROVED and res.vector is not None:
                    _CACHE.put(keys[orig_i], res.vector, expected_dim=res.dimension)
                results[orig_i] = res
        finally:
            with _INFLIGHT_LOCK:
                for orig_i in missing_indices:
                    ev = _INFLIGHT.pop(keys[orig_i], None)
                    if ev is not None:
                        ev.set()

    return [
        r
        if r is not None
        else SemanticResult(
            vector=None,
            status=EmbeddingStatus.FAILED,
            model_id=provider.model_id,
            model_version=provider.model_version,
            dimension=0,
            reason="In-flight image encoding failed",
        )
        for r in results
    ]


def encode_image(image_path: str) -> SemanticResult:
    return encode_images([image_path])[0]
