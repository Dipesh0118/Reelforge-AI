"""Cache-backed image encoder using the centralized pretrained embedding provider."""

from __future__ import annotations

import hashlib
import os

from semantic.embedding_provider import get_embedding_provider
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.semantic_cache import SemanticCache

_CACHE = SemanticCache()


def _image_content_key(image_path: str) -> str:
    try:
        st = os.stat(image_path)
        sig = f"{os.path.abspath(image_path)}:{st.st_size}:{int(st.st_mtime)}"
    except Exception:
        sig = str(image_path)
    return _CACHE.make_key(hashlib.sha256(sig.encode("utf-8")).hexdigest(), modality="image")


def encode_images(image_paths: list[str]) -> list[SemanticResult]:
    provider = get_embedding_provider()
    results: list[SemanticResult | None] = [None] * len(image_paths)
    missing_indices: list[int] = []
    missing_paths: list[str] = []
    keys: list[str] = []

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
        else:
            missing_indices.append(i)
            missing_paths.append(p)

    if missing_paths:
        encoded = provider.encode_images(missing_paths)
        for j, orig_i in enumerate(missing_indices):
            res = encoded[j]
            if res.status == EmbeddingStatus.MODEL_APPROVED and res.vector is not None:
                _CACHE.put(keys[orig_i], res.vector)
            results[orig_i] = res

    return [r for r in results if r is not None]


def encode_image(image_path: str) -> SemanticResult:
    return encode_images([image_path])[0]
