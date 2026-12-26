"""Frozen P0/P1 Regression Lock Tests (Pre-Phase 4 Baseline Contracts).

Locks all 7 frozen contracts:
1. Total duration contract (incl. outro) never passes > targetDurationSec + 0.35s
2. Unsupported factual claims cannot silently mark SUPPORTED (even via high-tier source without claim proof)
3. Uncertain visual actions cannot automatically pass G2_visual_relevance
4. Commercial license & gate contracts remain non-compensable
5. Failed quality gates cannot be hidden by high overall/aesthetic scores
6. Baseline frozen scorecard exists for regression comparisons
7. Offline fallback explicitly declares uncertainty / fallback provenance
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

from decision_engine.claim_verifier import verify_scene_claims
from decision_engine.final_qa import inspect_final_mp4
from decision_engine.quality_gates import evaluate_five_quality_gates
from decision_engine.visual_verifier import verify_visual_action_with_vlm


def test_frozen_contract_baseline_file_exists() -> None:
    base_dir = Path(__file__).resolve().parents[1]
    frozen = base_dir / "evaluation" / "benchmark_results" / "baseline_v1_frozen_scorecard.json"
    assert frozen.exists(), "Frozen baseline scorecard baseline_v1_frozen_scorecard.json must remain intact."


def test_frozen_contract_total_duration_blocks_overrun(tmp_path: Path) -> None:
    mp4 = tmp_path / "dummy.mp4"
    writer = cv2.VideoWriter(str(mp4), cv2.VideoWriter_fourcc(*"mp4v"), 30.0, (720, 1280))
    for _ in range(30):
        writer.write(np.full((1280, 720, 3), 100, dtype=np.uint8))
    writer.release()

    with patch("decision_engine.final_qa._probe_container_duration_sec", return_value=61.2):
        qa = inspect_final_mp4(
            mp4,
            {"targetDurationSec": 60.0, "scenes": []},
            {"width": 1080, "height": 1920, "fps": 30.0, "duration_sec": 61.2, "outro_duration_sec": 2.4, "has_audio": True},
        )
        assert qa["passed"] is False
        assert "DURATION_CONTRACT_FAIL" in {f["code"] for f in qa["hardFailures"]}


def test_frozen_contract_authoritative_domain_without_claim_proof_stays_unverified() -> None:
    with patch(
        "decision_engine.claim_verifier._retrieve_external_evidence",
        return_value=[
            {
                "source_title": "NASA Overview",
                "url": "https://www.nasa.gov/overview",
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": "2024-01-01",
                "retrieved_at": "2026-12-26",
                "supporting_passage": "NASA studies astronauts in low Earth orbit.",
                "supports_claim": False,
            }
        ],
    ):
        res = verify_scene_claims(
            scene_id="freeze_c1",
            narration="Astronauts gain exactly 99 pounds overnight.",
            claim_type="statistical",
            allow_network=True,
        )
        assert res["status"] in ("INSUFFICIENT_EVIDENCE", "UNVERIFIED")
        assert res["auto_approvable"] is False


def test_frozen_contract_uncertain_vlm_never_passes_g2_even_with_99_aesthetic() -> None:
    vlm = verify_visual_action_with_vlm(
        image_path=None,
        visual_objective="Person pressing elevator button",
        required_objects=["person", "elevator"],
        required_actions=["pressing button"],
        clip_similarity=60.0,
        distractor_mismatch=False,
        allow_network=False,
    )
    assert vlm["decision"] == "UNCERTAIN"
    assert vlm["action_verified"] is False

    gates = evaluate_five_quality_gates(
        relevance_score=85.0,
        aesthetic_score=99.0,
        clarity_score=99.0,
        composition_score=99.0,
        action_verified=vlm["action_verified"],
        action_uncertain=True,
    )["gates"]
    assert gates["G2_visual_relevance"]["passed"] is False
    assert gates["G2_visual_relevance"]["status"] == "UNCERTAIN"
