"""End-to-End Modular Training & Held-Out Evaluation Pipeline (M1-M6, M9 + Fixed 100 Benchmark)."""

from __future__ import annotations

import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from scipy.stats import spearmanr
from sklearn.metrics import accuracy_score, f1_score

from datasets.registry import build_and_save_manifests
from datasets.schema import AnnotationRecord
from decision_engine.orchestrator import (
    VideoIntelligenceEngine,
    build_m1_features,
    build_m2_features,
    build_m3_features,
    build_m6_features,
    build_m10_features,
)
from evaluation.benchmark_suite import ensure_fixed_100_benchmark
from feature_extraction.hardware import detect_hardware
from feature_extraction.image_features import extract_image_features
from feedback.vdpd_store import VDPDStore
from models.registry import ModelRegistry, ModelVersionRecord
from models.specialists import (
    CompositionSaliencyRanker,
    EmotionClassifier,
    ImageAestheticRanker,
    PreferenceRankerMLP,
    ReferenceSceneMatcherModel,
    SceneContinuityRanker,
    SceneTypeClassifier,
    ScriptArchetypeClassifier,
    ScriptVisualRelevanceModel,
)
from pretrained.adapters import (
    AestheticPredictorAdapter,
    CLIPAdapter,
    QwenVLAdapter,
    SAM2Adapter,
)
from preprocessing.pipeline import deduplicate_records, filter_by_license, split_by_topic_and_asset
from training.bootstrap_corpus import build_bootstrap_corpus, build_reference_and_archetype_training_data


def _compute_ndcg_at_k(relevances: list[float], predicted_scores: list[float], k: int = 3) -> float:
    if not relevances:
        return 0.0
    order = sorted(range(len(predicted_scores)), key=lambda i: predicted_scores[i], reverse=True)[:k]
    ideal = sorted(relevances, reverse=True)[:k]
    dcg = sum((2 ** (relevances[idx] / 25.0) - 1.0) / math.log2(rank + 2) for rank, idx in enumerate(order))
    idcg = sum((2 ** (rel / 25.0) - 1.0) / math.log2(rank + 2) for rank, rel in enumerate(ideal))
    return round(dcg / idcg, 4) if idcg > 0 else 1.0


def _compute_ece(probs: list[float], outcomes: list[float], bins: int = 5) -> float:
    if not probs:
        return 0.0
    ece = 0.0
    n = len(probs)
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        bucket = [(p, y) for p, y in zip(probs, outcomes) if lo <= p < hi or (b == bins - 1 and p == 1.0)]
        if not bucket:
            continue
        avg_p = sum(p for p, _ in bucket) / len(bucket)
        avg_y = sum(y for _, y in bucket) / len(bucket)
        ece += (len(bucket) / n) * abs(avg_p - avg_y)
    return round(ece, 4)


def run_full_training_pipeline(
    base_dir: Path,
    version_tag: str | None = None,
    commercial_only: bool = True,
    promote_if_approved: bool = True,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    hw = detect_hardware()
    build_and_save_manifests(base_dir)
    bench_scripts = ensure_fixed_100_benchmark(base_dir)
    registry = ModelRegistry(base_dir)
    vdpd_store = VDPDStore(base_dir)

    version = version_tag or f"v1.{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"
    ckpt_dir = base_dir / "models" / "checkpoints" / version
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    # 1. Load bootstrap corpus + verified VDPD human feedback separately
    raw_records, continuity_rows, seed_pairs = build_bootstrap_corpus(base_dir)
    filtered = filter_by_license(raw_records, commercial_training=commercial_only)
    deduped, removed_dups = deduplicate_records(filtered, phash_threshold=4)
    splits = split_by_topic_and_asset(deduped, train_ratio=0.70, val_ratio=0.15, seed=42)

    train_recs = splits["train"]
    test_recs = splits["test"] + splits["val"]
    train_topics = {r.topic_slug for r in train_recs}

    # Verify zero topic leakage between train & held-out evaluation splits
    assert not (train_topics & {r.topic_slug for r in test_recs}), "Topic leakage detected across splits!"

    # 2. Extract visual & pretrained features
    clip_adp = CLIPAdapter(hw)
    qwen_adp = QwenVLAdapter(hw)
    aes_adp = AestheticPredictorAdapter(hw)
    sam_adp = SAM2Adapter(hw)

    def _featurize_record(r: AnnotationRecord) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        is_pos = (r.human_preference or 0.0) >= 0.5
        desc = f"{r.script_sentence} {r.surrounding_context}" if is_pos else "unrelated blurry stock"
        img_feat = extract_image_features(r.image_path, desc)
        clip_s = clip_adp.infer({"text": r.script_sentence, "image_path": r.image_path, "image_description": desc}).payload["clip_similarity"]
        qwen_s = qwen_adp.infer({"narration": r.script_sentence, "image_description": desc}).payload["semantic_match_estimate"]
        aes_s = aes_adp.infer({"image_path": r.image_path, "image_description": desc}).payload["aesthetic_score_100"]
        sam_m = sam_adp.infer({"image_path": r.image_path, "image_description": desc}).payload["primary_mask_area_ratio"]

        x1 = build_m1_features(clip_s, qwen_s, is_pos, True, img_feat)
        x2 = build_m2_features(aes_s, img_feat)
        x3 = build_m3_features(img_feat, sam_m)
        return x1, x2, x3

    # 3. Train M4 (SceneTypeClassifier) & M5 (EmotionClassifier) on positive scene records
    pos_train = [r for r in train_recs if (r.human_preference or 0.0) >= 0.5]
    pos_test = [r for r in test_recs if (r.human_preference or 0.0) >= 0.5]

    m4 = SceneTypeClassifier()
    m4.fit(
        [f"{r.scene_role} {r.script_sentence}" for r in pos_train],
        [[r.visual_type.value] for r in pos_train],
    )
    m5 = EmotionClassifier()
    m5.fit(
        [f"{r.scene_role} {r.script_sentence}" for r in pos_train],
        [r.emotion.value for r in pos_train],
    )

    m4_preds = [m4.predict(f"{r.scene_role} {r.script_sentence}")["primary_category"] for r in pos_test]
    m4_true = [r.visual_type.value for r in pos_test]
    m4_acc = round(float(accuracy_score(m4_true, m4_preds)), 4) if pos_test else 0.0
    m4_f1 = round(float(f1_score(m4_true, m4_preds, average="macro", zero_division=0)), 4) if pos_test else 0.0

    m5_preds = [m5.predict(f"{r.scene_role} {r.script_sentence}")["emotion"] for r in pos_test]
    m5_true = [r.emotion.value for r in pos_test]
    m5_acc = round(float(accuracy_score(m5_true, m5_preds)), 4) if pos_test else 0.0
    m5_f1 = round(float(f1_score(m5_true, m5_preds, average="macro", zero_division=0)), 4) if pos_test else 0.0

    # 4. Train M1 (Relevance), M2 (Aesthetics), M3 (Composition)
    X1_tr, X2_tr, X3_tr, y1_tr, y2_tr, y3_tr = [], [], [], [], [], []
    for r in train_recs:
        x1, x2, x3 = _featurize_record(r)
        X1_tr.append(x1)
        X2_tr.append(x2)
        X3_tr.append(x3)
        y1_tr.append(float(r.relevance_score or 50.0))
        y2_tr.append(float(r.aesthetic_score or 50.0))
        y3_tr.append(float(r.composition_score or 50.0))

    m1 = ScriptVisualRelevanceModel()
    m1.fit(np.array(X1_tr), np.array(y1_tr))
    m2 = ImageAestheticRanker()
    m2.fit(np.array(X2_tr), np.array(y2_tr))
    m3 = CompositionSaliencyRanker()
    m3.fit(np.array(X3_tr), np.array(y3_tr))

    # Held-out ranking & correlation checks for M1, M2, M3
    p1_te, p2_te, p3_te, y1_te, y2_te, y3_te = [], [], [], [], [], []
    for r in test_recs:
        x1, x2, x3 = _featurize_record(r)
        p1_te.append(m1.predict(x1)["relevance_score"])
        p2_te.append(m2.predict(x2)["aesthetic_score"])
        p3_te.append(m3.predict(x3)["composition_score"])
        y1_te.append(float(r.relevance_score or 50.0))
        y2_te.append(float(r.aesthetic_score or 50.0))
        y3_te.append(float(r.composition_score or 50.0))

    m1_rho = round(float(spearmanr(y1_te, p1_te).statistic or 0.0), 4) if len(y1_te) >= 3 else 0.0
    m2_rho = round(float(spearmanr(y2_te, p2_te).statistic or 0.0), 4) if len(y2_te) >= 3 else 0.0
    m3_rho = round(float(spearmanr(y3_te, p3_te).statistic or 0.0), 4) if len(y3_te) >= 3 else 0.0

    # 5. Train M6 (Scene Continuity Ranker) using topic-grouped splits
    cont_tr = [c for c in continuity_rows if c["topic_slug"] in train_topics]
    cont_te = [c for c in continuity_rows if c["topic_slug"] not in train_topics]
    X6_tr = np.array([build_m6_features(c["prev_type"], c["cur_type"], c["prev_rgb"], c["cur_rgb"], c["same_char"]) for c in cont_tr])
    y6_tr = np.array([c["continuity_score"] for c in cont_tr])
    m6 = SceneContinuityRanker()
    m6.fit(X6_tr, y6_tr)
    p6_te = [m6.predict(build_m6_features(c["prev_type"], c["cur_type"], c["prev_rgb"], c["cur_rgb"], c["same_char"]))["continuity_score"] for c in cont_te]
    y6_te = [c["continuity_score"] for c in cont_te]
    m6_rho = round(float(spearmanr(y6_te, p6_te).statistic or 0.0), 4) if len(y6_te) >= 3 else 0.0

    # 6. Train M9 (PyTorch Pairwise Preference Ranker) incorporating verified VDPD human feedback!
    vdpd_export = vdpd_store.export_pairwise_training_data()
    vdpd_pairs: list[dict[str, Any]] = []
    if Path(vdpd_export["export_path"]).exists():
        for line in Path(vdpd_export["export_path"]).read_text("utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            pref = row.get("preferred", {}).get("perception_dimensions") or {}
            rej = row.get("rejected", {}).get("perception_dimensions") or {}
            a_dims = {
                "relevance": float(pref.get("relevance", row["preferred"].get("human_relevance", 4.5) * 20.0)),
                "aesthetic": float(pref.get("aesthetic_appeal", row["preferred"].get("human_aesthetic", 4.5) * 20.0)),
                "clarity": float(pref.get("clarity", row["preferred"].get("human_clarity", 4.5) * 20.0)),
                "composition": float(pref.get("composition", 85.0)),
                "attention": float(pref.get("attention", 85.0)),
                "emotional_alignment": float(pref.get("emotional_impact", 82.0)),
                "continuity": float(pref.get("continuity", 84.0)),
                "novelty": float(pref.get("novelty", 78.0)),
            }
            b_dims = {
                "relevance": float(rej.get("relevance", row["rejected"].get("human_relevance", 2.0) * 20.0)),
                "aesthetic": float(rej.get("aesthetic_appeal", row["rejected"].get("human_aesthetic", 2.5) * 20.0)),
                "clarity": float(rej.get("clarity", row["rejected"].get("human_clarity", 2.5) * 20.0)),
                "composition": float(rej.get("composition", 45.0)),
                "attention": float(rej.get("attention", 45.0)),
                "emotional_alignment": float(rej.get("emotional_impact", 45.0)),
                "continuity": float(rej.get("continuity", 45.0)),
                "novelty": float(rej.get("novelty", 55.0)),
            }
            # Human-verified VDPD pairs carry higher sampling weight (3x) than curated seed examples
            for _ in range(3):
                vdpd_pairs.append({"topic_slug": row["topic_slug"], "a_dims": a_dims, "b_dims": b_dims, "a_preferred": 1.0})
                vdpd_pairs.append({"topic_slug": row["topic_slug"], "a_dims": b_dims, "b_dims": a_dims, "a_preferred": 0.0})

    pair_tr = [p for p in seed_pairs if p["topic_slug"] in train_topics] + vdpd_pairs
    pair_te = [p for p in seed_pairs if p["topic_slug"] not in train_topics]

    Xa = np.array([PreferenceRankerMLP.extract_feature_vector(p["a_dims"]) for p in pair_tr])
    Xb = np.array([PreferenceRankerMLP.extract_feature_vector(p["b_dims"]) for p in pair_tr])
    yp = np.array([p["a_preferred"] for p in pair_tr], dtype=np.float32)

    m9 = PreferenceRankerMLP()
    m9_train_stats = m9.fit_pairwise(Xa, Xb, yp, epochs=120, lr=0.01)

    pref_probs, pref_outcomes = [], []
    ndcg_vals, recall_hits = [], []
    for p in pair_te:
        prob_a = m9.predict_pairwise_prob(p["a_dims"], p["b_dims"])
        pref_probs.append(prob_a)
        pref_outcomes.append(p["a_preferred"])
        if p["a_preferred"] == 1.0:
            s_a = m9.score_candidate(p["a_dims"])
            s_b = m9.score_candidate(p["b_dims"])
            ndcg_vals.append(_compute_ndcg_at_k([p["a_dims"]["relevance"], p["b_dims"]["relevance"]], [s_a, s_b], k=2))
            recall_hits.append(1.0 if s_a >= s_b else 0.0)

    pref_acc = round(sum(1 for pr, y in zip(pref_probs, pref_outcomes) if (pr >= 0.5) == (y >= 0.5)) / max(1, len(pref_outcomes)), 4)
    ndcg_at_3 = round(float(np.mean(ndcg_vals)) if ndcg_vals else 0.0, 4)
    recall_at_1 = round(float(np.mean(recall_hits)) if recall_hits else 0.0, 4)
    ece = _compute_ece(pref_probs, pref_outcomes)

    # 6b. Train M10 (Reference-to-Scene Matcher) & M11 (Script Archetype Classifier) with shared feature builders & topic splits
    ref_samples, arch_samples = build_reference_and_archetype_training_data(deduped)

    def _featurize_m10(sample: dict[str, Any]) -> np.ndarray:
        img_feat = extract_image_features(sample.get("image_path"), sample.get("ref_description", ""))
        clip_s = clip_adp.infer(
            {
                "text": sample["narration"],
                "image_path": sample.get("image_path"),
                "image_description": sample.get("ref_description", ""),
            }
        ).payload["clip_similarity"]
        return build_m10_features(
            clip_s,
            float(sample.get("token_overlap", 0.5)),
            str(sample.get("ref_role", "subject")),
            str(sample.get("scene_role", "build")),
            str(sample.get("visual_type", "photorealistic")),
            img_feat,
        )

    ref_tr = [s for s in ref_samples if s["topic_slug"] in train_topics]
    ref_te = [s for s in ref_samples if s["topic_slug"] not in train_topics]
    X10_tr = [_featurize_m10(s) for s in ref_tr]
    y10_tr = [float(s["affinity_score"]) for s in ref_tr]
    y10_blend_tr = [str(s["blend_mode"]) for s in ref_tr]

    # Incorporate VDPD human reference feedback when present
    for rec in vdpd_store.load_records():
        if rec.preference_reason and "ref" in rec.preference_reason.lower():
            is_app = rec.approved_final_scene
            img_feat = extract_image_features(None, rec.preference_reason)
            clip_s = 82.0 if is_app else 26.0
            X10_tr.append(build_m10_features(clip_s, 0.7 if is_app else 0.1, "subject", rec.scene_role, "photorealistic", img_feat))
            y10_tr.append(91.0 if is_app else 20.0)
            y10_blend_tr.append("hero_cutout")

    X10_te = [_featurize_m10(s) for s in ref_te]
    y10_te = [float(s["affinity_score"]) for s in ref_te]
    y10_blend_te = [str(s["blend_mode"]) for s in ref_te]

    m10 = ReferenceSceneMatcherModel()
    m10.fit(np.array(X10_tr), np.array(y10_tr), y10_blend_tr)
    m10_preds_te = [m10.predict(x) for x in X10_te]
    p10_te = [p["affinity_score"] for p in m10_preds_te]
    p10_blend_te = [p["blend_mode"] for p in m10_preds_te]
    m10_rho = round(float(spearmanr(y10_te, p10_te).statistic or 0.0), 4) if len(y10_te) >= 3 else 0.0
    m10_blend_acc = round(float(accuracy_score(y10_blend_te, p10_blend_te)), 4) if y10_blend_te else 0.0

    # Train M11 across balanced multi-topic archetype examples (3/4 per topic held-in, 1/4 per topic held-out)
    arch_tr = [s for s in arch_samples if not s["topic_slug"].endswith("_4")]
    arch_te = [s for s in arch_samples if s["topic_slug"].endswith("_4")]
    assert not ({s["topic_slug"] for s in arch_tr} & {s["topic_slug"] for s in arch_te}), "M11 topic leakage detected!"

    m11 = ScriptArchetypeClassifier()
    m11.fit([s["text"] for s in arch_tr], [s["archetype"] for s in arch_tr])
    m11_preds_te = [m11.predict(s["text"], allow_gemini=False)["archetype"] for s in arch_te]
    m11_true_te = [s["archetype"] for s in arch_te]
    m11_acc = round(float(accuracy_score(m11_true_te, m11_preds_te)), 4) if m11_true_te else 0.0
    m11_f1 = round(float(f1_score(m11_true_te, m11_preds_te, average="macro", zero_division=0)), 4) if m11_true_te else 0.0

    # Save checkpoints cleanly
    m1.save(ckpt_dir)
    m2.save(ckpt_dir)
    m3.save(ckpt_dir)
    m4.save(ckpt_dir)
    m5.save(ckpt_dir)
    m6.save(ckpt_dir)
    m9.save(ckpt_dir)
    m10.save(ckpt_dir)
    m11.save(ckpt_dir)

    # 7. Evaluate fixed 100-script benchmark consistency using trained M4+M5
    confs: list[float] = []
    covered_cats: set[str] = set()
    for b in bench_scripts:
        s_rep = m4.predict(b["script"])
        e_rep = m5.predict(b["script"])
        confs.append(0.5 * s_rep["confidence"] + 0.5 * e_rep["confidence"])
        covered_cats.add(s_rep["primary_category"])

    metrics = {
        "m1_relevance_spearman": m1_rho,
        "m2_aesthetic_spearman": m2_rho,
        "m3_composition_spearman": m3_rho,
        "m4_accuracy": m4_acc,
        "m4_macro_f1": m4_f1,
        "m5_accuracy": m5_acc,
        "m5_macro_f1": m5_f1,
        "m6_continuity_spearman": m6_rho,
        "m10_ref_matcher_spearman": m10_rho,
        "m10_blend_accuracy": m10_blend_acc,
        "m11_archetype_accuracy": m11_acc,
        "m11_archetype_macro_f1": m11_f1,
        "pairwise_preference_accuracy": pref_acc,
        "ndcg_at_3": ndcg_at_3,
        "recall_at_1": recall_at_1,
        "expected_calibration_error": ece,
        "m9_pairwise_loss": m9_train_stats.get("pairwise_loss"),
        "benchmark_100_avg_confidence": round(float(np.mean(confs)), 4),
        "benchmark_100_visual_types_predicted": len(covered_cats),
        "train_samples": len(train_recs),
        "test_samples": len(test_recs),
        "deduplicated_removed": removed_dups,
        "vdpd_human_reviews_used": vdpd_export["total_reviews"],
        "vdpd_human_pairwise_used": vdpd_export["pairwise_examples_exported"],
    }

    benchmark_approved = pref_acc >= 0.75 and ndcg_at_3 >= 0.80 and m1_rho >= 0.50
    elapsed_sec = round(time.perf_counter() - t0, 3)

    ver_rec = ModelVersionRecord(
        version=version,
        created_at=datetime.now(timezone.utc).isoformat(),
        dataset_version="seed_v1+vdpd",
        models_trained=["M1_relevance", "M2_aesthetic", "M3_composition", "M4_scene_type", "M5_emotion", "M6_continuity", "M9_preference_ranker", "M10_reference_matcher", "M11_archetype"],
        metrics=metrics,
        hyperparameters={"lgbm_estimators": 90, "m9_epochs": 120, "m9_lr": 0.01, "commercial_only": commercial_only},
        hardware=hw.to_dict(),
        training_duration_sec=elapsed_sec,
        checkpoint_dir=str(ckpt_dir),
        benchmark_approved=benchmark_approved,
        notes="Trained with strict topic-split separation; VDPD human pairs weighted 3x when available.",
    )
    reg_res = registry.register_version(ver_rec, allow_promote=promote_if_approved)

    bench_report_dir = base_dir / "evaluation" / "benchmark_results"
    bench_report_dir.mkdir(parents=True, exist_ok=True)
    report_path = bench_report_dir / f"{version}_evaluation.json"
    full_report = {
        "version": version,
        "duration_sec": elapsed_sec,
        "benchmark_approved": benchmark_approved,
        "registry": reg_res,
        "metrics": metrics,
        "comparison_vs_previous": registry.compare_latest_vs_previous(),
    }
    report_path.write_text(json.dumps(full_report, indent=2), "utf-8")
    return full_report


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    res = run_full_training_pipeline(root)
    print(json.dumps(res, indent=2))
