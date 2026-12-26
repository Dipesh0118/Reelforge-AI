"""Hardware detection & memory-safe execution policy (CUDA -> Apple Silicon MPS -> CPU)."""

from __future__ import annotations

import os
import platform
from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True)
class HardwareProfile:
    device: str  # "cuda" | "mps" | "cpu"
    backend: str
    cpu_count: int
    ram_gb: float
    torch_version: str | None
    mps_available: bool
    cuda_available: bool
    cuda_device_name: str | None
    recommended_batch_size: int
    heavy_vlm_allowed: bool
    simultaneous_vlm_limit: int

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _get_ram_gb() -> float:
    try:
        import subprocess
        if platform.system() == "Darwin":
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True).strip()
            return round(int(out) / (1024**3), 2)
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            return round((pages * page_size) / (1024**3), 2)
    except Exception:
        pass
    return 8.0


def detect_hardware(prefer_gpu: bool = True, allow_mps: bool = True) -> HardwareProfile:
    cpu_count = os.cpu_count() or 4
    ram_gb = _get_ram_gb()

    torch_version: str | None = None
    cuda_available = False
    cuda_name: str | None = None
    mps_available = False

    try:
        import torch

        torch_version = str(torch.__version__)
        cuda_available = bool(torch.cuda.is_available())
        if cuda_available:
            cuda_name = str(torch.cuda.get_device_name(0))
        mps_backend = getattr(torch.backends, "mps", None)
        mps_available = bool(mps_backend and mps_backend.is_available())
    except Exception:
        pass

    if prefer_gpu and cuda_available:
        device = "cuda"
        backend = cuda_name or "CUDA GPU"
        batch_size = 64
        heavy_vlm = ram_gb >= 16.0
    elif prefer_gpu and allow_mps and mps_available:
        device = "mps"
        backend = "Apple Silicon MPS"
        batch_size = 32
        heavy_vlm = ram_gb >= 16.0
    else:
        device = "cpu"
        backend = f"{platform.machine()} CPU"
        batch_size = 16
        heavy_vlm = False

    return HardwareProfile(
        device=device,
        backend=backend,
        cpu_count=cpu_count,
        ram_gb=ram_gb,
        torch_version=torch_version,
        mps_available=mps_available,
        cuda_available=cuda_available,
        cuda_device_name=cuda_name,
        recommended_batch_size=batch_size,
        heavy_vlm_allowed=heavy_vlm,
        simultaneous_vlm_limit=1,  # Never load >1 heavy VLM simultaneously
    )
