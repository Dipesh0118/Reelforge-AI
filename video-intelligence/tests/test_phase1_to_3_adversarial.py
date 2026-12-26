from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

from decision_engine.asset_inspector import (
    _is_public_url_safe,
    _resolve_validated_public_target,
    extract_video_keyframe_stats,
)
from decision_engine.claim_verifier import classify_source_quality_tier, verify_scene_claims
from decision_engine.final_qa import inspect_final_mp4
from decision_engine.narrative_director import evaluate_narrative_and_pacing, validate_sub_beat_sequence
from decision_engine.orchestrator import VideoIntelligenceEngine
from decision_engine.quality_gates import evaluate_five_quality_gates
from decision_engine.visual_verifier import verify_visual_action_with_vlm
from evaluation.benchmark_suite import run_30_script_quality_benchmark


def test_ssrf_blocks_ipv4_mapped_ipv6_loopback_and_metadata() -> None:
    assert _is_public_url_safe("http://127.0.0.1:8001/health") is False
    assert _is_public_url_safe("http://[::1]:8001/health") is False
    assert _is_public_url_safe("http://[::ffff:127.0.0.1]/secret") is False
    assert _is_public_url_safe("http://[::ffff:169.254.169.254]/latest/meta-data/") is False
    assert _is_public_url_safe("http://[::ffff:10.0.0.1]/internal") is False
    assert _is_public_url_safe("file:///etc/passwd") is False
    assert _is_public_url_safe("http://user:pass@8.8.8.8/test.jpg") is False

    fake_addr = [(2, 1, 6, "", ("93.184.216.34", 443))]
    with patch("decision_engine.asset_inspector.socket.getaddrinfo", return_value=fake_addr):
        ok, connect_ip, orig_host, port, path_qs = _resolve_validated_public_target("https://example.com/a.jpg?w=100")
        assert ok is True
        assert connect_ip == "93.184.216.34"
        assert orig_host == "example.com"
        assert port == 443
        assert path_qs == "/a.jpg?w=100"


def test_non_compensable_quality_gate_contract_g1_to_g5_and_uncertain() -> None:
    # Even 99.0 aesthetic appeal cannot pass G2 when action_verified=False
    out = evaluate_five_quality_gates(
        relevance_score=65.0,
        aesthetic_score=99.0,
        clarity_score=95.0,
        composition_score=95.0,
        action_verified=False,
        action_uncertain=True,
        model_version="v1.test",
    )
    gates = out["gates"]
    assert set(gates.keys()) == {
        "G1_script_integrity",
        "G2_visual_relevance",
        "G3_narrative_continuity",
        "G4_audio_caption_sync",
        "G5_render_integrity",
    }
    assert gates["G2_visual_relevance"]["passed"] is False
    assert gates["G2_visual_relevance"]["status"] == "UNCERTAIN"
    assert gates["G5_render_integrity"]["override_allowed"] is False
    for g in gates.values():
        for field in (
            "passed",
            "status",
            "score",
            "threshold",
            "confidence",
            "evidence",
            "failure_reason",
            "recommended_action",
            "override_allowed",
            "override_scope",
            "check_unavailable_behavior",
            "model_version",
        ):
            assert field in g


def test_vlm_offline_and_multiframe_never_fake_action_verification(tmp_path: Path) -> None:
    frames: list[str] = []
    for i in range(3):
        p = tmp_path / f"f{i}.jpg"
        cv2.imwrite(str(p), np.full((120, 120, 3), 80 + i * 20, dtype=np.uint8))
        frames.append(str(p))

    res = verify_visual_action_with_vlm(
        image_paths=frames,
        visual_objective="A user typing their password into a login form",
        required_objects=["person", "laptop", "login form"],
        required_actions=["typing password"],
        clip_similarity=58.0,
        distractor_mismatch=False,
        allow_network=False,
    )
    assert res["decision"] == "UNCERTAIN"
    assert res["action_verified"] is False
    assert isinstance(res["confidence"], float)
    assert len(res["evidence_frames"]) == 3

    rej = verify_visual_action_with_vlm(
        image_path=frames[0],
        visual_objective="A user typing password",
        required_objects=["laptop"],
        required_actions=["typing"],
        clip_similarity=70.0,
        distractor_mismatch=True,
        allow_network=False,
    )
    assert rej["decision"] == "REJECT"
    assert rej["action_verified"] is False


def test_claim_verifier_provenance_external_and_classifications() -> None:
    verified = verify_scene_claims(
        scene_id="s1",
        narration="Spinal discs absorb fluid in microgravity, temporarily increasing stature by two inches.",
        claim_type="literal_scientific",
        allow_network=False,
    )
    assert verified["status"] == "SUPPORTED"
    assert len(verified["evidence"]) >= 1
    ev0 = verified["evidence"][0]
    for k in ("source_title", "url", "publisher", "publication_date", "retrieved_at", "supporting_passage", "supports_claim"):
        assert k in ev0

    unverified = verify_scene_claims(
        scene_id="s2",
        narration="The average commuter checks 187 notifications before 8am every morning.",
        claim_type="statistical",
        allow_network=False,
    )
    assert unverified["status"] in ("INSUFFICIENT_EVIDENCE", "UNVERIFIED")
    assert unverified["action"] == "REWRITE_OR_REMOVE"

    metaphor = verify_scene_claims(
        scene_id="s3",
        narration="Your brain builds a movie set out of shadows.",
        claim_type="metaphor",
        allow_network=False,
    )
    assert metaphor["status"] == "METAPHOR"
    assert metaphor["requires_evidence"] is False


def test_offline_subject_extractor_picks_concrete_nouns_not_step_aboard() -> None:
    base_dir = Path(__file__).resolve().parents[1]
    eng = VideoIntelligenceEngine(base_dir)
    parsed = eng.analyze_script(
        script_text="Step aboard an orbital station for thirty days and your spine unlocks extra height in zero gravity.",
        topic="WHY ASTRONAUTS GROW 2 INCHES IN SPACE",
        duration_seconds=30.0,
    )
    subj = parsed.scenes[0].primary_subject.lower()
    assert subj not in ("step", "aboard", "thirty", "days")
    assert subj in ("orbital", "station", "spine", "gravity", "space")


def test_video_keyframe_stats_extracts_3_sampled_frames(tmp_path: Path) -> None:
    mp4 = tmp_path / "sample3.mp4"
    writer = cv2.VideoWriter(str(mp4), cv2.VideoWriter_fourcc(*"mp4v"), 24.0, (128, 224))
    for i in range(42):
        writer.write(np.full((224, 128, 3), min(250, 20 + i * 5), dtype=np.uint8))
    writer.release()

    stats = extract_video_keyframe_stats(mp4)
    assert stats["valid_video"] is True
    assert len(stats.get("sampled_frames_rgb") or []) == 3

    dense_stats = extract_video_keyframe_stats(mp4, action_dense=True)
    assert dense_stats["valid_video"] is True
    assert len(dense_stats.get("sampled_frames_rgb") or []) == 6


def test_claim_verifier_source_tiers_block_community_ugc_auto_support() -> None:
    assert classify_source_quality_tier("https://www.nasa.gov/hrp/body-in-space/", "NASA") == "GOVERNMENT_OFFICIAL"
    assert classify_source_quality_tier("https://www.science.org/doi/10.1126/sciadv.add1602", "Science") == "PEER_REVIEWED"
    assert classify_source_quality_tier("https://en.wikipedia.org/wiki/Memory", "Wikipedia") == "COMMUNITY_UGC"

    verified = verify_scene_claims(
        scene_id="s1",
        narration="Spinal discs absorb fluid in microgravity, temporarily increasing stature by two inches.",
        claim_type="literal_scientific",
        allow_network=False,
    )
    assert verified["evidence"][0]["source_quality_tier"] == "GOVERNMENT_OFFICIAL"

    # Simulated Wikipedia-only result must NOT satisfy statistical proof offline
    with patch("decision_engine.claim_verifier._retrieve_external_evidence", return_value=[{
        "source_title": "Phone habits",
        "url": "https://en.wikipedia.org/wiki/Smartphone",
        "publisher": "Wikipedia",
        "source_quality_tier": "COMMUNITY_UGC",
        "publication_date": "2026-01-01",
        "retrieved_at": "2026-12-26",
        "supporting_passage": "People use smartphones frequently.",
        "supports_claim": False,
    }]):
        stat = verify_scene_claims(
            scene_id="s2",
            narration="People unlock phones 187 times daily.",
            claim_type="statistical",
            allow_network=True,
        )
        assert stat["status"] in ("INSUFFICIENT_EVIDENCE", "PARTIALLY_SUPPORTED", "UNVERIFIED")
        assert stat["auto_approvable"] is False


def test_final_qa_enforces_strict_60s_total_duration_contract(tmp_path: Path) -> None:
    mp4 = tmp_path / "over60.mp4"
    writer = cv2.VideoWriter(str(mp4), cv2.VideoWriter_fourcc(*"mp4v"), 30.0, (720, 1280))
    for _ in range(45):
        writer.write(np.full((1280, 720, 3), 90, dtype=np.uint8))
    writer.release()

    qa = inspect_final_mp4(
        mp4,
        {"targetDurationSec": 60.0, "scenes": []},
        {"width": 1080, "height": 1920, "fps": 30.0, "duration_sec": 69.37, "outro_duration_sec": 2.4, "has_audio": True},
    )
    # Probed container duration is ~1.5s (< 43.2s min for 60s target) -> DURATION_CONTRACT_FAIL
    fail_codes = {f["code"] for f in qa["hardFailures"]}
    assert "DURATION_CONTRACT_FAIL" in fail_codes

    # Also test over-60s simulated container probe cleanly
    with patch("decision_engine.final_qa._probe_container_duration_sec", return_value=69.37):
        qa_over = inspect_final_mp4(
            mp4,
            {"targetDurationSec": 60.0, "scenes": []},
            {"width": 1080, "height": 1920, "fps": 30.0, "duration_sec": 69.37, "outro_duration_sec": 2.4, "has_audio": True},
        )
        assert qa_over["passed"] is False
        assert "DURATION_CONTRACT_FAIL" in {f["code"] for f in qa_over["hardFailures"]}


def test_30_script_benchmark_9_metric_scorecard() -> None:
    base_dir = Path(__file__).resolve().parents[1]
    eng = VideoIntelligenceEngine(base_dir)
    rep = run_30_script_quality_benchmark(eng, base_dir, limit=30)
    assert rep["total_scripts"] == 30
    assert len(rep["categories"]) >= 8
    assert rep["duration_compliance_rate"] == 1.0
    required_keys = {
        "script_integrity",
        "visual_relevance",
        "action_accuracy",
        "factual_accuracy",
        "narrative_quality",
        "caption_quality",
        "audio_quality",
        "render_integrity",
        "duration_compliance",
    }
    for row in rep["scripts"]:
        assert set(row["metrics"].keys()) == required_keys


def test_narrative_director_and_subbeat_sequence_validator() -> None:
    scenes = [
        {"id": "s1", "scene_role": "hook", "headlineText": "Step 3: Deploy", "narration": "Third step comes first?", "durationSec": 4.0, "sceneImages": [{"url": "/a.jpg"}]},
        {"id": "s2", "scene_role": "build", "headlineText": "Step 1: Schema", "narration": "First define schema.", "durationSec": 5.5, "sceneImages": [{"url": "/a.jpg"}]},
    ]
    seq = validate_sub_beat_sequence(scenes)
    assert seq["valid_sequence"] is False
    codes = {i["code"] for i in seq["issues"]}
    assert "OUT_OF_ORDER_SEQUENCE" in codes
    assert "ADJACENT_DUPLICATE_VISUALS" in codes

    narr = evaluate_narrative_and_pacing(scenes)
    assert narr["narrative_score"] < 90.0
    assert "payoff_cta" in narr["missing_stages"]


def test_final_qa_detects_blank_frames_and_caption_geometry_collision(tmp_path: Path) -> None:
    mp4 = tmp_path / "blank_test.mp4"
    writer = cv2.VideoWriter(str(mp4), cv2.VideoWriter_fourcc(*"mp4v"), 24.0, (720, 1280))
    black = np.zeros((1280, 720, 3), dtype=np.uint8)
    for _ in range(48):
        writer.write(black)
    writer.release()

    qa = inspect_final_mp4(
        mp4,
        {
            "targetDurationSec": 60.0,
            "scenes": [{"index": 0, "startSec": 0.0, "headlineText": "OK", "voiceoverText": "Short line"}],
        },
        {
            "width": 720,
            "height": 1280,
            "fps": 24.0,
            "duration_sec": 2.0,
            "has_audio": False,
            "caption_geometry": [{"scene_index": 0, "has_overlap": True, "out_of_bounds": True}],
        },
    )
    fail_codes = {f["code"] for f in qa["hardFailures"]}
    assert qa["passed"] is False
    assert "BLANK_FRAMES_DETECTED" in fail_codes
    assert "CAPTION_SAFE_AREA_COLLISION" in fail_codes
    assert "CAPTION_OVERFLOW" in fail_codes
    assert "DURATION_CONTRACT_FAIL" in fail_codes
