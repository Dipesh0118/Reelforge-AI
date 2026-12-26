"""Phase 4 Verification Tests: Apple Silicon Resource Guard & Rendered 6-Video Benchmark."""

from __future__ import annotations

from pathlib import Path

from decision_engine.orchestrator import VideoIntelligenceEngine
from decision_engine.resource_guard import ffmpeg_slot, get_resource_telemetry, openclip_slot, vlm_slot
from evaluation.benchmark_suite import run_rendered_mp4_production_benchmark


def test_apple_silicon_resource_guard_semaphores() -> None:
    tel0 = get_resource_telemetry()
    assert tel0["limits"] == {"openclip": 1, "ffmpeg": 1, "vlm": 2}
    with openclip_slot(), ffmpeg_slot(), vlm_slot():
        tel_active = get_resource_telemetry()
        assert tel_active["active"] == {"openclip": 1, "ffmpeg": 1, "vlm": 1}
    tel_after = get_resource_telemetry()
    assert tel_after["active"] == {"openclip": 0, "ffmpeg": 0, "vlm": 0}


def test_rendered_6_video_multidomain_production_benchmark(tmp_path: Path) -> None:
    base_dir = Path(__file__).resolve().parents[1]
    eng = VideoIntelligenceEngine(base_dir)
    rep = run_rendered_mp4_production_benchmark(eng, base_dir, tmp_path / "bench_mp4s", limit=6)
    assert rep["total_rendered_videos"] == 6
    assert rep["all_qa_passed"] is True, f"Benchmark video failed Final QA: {rep}"
    assert rep["all_duration_compliant"] is True, f"Benchmark video exceeded 45s budget: {rep}"
    for vid in rep["videos"]:
        assert Path(vid["mp4_path"]).exists()
        assert vid["file_size_bytes"] > 64_000
        assert vid["sub_beats_rendered"] >= 8
