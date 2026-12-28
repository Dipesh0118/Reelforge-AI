"""Centralized configuration for semantic embedding models and caching."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class SemanticConfig:
    model_id: str = "openclip_vit_b32"
    model_version: str = "laion2b_s34b_b79k"
    preprocessing_version: str = "norm_v1"
    embedding_dim: int = 512
    cache_max_entries: int = 2000
    cache_dir: Path = Path(__file__).resolve().parents[1] / "data" / "cache"

    @classmethod
    def from_env(cls) -> "SemanticConfig":
        return cls(
            model_id=os.environ.get("REELFORGE_EMBEDDING_MODEL_ID", "openclip_vit_b32").strip() or "openclip_vit_b32",
            model_version=os.environ.get("REELFORGE_EMBEDDING_MODEL_VER", "laion2b_s34b_b79k").strip() or "laion2b_s34b_b79k",
            preprocessing_version="norm_v1",
            embedding_dim=512,
        )
