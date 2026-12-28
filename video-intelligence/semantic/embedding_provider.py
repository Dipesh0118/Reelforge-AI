"""Centralized lazy singleton embedding provider (OpenCLIP ViT-B-32 shared text+image space)."""

from __future__ import annotations

import os
import threading
from typing import Any

from semantic.config import SemanticConfig
from semantic.interfaces import EmbeddingStatus, SemanticResult

_PROVIDER_LOCK = threading.Lock()
_SHARED_CLIP: dict[str, Any] = {}


def has_cached_openclip_weights() -> bool:
    hf_hub = os.path.expanduser("~/.cache/huggingface/hub")
    if os.path.isdir(hf_hub):
        return any("open_clip" in name.lower() or "clip-vit-b-32" in name.lower() for name in os.listdir(hf_hub))
    return False


class OpenCLIPEmbeddingProvider:
    def __init__(self, config: SemanticConfig | None = None) -> None:
        self.config = config or SemanticConfig.from_env()
        self.model_id = self.config.model_id
        self.model_version = self.config.model_version
        self.dimension = self.config.embedding_dim

    def _ensure_loaded(self) -> bool:
        mode = os.environ.get("VIDEO_INTEL_LOAD_OPENCLIP", "auto").strip().lower()
        if mode == "0":
            return False
        if mode == "auto" and not has_cached_openclip_weights():
            return False
        if "model" in _SHARED_CLIP:
            return True
        with _PROVIDER_LOCK:
            if "model" in _SHARED_CLIP:
                return True
            try:
                if has_cached_openclip_weights():
                    os.environ.setdefault("HF_HUB_OFFLINE", "1")
                import open_clip  # type: ignore
                import torch

                try:
                    model, _, preprocess = open_clip.create_model_and_transforms("ViT-B-32", pretrained="laion2b_s34b_b79k")
                except Exception:
                    os.environ.pop("HF_HUB_OFFLINE", None)
                    model, _, preprocess = open_clip.create_model_and_transforms("ViT-B-32", pretrained="laion2b_s34b_b79k")
                dev = "mps" if torch.backends.mps.is_available() else "cpu"
                model = model.to(dev).eval()
                tok = open_clip.get_tokenizer("ViT-B-32")
                _SHARED_CLIP["model"] = model
                _SHARED_CLIP["preprocess"] = preprocess
                _SHARED_CLIP["tokenizer"] = tok
                _SHARED_CLIP["device"] = dev
                return True
            except Exception:
                return False

    def encode_texts(self, texts: list[str]) -> list[SemanticResult]:
        if not texts:
            return []
        if not self._ensure_loaded():
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.NOT_EVALUATED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason="OpenCLIP model not loaded/available",
                )
                for _ in texts
            ]
        try:
            import torch
            from decision_engine.resource_guard import openclip_slot

            model = _SHARED_CLIP["model"]
            tok_fn = _SHARED_CLIP["tokenizer"]
            dev = _SHARED_CLIP["device"]
            with openclip_slot():
                toks = tok_fn([t[:400] for t in texts]).to(dev)
                with torch.no_grad():
                    feats = model.encode_text(toks)
                    feats = feats / feats.norm(dim=-1, keepdim=True)
                vecs = feats.cpu().tolist()
            return [
                SemanticResult(
                    vector=[round(float(x), 6) for x in v],
                    status=EmbeddingStatus.MODEL_APPROVED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=len(v),
                )
                for v in vecs
            ]
        except Exception as exc:
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.FAILED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason=str(exc),
                )
                for _ in texts
            ]

    def encode_images(self, image_paths: list[str]) -> list[SemanticResult]:
        if not image_paths:
            return []
        if not self._ensure_loaded():
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.NOT_EVALUATED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason="OpenCLIP model not loaded/available",
                )
                for _ in image_paths
            ]
        try:
            import torch
            from PIL import Image
            from decision_engine.resource_guard import openclip_slot

            model = _SHARED_CLIP["model"]
            preprocess = _SHARED_CLIP["preprocess"]
            dev = _SHARED_CLIP["device"]

            valid_idx: list[int] = []
            tensors = []
            for idx, p in enumerate(image_paths):
                if p and os.path.exists(str(p)):
                    tensors.append(preprocess(Image.open(p).convert("RGB")))
                    valid_idx.append(idx)

            out: list[SemanticResult] = [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.NOT_EVALUATED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason="Image file missing",
                )
                for _ in image_paths
            ]
            if not tensors:
                return out

            with openclip_slot():
                batch = torch.stack(tensors).to(dev)
                with torch.no_grad():
                    feats = model.encode_image(batch)
                    feats = feats / feats.norm(dim=-1, keepdim=True)
                vecs = feats.cpu().tolist()
            for j, orig_i in enumerate(valid_idx):
                v = vecs[j]
                out[orig_i] = SemanticResult(
                    vector=[round(float(x), 6) for x in v],
                    status=EmbeddingStatus.MODEL_APPROVED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=len(v),
                )
            return out
        except Exception as exc:
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.FAILED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason=str(exc),
                )
                for _ in image_paths
            ]


_SINGLETON_PROVIDER: OpenCLIPEmbeddingProvider | None = None
_TEXT_PROVIDER_LOCK = threading.Lock()


class OpenAITextEmbeddingProvider:
    """Dedicated pretrained sentence-embedding provider (OpenAI text-embedding-3-small) with dynamic dimension."""

    def __init__(self, model_id: str = "text-embedding-3-small") -> None:
        self.model_id = model_id
        self.model_version = "v1"
        self.dimension = 0  # Dynamically set from the model's actual response

    def encode_texts(self, texts: list[str]) -> list[SemanticResult]:
        import math
        import httpx

        api_key = os.environ.get("OPENAI_API_KEY", "").strip()
        base_url = os.environ.get("OPENAI_API_BASE_URL", "https://api.openai.com/v1").strip().rstrip("/")
        if not api_key or not texts:
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.NOT_EVALUATED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason="OPENAI_API_KEY not configured",
                )
                for _ in texts
            ]
        try:
            resp = httpx.post(
                f"{base_url}/embeddings",
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                json={"model": self.model_id, "input": [t[:2000] for t in texts]},
                timeout=8.0,
            )
            if resp.status_code != 200:
                return [
                    SemanticResult(
                        vector=None,
                        status=EmbeddingStatus.FAILED,
                        model_id=self.model_id,
                        model_version=self.model_version,
                        dimension=0,
                        reason=f"HTTP {resp.status_code}",
                    )
                    for _ in texts
                ]
            rows = sorted(resp.json().get("data", []), key=lambda r: int(r.get("index", 0)))
            out: list[SemanticResult] = []
            for row in rows:
                vec = [float(x) for x in row.get("embedding", [])]
                norm = math.sqrt(sum(x * x for x in vec))
                if norm > 1e-9:
                    vec = [round(x / norm, 6) for x in vec]
                dim = len(vec)
                if dim > 0:
                    self.dimension = dim
                out.append(
                    SemanticResult(
                        vector=vec if dim > 0 else None,
                        status=EmbeddingStatus.MODEL_APPROVED if dim > 0 else EmbeddingStatus.FAILED,
                        model_id=self.model_id,
                        model_version=self.model_version,
                        dimension=dim,
                    )
                )
            return out
        except Exception as exc:
            return [
                SemanticResult(
                    vector=None,
                    status=EmbeddingStatus.FAILED,
                    model_id=self.model_id,
                    model_version=self.model_version,
                    dimension=0,
                    reason=str(exc),
                )
                for _ in texts
            ]


_TEXT_SINGLETON: OpenAITextEmbeddingProvider | None = None


def get_embedding_provider() -> OpenCLIPEmbeddingProvider:
    global _SINGLETON_PROVIDER
    if _SINGLETON_PROVIDER is None:
        _SINGLETON_PROVIDER = OpenCLIPEmbeddingProvider()
    return _SINGLETON_PROVIDER


def get_text_embedding_provider() -> OpenAITextEmbeddingProvider | OpenCLIPEmbeddingProvider:
    """Uses dedicated sentence-embedding model when explicitly enabled & configured, else OpenCLIP."""
    global _TEXT_SINGLETON
    backend = os.environ.get("REELFORGE_TEXT_EMBEDDING_BACKEND", "openclip").strip().lower()
    if backend == "openai" and os.environ.get("OPENAI_API_KEY", "").strip():
        with _TEXT_PROVIDER_LOCK:
            if _TEXT_SINGLETON is None:
                _TEXT_SINGLETON = OpenAITextEmbeddingProvider()
            return _TEXT_SINGLETON
    return get_embedding_provider()
