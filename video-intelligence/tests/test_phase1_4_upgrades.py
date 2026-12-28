"""Verification tests for Phase 1-4 semantic beat grouping, narrative director, and audio rendering."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import imageio_ffmpeg

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


def test_semantic_beat_grouping_splits_on_contrast_and_groups_explanations() -> None:
    from inference.script_analyzer import segment_script_sentences

    prose = (
        "Your brain constantly predicts what you are about to see. "
        "It uses previous experiences to fill in missing information. "
        "But sometimes, that prediction is completely wrong."
    )
    beats = segment_script_sentences(prose)
    assert len(beats) == 2
    assert "predicts" in beats[0]["narration"] and "fill in missing information" in beats[0]["narration"]
    assert beats[1]["narration"].startswith("But sometimes")


def test_connected_suspense_pair_stays_one_beat_and_budget_does_not_overrun() -> None:
    from decision_engine.orchestrator import VideoIntelligenceEngine
    from inference.script_analyzer import segment_script_sentences

    suspense = "Imagine you're walking alone at night. But what happens when you hear footsteps behind you?"
    beats = segment_script_sentences(suspense)
    assert len(beats) == 1

    eng = VideoIntelligenceEngine(ROOT_DIR)
    ten_lines = "\n".join([f"Scene {i+1} explains a quick detail about stars." for i in range(10)])
    parsed = eng.analyze_script(ten_lines, topic="Stars", duration_seconds=20.0)
    assert parsed.duration_seconds <= 20.5


def test_narrative_director_does_not_award_hook_or_payoff_unconditionally() -> None:
    from decision_engine.narrative_director import evaluate_narrative_and_pacing

    weak_scenes = [
        {
            "scene_id": "s1",
            "scene_role": "build",
            "narration": "This is a generic opening statement that has many filler words and no real hook or question for the viewer at all today.",
            "durationSec": 4.0,
        },
        {
            "scene_id": "s2",
            "scene_role": "build",
            "narration": "Okay.",
            "durationSec": 4.0,
        },
    ]
    res = evaluate_narrative_and_pacing(weak_scenes)
    assert "hook" in res["missing_stages"]
    assert "payoff_cta" in res["missing_stages"]
    assert res["narrative_score"] < 80.0


def test_video_renderer_audio_probe_and_sidechain_config() -> None:
    import video_renderer

    assert video_renderer.AUDIO_MIX_CONFIG["max_atempo"] == 1.14
    assert video_renderer.AUDIO_MIX_CONFIG["sidechain_ratio"] == 6.0

    ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
    with tempfile.TemporaryDirectory() as td:
        voice_wav = Path(td) / "voice.wav"
        bed_wav = Path(td) / "bed.wav"
        out_wav = Path(td) / "ducked.wav"

        subprocess.run(
            [ffmpeg_exe, "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", "-ar", "44100", "-ac", "2", str(voice_wav)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
        subprocess.run(
            [ffmpeg_exe, "-y", "-f", "lavfi", "-i", "sine=frequency=110:duration=1.5", "-ar", "44100", "-ac", "2", str(bed_wav)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )
        probed = video_renderer._probe_audio_duration(voice_wav)
        assert probed is not None and 1.4 <= probed <= 1.6

        sc_filter = (
            "[0:a]asplit=2[v_sc][v_mix];"
            f"[1:a][v_sc]sidechaincompress=threshold={video_renderer.AUDIO_MIX_CONFIG['sidechain_threshold']:.3f}"
            f":ratio={video_renderer.AUDIO_MIX_CONFIG['sidechain_ratio']:.1f}"
            f":attack={video_renderer.AUDIO_MIX_CONFIG['sidechain_attack_ms']:.0f}"
            f":release={video_renderer.AUDIO_MIX_CONFIG['sidechain_release_ms']:.0f}:makeup=1[bg_ducked];"
            "[v_mix][bg_ducked]amix=inputs=2:duration=first:dropout_transition=2[out]"
        )
        proc = subprocess.run(
            [ffmpeg_exe, "-y", "-i", str(voice_wav), "-i", str(bed_wav), "-filter_complex", sc_filter, "-map", "[out]", str(out_wav)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        assert proc.returncode == 0
        assert out_wav.exists() and out_wav.stat().st_size > 1024
        with wave.open(str(out_wav), "rb") as wf:
            assert wf.getnframes() > 0
