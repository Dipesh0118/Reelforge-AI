"""Thread-safe bounded embedding cache with dynamic dimension validation and corruption recovery."""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path

from semantic.config import SemanticConfig


class SemanticCache:
    def __init__(self, config: SemanticConfig | None = None) -> None:
        self.config = config or SemanticConfig.from_env()
        self._lock = threading.Lock()
        self._mem: dict[str, list[float]] = {}
        self._path: Path = self.config.cache_dir / "semantic_embeddings_cache.json"
        self._loaded = False

    def make_key(
        self,
        normalized_input: str,
        *,
        modality: str = "text",
        model_id: str | None = None,
        model_version: str | None = None,
        dimension: int | None = None,
    ) -> str:
        mid = model_id or self.config.model_id
        mver = model_version or self.config.model_version
        dim_tag = str(dimension) if dimension else "auto"
        raw = f"{modality}::{normalized_input}::{mid}::{mver}::{self.config.preprocessing_version}::{dim_tag}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        try:
            if self._path.exists():
                data = json.loads(self._path.read_text("utf-8"))
                if isinstance(data, dict):
                    for k, v in data.items():
                        if isinstance(v, list) and len(v) > 0:
                            self._mem[str(k)] = [float(x) for x in v]
        except Exception:
            # Corruption recovery: preserve broken file for inspection and reset cleanly
            try:
                corrupt_path = self._path.with_suffix(".corrupt.json")
                if self._path.exists():
                    self._path.replace(corrupt_path)
            except Exception:
                pass
            self._mem = {}

    def get(self, key: str) -> list[float] | None:
        with self._lock:
            self._ensure_loaded()
            vec = self._mem.get(key)
            return list(vec) if vec is not None else None

    def put(self, key: str, vector: list[float], *, expected_dim: int | None = None) -> None:
        if not vector or (expected_dim is not None and len(vector) != expected_dim):
            return
        with self._lock:
            self._ensure_loaded()
            self._mem[key] = [round(float(x), 6) for x in vector]
            if len(self._mem) > self.config.cache_max_entries:
                excess = len(self._mem) - self.config.cache_max_entries
                for old_k in list(self._mem.keys())[:excess]:
                    self._mem.pop(old_k, None)
            try:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                self._path.write_text(json.dumps(self._mem), encoding="utf-8")
            except Exception:
                pass
