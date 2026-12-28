"""Cache-backed text encoder using the centralized pretrained embedding provider."""

from __future__ import annotations

from semantic.embedding_provider import get_embedding_provider
from semantic.fallback import normalize_generic_text
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.semantic_cache import SemanticCache

_CACHE = SemanticCache()


def encode_texts(texts: list[str]) -> list[SemanticResult]:
    provider = get_embedding_provider()
    results: list[SemanticResult | None] = [None] * len(texts)
    missing_indices: list[int] = []
    missing_texts: list[str] = []
    keys: list[str] = []

    for i, raw in enumerate(texts):
        norm = normalize_generic_text(raw)
        key = _CACHE.make_key(norm, modality="text")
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
        else:
            missing_indices.append(i)
            missing_texts.append(norm)

    if missing_texts:
        encoded = provider.encode_texts(missing_texts)
        for j, orig_i in enumerate(missing_indices):
            res = encoded[j]
            if res.status == EmbeddingStatus.MODEL_APPROVED and res.vector is not None:
                _CACHE.put(keys[orig_i], res.vector)
            results[orig_i] = res

    return [r for r in results if r is not None]


def encode_text(text: str) -> SemanticResult:
    return encode_texts([text])[0]
