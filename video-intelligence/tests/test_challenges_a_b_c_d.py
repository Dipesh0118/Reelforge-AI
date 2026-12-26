"""Reviewer Challenge A, B, C & D-render Stress Verification Suite.

Challenge A: Resource failure & cancellation survival (slot release on crash, FFmpeg termination, restart reset, live telemetry).
Challenge B: Pixel, geometry, safe margin, transition boundary, outro contrast, and audio fade-out visual parity.
Challenge C: Full 30-script rendered MP4 benchmark across 6 categories, narrative structures & durations + Blind Creator Review Pack.
"""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


def test_challenge_a_resource_failure_and_cancellation_recovery() -> None:
    from decision_engine.resource_guard import (
        ffmpeg_slot,
        get_resource_telemetry,
        openclip_slot,
        reset_resource_guard_state,
        vlm_slot,
    )
    from video_renderer import (
        RenderCancelledError,
        _run_tracked_ffmpeg,
        cancel_render_processes,
        render_project_to_mp4,
    )

    reset_resource_guard_state()

    # 1. Crashed jobs in every slot MUST release semaphores cleanly & record failure telemetry
    for fn, name in ((openclip_slot, "openclip"), (ffmpeg_slot, "ffmpeg"), (vlm_slot, "vlm")):
        with pytest.raises(RuntimeError):
            with fn(target_id=f"crash_{name}"):
                snap = get_resource_telemetry()
                assert snap["active"][name] == 1
                assert snap["has_running_work"] is True
                assert f"crash_{name}" in snap["active_targets"][name]
                raise RuntimeError(f"Simulated {name} crash")
        after = get_resource_telemetry()
        assert after["active"][name] == 0
        assert after["failed"][name] >= 1
        assert after["has_running_work"] is False
        # Must re-acquire cleanly without deadlock
        with fn(target_id=f"recover_{name}"):
            assert get_resource_telemetry()["active"][name] == 1
        assert get_resource_telemetry()["active"][name] == 0

    # 2. Cancelled long-running subprocess & cancelled render MUST release ffmpeg_slot cleanly
    target_id = "cancel_test_ffmpeg"
    cancelled_err: list[Exception] = []

    def _run_sleep_ffmpeg() -> None:
        try:
            with ffmpeg_slot(target_id=target_id):
                _run_tracked_ffmpeg(target_id, [sys.executable, "-c", "import time; time.sleep(15)"])
        except Exception as exc:
            cancelled_err.append(exc)

    th = threading.Thread(target=_run_sleep_ffmpeg, daemon=True)
    th.start()
    time.sleep(0.25)
    assert get_resource_telemetry()["active"]["ffmpeg"] == 1
    killed = cancel_render_processes(target_id)
    assert killed >= 1
    th.join(timeout=3.0)
    assert len(cancelled_err) == 1
    assert get_resource_telemetry()["active"]["ffmpeg"] == 0

    # Simulate render cancellation inside frame loop too & verify slot clears
    with tempfile.TemporaryDirectory() as td:
        out_p = Path(td) / "aborted.mp4"
        cancel_render_processes("mid_render_abort")
        with pytest.raises(RenderCancelledError):
            render_project_to_mp4(
                ROOT_DIR,
                {
                    "id": "mid_render_abort",
                    "targetDurationSec": 12.0,
                    "scenes": [
                        {"id": "s1", "headlineText": "HOOK", "voiceoverText": "Testing clean abort.", "durationSec": 4.0},
                    ],
                },
                out_p,
                width=720,
                height=1280,
                fps=24,
            )
    assert get_resource_telemetry()["active"]["ffmpeg"] == 0

    # 3. Service restart reset clears phantom reservations & mints fresh boot_id
    boot_before = get_resource_telemetry()["boot_id"]
    reset_resource_guard_state()
    fresh = get_resource_telemetry()
    assert fresh["boot_id"] != boot_before
    assert fresh["active"] == {"openclip": 0, "ffmpeg": 0, "vlm": 0}
    assert fresh["has_running_work"] is False


def test_challenge_b_visual_pixel_boundary_outro_and_audio_fade_parity() -> None:
    from decision_engine.final_qa import inspect_final_mp4
    from decision_engine.parity_inspector import inspect_preview_export_visual_parity
    from video_renderer import render_project_to_mp4

    with tempfile.TemporaryDirectory() as td:
        out_mp4 = Path(td) / "parity_probe.mp4"
        proj = {
            "id": "parity_probe_project",
            "title": "Challenge B Visual Parity Check",
            "targetDurationSec": 14.0,
            "captionPosition": "lower_safe",
            "captionSize": "large",
            "musicMood": "upbeat_drive",
            "scenes": [
                {
                    "id": "sc1",
                    "index": 0,
                    "beatType": "hook",
                    "startSec": 0.0,
                    "endSec": 5.0,
                    "durationSec": 5.0,
                    "headlineText": "01 • HOOK HOW MEMORY REWRITES ITSELF",
                    "voiceoverText": "Your brain rewrites memories subtly whenever you recall them loudly.",
                    "animation": "whip_zoom_punch",
                    "transitionIn": "none",
                    "sceneImages": [{"url": "", "keywords": "brain memory neural", "motif": "ai_neural_tech"}],
                },
                {
                    "id": "sc2",
                    "index": 1,
                    "beatType": "cta",
                    "startSec": 5.0,
                    "endSec": 10.5,
                    "durationSec": 5.5,
                    "headlineText": "SAVE THIS BREAKDOWN",
                    "voiceoverText": "Notice how each scene transitions cleanly with zero clipping or abrupt cutoffs.",
                    "animation": "parallax_pan_right",
                    "transitionIn": "flash_fade",
                    "endScreenText": "FOLLOW FOR MORE",
                    "sceneImages": [{"url": "", "keywords": "transition timeline", "motif": "kinetic_explainer_stage"}],
                },
            ],
        }
        render_rep = render_project_to_mp4(ROOT_DIR, proj, out_mp4, width=720, height=1280, fps=24, crf=24, preset="veryfast")
        assert abs(float(render_rep["watermark_y_ratio"]) - 0.075) <= 0.01

        parity = inspect_preview_export_visual_parity(out_mp4, proj, render_rep)
        render_rep["visual_parity"] = parity
        qa = inspect_final_mp4(out_mp4, proj, render_rep)

        assert parity["visualParityPassed"] is True, f"Parity issues: {parity['issues']}"
        assert parity["watermarkPositionParity"] is True
        assert parity["geometryParity"] is True
        assert parity["pixelToleranceParity"] is True
        assert parity["progressBarActive"] is True
        assert parity["audioFadeParity"] is True
        assert parity["outroContrast"] >= 12.0
        assert len(parity["boundaryPixelDeltas"]) >= 1 and max(parity["boundaryPixelDeltas"]) >= 1.5
        assert qa["passed"] is True, f"Final QA failures: {qa['hardFailures']}"


def test_challenge_c_30_script_rendered_benchmark_and_blind_pack() -> None:
    from decision_engine.orchestrator import VideoIntelligenceEngine
    from evaluation.benchmark_suite import run_rendered_mp4_production_benchmark

    engine = VideoIntelligenceEngine(ROOT_DIR)
    out_dir = ROOT_DIR / "data" / "evaluation" / "rendered_benchmark_30"
    report = run_rendered_mp4_production_benchmark(engine, ROOT_DIR, out_dir, width=720, height=1280, fps=24, limit=30)

    assert report["total_rendered_videos"] == 30
    assert len(report["categories"]) >= 6
    assert len(report["narrative_structures"]) >= 4
    assert len(report["visual_styles"]) >= 3
    assert report["all_qa_passed"] is True
    assert report["all_visual_parity_passed"] is True
    assert report["all_duration_compliant"] is True
    assert report["blind_review_pack_clips"] == 30

    blind_json = ROOT_DIR / "evaluation" / "benchmark_results" / "blind_creator_review_pack.json"
    blind_md = ROOT_DIR / "evaluation" / "benchmark_results" / "BLIND_CREATOR_REVIEW_WORKSHEET.md"
    assert blind_json.exists() and blind_md.exists()
    pack = json.loads(blind_json.read_text("utf-8"))
    assert pack["model_scores_hidden"] is True
    assert len(pack["clips"]) == 30
    assert "qa_passed" not in json.dumps(pack["clips"][0])
