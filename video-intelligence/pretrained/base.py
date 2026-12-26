"""Consistent Pretrained Model Adapter Base + Single-Heavy-VLM Coordinator."""

from __future__ import annotations

import hashlib
import time
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any

from feature_extraction.hardware import HardwareProfile, detect_hardware


@dataclass
class AdapterOutput:
    adapter_name: str
    backend_mode: str  # "pretrained_weights" | "lightweight_cv_fallback"
    device: str
    inference_ms: float
    cache_hit: bool
    payload: dict[str, Any]


class PretrainedAdapter(ABC):
    name: str = "base"
    is_heavy_vlm: bool = False

    def __init__(self, hardware: HardwareProfile | None = None) -> None:
        self.hardware = hardware or detect_hardware()
        self.loaded = False
        self.weights_available = False
        self._cache: dict[str, dict[str, Any]] = {}

    def _cache_key(self, raw_key: str) -> str:
        return hashlib.sha256(f"{self.name}:{raw_key}".encode("utf-8")).hexdigest()[:24]

    @abstractmethod
    def load(self) -> bool:
        """Attempt loading real pretrained weights cleanly with CPU fallback."""

    def unload(self) -> None:
        self.loaded = False

    @abstractmethod
    def _run_inference(self, inputs: dict[str, Any]) -> dict[str, Any]:
        """Execute adapter prediction."""

    def infer(self, inputs: dict[str, Any], cache_hint: str = "") -> AdapterOutput:
        if cache_hint:
            ck = self._cache_key(cache_hint)
            if ck in self._cache:
                return AdapterOutput(
                    adapter_name=self.name,
                    backend_mode="pretrained_weights" if self.weights_available else "lightweight_cv_fallback",
                    device=self.hardware.device,
                    inference_ms=0.05,
                    cache_hit=True,
                    payload=self._cache[ck],
                )

        if not self.loaded:
            if self.is_heavy_vlm:
                AdapterCoordinator.ensure_single_heavy_vlm(self)
            try:
                self.weights_available = self.load()
            except Exception:
                self.weights_available = False
            self.loaded = True

        t0 = time.perf_counter()
        payload = self._run_inference(inputs)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)

        if cache_hint:
            self._cache[self._cache_key(cache_hint)] = payload

        return AdapterOutput(
            adapter_name=self.name,
            backend_mode="pretrained_weights" if self.weights_available else "lightweight_cv_fallback",
            device=self.hardware.device,
            inference_ms=elapsed_ms,
            cache_hit=False,
            payload=payload,
        )


class AdapterCoordinator:
    """Enforces Section 3 rule: NEVER load multiple large vision-language models simultaneously."""

    _active_heavy_vlm: PretrainedAdapter | None = None

    @classmethod
    def ensure_single_heavy_vlm(cls, candidate: PretrainedAdapter) -> None:
        if cls._active_heavy_vlm is not None and cls._active_heavy_vlm is not candidate:
            cls._active_heavy_vlm.unload()
        cls._active_heavy_vlm = candidate
