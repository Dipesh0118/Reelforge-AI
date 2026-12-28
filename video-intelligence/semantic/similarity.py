"""Cosine similarity and ranking helpers over normalized embeddings."""

from __future__ import annotations

import math
from typing import Any


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-9 or nb <= 1e-9:
        return 0.0
    return float(max(-1.0, min(1.0, dot / (na * nb))))


def rank_by_similarity(
    query_vec: list[float],
    candidate_vecs: list[tuple[Any, list[float] | None]],
) -> list[tuple[Any, float]]:
    scored: list[tuple[Any, float]] = []
    for item, vec in candidate_vecs:
        sim = cosine_similarity(query_vec, vec) if vec is not None else 0.0
        scored.append((item, sim))
    scored.sort(key=lambda x: x[1], reverse=True)
    return scored
