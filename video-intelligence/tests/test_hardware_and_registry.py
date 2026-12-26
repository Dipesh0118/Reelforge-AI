"""Hardware detection, single-VLM limit coordinator, and dataset license registry tests."""

from __future__ import annotations

from pathlib import Path

from datasets.registry import build_and_save_manifests, get_dataset_registry
from feature_extraction.hardware import detect_hardware
from pretrained.adapters import GroundingDINOAdapter, QwenVLAdapter


def test_hardware_detection_and_vlm_coordinator() -> None:
    hw = detect_hardware()
    assert hw.device in {"cuda", "mps", "cpu"}
    assert hw.simultaneous_vlm_limit == 1

    qwen = QwenVLAdapter(hw)
    dino = GroundingDINOAdapter(hw)

    qwen.infer({"narration": "A human brain glowing", "image_description": "glowing human brain"})
    assert qwen.loaded is True

    # Loading a second heavy VLM must unload the first so RAM/VRAM isn't exhausted
    dino.infer({"requested_subjects": ["brain"], "image_description": "glowing human brain"})
    assert dino.loaded is True
    assert qwen.loaded is False


def test_dataset_registry_and_license_governance(tmp_path: Path) -> None:
    ds_manifest, lic_manifest = build_and_save_manifests(tmp_path)
    assert ds_manifest["auto_download_global_enabled"] is False
    assert ds_manifest["total_datasets"] >= 25
    assert "laion_aesthetics" in lic_manifest["restricted_or_research_only_ids"]
    assert "vdpd_internal" in lic_manifest["commercial_safe_dataset_ids"]

    safe_only = get_dataset_registry(tmp_path, commercial_only=True)
    assert all(d["commercial_use_allowed"] for d in safe_only["datasets"])
