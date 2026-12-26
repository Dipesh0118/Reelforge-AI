"""5-Level Quality Gates & Central VideoIntelligenceEngine tests."""

from __future__ import annotations

from pathlib import Path

from decision_engine.orchestrator import VideoIntelligenceEngine
from decision_engine.quality_gates import evaluate_five_quality_gates


def test_aesthetic_cannot_hide_semantic_or_scientific_hard_failure() -> None:
    gates = evaluate_five_quality_gates(
        relevance_score=22.0,
        aesthetic_score=98.0,  # Gorgeous image, completely wrong subject!
        clarity_score=95.0,
        composition_score=90.0,
        missing_required_subjects=["human_brain"],
        contains_factual_claim=True,
    )
    assert gates["passed_all_hard_gates"] is False
    codes = {f["code"] for f in gates["hard_failures"]}
    assert "MISSING_PRIMARY_SUBJECT" in codes
    assert "LOW_SCRIPT_RELEVANCE" in codes
    assert "SCIENTIFIC_ACCURACY_RISK" in codes


def test_orchestrator_selects_relevant_candidate_over_mismatched_one(tmp_path: Path) -> None:
    engine = VideoIntelligenceEngine(tmp_path)
    script_rep = engine.analyze_script(
        "Your brain reconstructs your memories every single time you recall them.",
        topic="Your brain is lying",
    )
    assert len(script_rep.scenes) == 1
    assert script_rep.scenes[0].explains_mechanism is True

    ranked = engine.rank_candidates(
        narration="Your brain reconstructs your memories every time you recall them.",
        must_have=["brain"],
        candidates=[
            {
                "candidate_id": "bad_cand",
                "visual_type": "photorealistic",
                "description": "astronaut floating in space unrelated",
            },
            {
                "candidate_id": "good_cand",
                "visual_type": "cinematic_3d",
                "description": "3d glowing human brain reconstructing memory fragments 9:16 vertical",
            },
        ],
        contains_factual_claim=True,
    )
    assert ranked["selected_candidate"] == "good_cand"
    assert ranked["selected_visual"]["passed_hard_gates"] is True
    assert ranked["ranked_candidates"][-1]["passed_hard_gates"] is False
