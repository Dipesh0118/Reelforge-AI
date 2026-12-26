"""Preprocessing deduplication, leak-free topic splits, and VDPD human feedback tests."""

from __future__ import annotations

from pathlib import Path

from datasets.schema import EmotionLabel, RejectionReason, VDPDRecord, VisualCategory
from feedback.vdpd_store import VDPDStore
from preprocessing.pipeline import deduplicate_records, filter_by_license, split_by_topic_and_asset
from training.bootstrap_corpus import build_bootstrap_corpus


def test_preprocessing_prevents_topic_leakage_and_deduplicates(tmp_path: Path) -> None:
    records, _, _ = build_bootstrap_corpus(tmp_path)
    # Append exact duplicate to test deduplication
    dup = records[0].model_copy()
    all_recs = records + [dup]

    safe = filter_by_license(all_recs, commercial_training=True)
    deduped, removed = deduplicate_records(safe)
    assert removed >= 1

    splits = split_by_topic_and_asset(deduped, train_ratio=0.70, val_ratio=0.15, seed=42)
    tr_topics = {r.topic_slug for r in splits["train"]}
    val_topics = {r.topic_slug for r in splits["val"]}
    te_topics = {r.topic_slug for r in splits["test"]}
    assert not (tr_topics & val_topics)
    assert not (tr_topics & te_topics)
    assert not (val_topics & te_topics)


def test_vdpd_feedback_store_keeps_human_provenance_separate(tmp_path: Path) -> None:
    store = VDPDStore(tmp_path)
    rec = VDPDRecord(
        sample_id="",
        topic="Your brain lies to you",
        topic_slug="brain_lying",
        script_sentence="Your brain reconstructs your memories.",
        scene_role="scientific_explanation",
        emotion=EmotionLabel.CURIOSITY,
        visual_candidates=[
            {"candidate_id": "A", "visual_type": VisualCategory.PHOTOREALISTIC.value, "human_relevance": 3, "human_aesthetic": 4, "human_clarity": 4},
            {"candidate_id": "B", "visual_type": VisualCategory.CINEMATIC_3D.value, "human_relevance": 5, "human_aesthetic": 5, "human_clarity": 5},
        ],
        selected_candidate="B",
        rejected_candidates=["A"],
        rejection_reasons=[RejectionReason.TOO_GENERIC],
        preference_reason="Clearly shows neural memory reconstruction.",
    )
    saved = store.append_feedback(rec)
    assert saved.annotation_source == "human_verified"
    assert saved.verified_label is True

    export = store.export_pairwise_training_data()
    assert export["total_reviews"] == 1
    assert export["pairwise_examples_exported"] == 1
    assert export["rejection_reason_counts"]["too_generic"] == 1
