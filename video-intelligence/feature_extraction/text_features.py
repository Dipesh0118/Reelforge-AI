"""Thin compatibility facade delegating to the centralized `semantic` intelligence layer."""

from __future__ import annotations

import re
from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS

from semantic.fallback import lexical_pair_similarity
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.similarity import cosine_similarity
from semantic.text_encoder import encode_text, encode_texts

_WORD_RX = re.compile(r"[a-z0-9]+")
_NEGATIONS = frozenset({"not", "no", "never", "neither", "nor", "cannot", "without"})
_GENERIC_STOP_WORDS = ENGLISH_STOP_WORDS - _NEGATIONS


def tokenize_semantic(text: str) -> list[str]:
    """Generic English tokenization preserving negations (no domain vocabularies)."""
    words = _WORD_RX.findall((text or "").lower())
    return [w for w in words if (len(w) > 2 or w == "no") and w not in _GENERIC_STOP_WORDS]


def encode_text_semantic(text: str) -> SemanticResult:
    return encode_text(text)


def encode_texts_semantic(texts: list[str]) -> list[SemanticResult]:
    return encode_texts(texts)


def compute_semantic_similarity(text_a: str, text_b: str) -> tuple[float, str]:
    """Returns (similarity_0_to_1, EmbeddingStatus) using pretrained embeddings with honest lexical fallback."""
    res_pair = encode_texts([text_a, text_b])
    if len(res_pair) == 2 and res_pair[0].vector is not None and res_pair[1].vector is not None:
        sim = cosine_similarity(res_pair[0].vector, res_pair[1].vector)
        status = (
            EmbeddingStatus.CACHE_HIT
            if res_pair[0].status == EmbeddingStatus.CACHE_HIT and res_pair[1].status == EmbeddingStatus.CACHE_HIT
            else EmbeddingStatus.MODEL_APPROVED
        )
        return max(0.0, min(1.0, sim)), status
    return lexical_pair_similarity(text_a, text_b)


__all__ = [
    "EmbeddingStatus",
    "SemanticResult",
    "compute_semantic_similarity",
    "cosine_similarity",
    "encode_text_semantic",
    "encode_texts_semantic",
    "tokenize_semantic",
]
