"""Contracts and statuses for the centralized semantic intelligence layer."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol


class EmbeddingStatus:
    MODEL_APPROVED = "model_approved"
    CACHE_HIT = "cache_hit"
    LEXICAL_FALLBACK = "lexical_fallback"
    NOT_EVALUATED = "not_evaluated"
    FAILED = "failed"


@dataclass
class SemanticResult:
    vector: list[float] | None
    status: str
    model_id: str
    model_version: str
    dimension: int
    reason: str = ""
    metadata: dict[str, str] = field(default_factory=dict)


class EmbeddingProvider(Protocol):
    model_id: str
    model_version: str
    dimension: int

    def encode_texts(self, texts: list[str]) -> list[SemanticResult]: ...

    def encode_images(self, image_paths: list[str]) -> list[SemanticResult]: ...
