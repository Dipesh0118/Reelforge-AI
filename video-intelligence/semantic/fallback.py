"""Generic domain-agnostic lexical fallback (TF-IDF + character n-grams, zero synonym dictionaries)."""

from __future__ import annotations

import math
import re
from sklearn.feature_extraction.text import TfidfVectorizer

from semantic.interfaces import EmbeddingStatus, SemanticResult

_WORD_RX = re.compile(r"[a-z0-9]+")


def normalize_generic_text(text: str) -> str:
    return " ".join(text.lower().split()).strip()


def generic_tokens(text: str) -> list[str]:
    return [w for w in _WORD_RX.findall(text.lower()) if len(w) > 2]


def lexical_pair_similarity(text_a: str, text_b: str) -> tuple[float, str]:
    """Generic TF-IDF cosine similarity (word + char_wb n-grams) when embedding model is unavailable."""
    a = normalize_generic_text(text_a)
    b = normalize_generic_text(text_b)
    if not a or not b:
        return 0.0, EmbeddingStatus.NOT_EVALUATED
    try:
        vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True)
        mat = vec.fit_transform([a, b]).toarray()
        va, vb = mat[0], mat[1]
        na = float(math.sqrt(sum(x * x for x in va)))
        nb = float(math.sqrt(sum(x * x for x in vb)))
        if na <= 1e-9 or nb <= 1e-9:
            return 0.0, EmbeddingStatus.LEXICAL_FALLBACK
        sim = float(sum(x * y for x, y in zip(va, vb)) / (na * nb))
        return max(0.0, min(1.0, sim)), EmbeddingStatus.LEXICAL_FALLBACK
    except Exception:
        return 0.0, EmbeddingStatus.FAILED


def build_lexical_fallback_result(text: str) -> SemanticResult:
    return SemanticResult(
        vector=None,
        status=EmbeddingStatus.LEXICAL_FALLBACK,
        model_id="tfidf_char_ngram",
        model_version="v1",
        dimension=0,
        reason="Pretrained embedding model unavailable; using generic lexical fallback.",
    )
