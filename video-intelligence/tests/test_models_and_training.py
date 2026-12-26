"""End-to-end training, fixed 100-script benchmark verification, and checkpoint rollback tests."""

from __future__ import annotations

from pathlib import Path

from evaluation.benchmark_suite import ensure_fixed_100_benchmark
from models.registry import ModelRegistry
from training.pipeline_runner import run_full_training_pipeline


def test_fixed_100_benchmark_distribution(tmp_path: Path) -> None:
    bench = ensure_fixed_100_benchmark(tmp_path)
    assert len(bench) == 100
    counts: dict[str, int] = {}
    for row in bench:
        counts[row["category"]] = counts.get(row["category"], 0) + 1
    assert counts["psychology_neuroscience"] == 15
    assert counts["technology_explainers"] == 15
    assert counts["science_explainers"] == 15
    assert counts["historical_explainers"] == 15
    assert counts["finance_business"] == 10
    assert counts["educational_tutorials"] == 10
    assert counts["abstract_philosophy"] == 10
    assert counts["real_world_demonstrations"] == 10


def test_full_training_produces_real_checkpoints_and_rollback(tmp_path: Path) -> None:
    r1 = run_full_training_pipeline(tmp_path, version_tag="v1_base")
    assert r1["registry"]["promoted"] is True
    assert r1["metrics"]["pairwise_preference_accuracy"] >= 0.75
    assert r1["metrics"]["ndcg_at_3"] >= 0.80

    ckpt_dir = tmp_path / "models" / "checkpoints" / "v1_base"
    assert (ckpt_dir / "m1_relevance.joblib").exists()
    assert (ckpt_dir / "m4_scene_type.joblib").exists()
    assert (ckpt_dir / "m9_preference_ranker.pt").exists()

    r2 = run_full_training_pipeline(tmp_path, version_tag="v2_candidate")
    reg = ModelRegistry(tmp_path)
    comp = reg.compare_latest_vs_previous()
    assert comp["latest"]["version"] == "v2_candidate"
    assert comp["previous"]["version"] == "v1_base"
    assert reg.rollback_to("v1_base") is True
    assert reg.get_active_version() == "v1_base"
