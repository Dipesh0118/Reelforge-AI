"""Cache-backed text encoder with dynamic dimension caching and concurrent-request deduplication."""

from __future__ import annotations

import threading

from semantic.embedding_provider import get_embedding_provider, get_text_embedding_provider
from semantic.fallback import normalize_generic_text
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.semantic_cache import SemanticCache

_CACHE = SemanticCache()
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT: dict[str, threading.Event] = {}


def encode_texts(texts: list[str]) -> list[SemanticResult]:
    provider = get_text_embedding_provider()
    results: list[SemanticResult | None] = [None] * len(texts)
    missing_indices: list[int] = []
    missing_texts: list[str] = []
    keys: list[str] = []
    waited_keys: list[tuple[int, str]] = []

    for i, raw in enumerate(texts):
        norm = normalize_generic_text(raw)
        key = _CACHE.make_key(
            norm,
            modality="text",
            model_id=provider.model_id,
            model_version=provider.model_version,
            dimension=provider.dimension or None,
        )
        keys.append(key)
        if not norm:
            results[i] = SemanticResult(
                vector=None,
                status=EmbeddingStatus.NOT_EVALUATED,
                model_id=provider.model_id,
                model_version=provider.model_version,
                dimension=0,
                reason="Empty text",
            )
            continue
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
                missing_texts.append(norm)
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

    if missing_texts:
        try:
            encoded = provider.encode_texts(missing_texts)
            # If dedicated text provider failed, transparently fall back to OpenCLIP text encoder
            if encoded and encoded[0].status == EmbeddingStatus.FAILED and provider is not get_embedding_provider():
                fallback_p = get_embedding_provider()
                encoded = fallback_p.encode_texts(missing_texts)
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
            reason="In-flight text encoding failed",
        )
        for r in results
    ]


def encode_text(text: str) -> SemanticResult:
    return encode_texts([text])[0]
