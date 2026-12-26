"""Versioned Model Checkpoint Registry + Experiment Tracker (with gated promotion & rollback)."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


@dataclass
class ModelVersionRecord:
    version: str
    created_at: str
    dataset_version: str
    models_trained: list[str]
    metrics: dict[str, Any]
    hyperparameters: dict[str, Any]
    hardware: dict[str, Any]
    training_duration_sec: float
    checkpoint_dir: str
    promoted_to_production: bool = False
    benchmark_approved: bool = False
    notes: str = ""


class ModelRegistry:
    def __init__(self, base_dir: Path) -> None:
        self.base_dir = base_dir
        self.checkpoints_root = base_dir / "models" / "checkpoints"
        self.checkpoints_root.mkdir(parents=True, exist_ok=True)
        self.registry_path = self.checkpoints_root / "model_registry.json"
        self.experiments_dir = base_dir / "experiments" / "runs"
        self.experiments_dir.mkdir(parents=True, exist_ok=True)

    def _read_store(self) -> dict[str, Any]:
        if not self.registry_path.exists():
            return {"active_version": None, "versions": []}
        try:
            return json.loads(self.registry_path.read_text("utf-8"))
        except Exception:
            return {"active_version": None, "versions": []}

    def _write_store(self, data: dict[str, Any]) -> None:
        self.registry_path.write_text(json.dumps(data, indent=2), "utf-8")

    def get_active_version(self) -> str | None:
        return self._read_store().get("active_version")

    def get_active_checkpoint_dir(self) -> Path | None:
        ver = self.get_active_version()
        if not ver:
            return None
        d = self.checkpoints_root / ver
        return d if d.exists() else None

    def register_version(
        self,
        record: ModelVersionRecord,
        allow_promote: bool = False,
    ) -> dict[str, Any]:
        store = self._read_store()
        versions: list[dict[str, Any]] = store.get("versions", [])

        # Gated promotion: NEVER replace production model unless benchmark_approved & strictly non-regressing
        active_ver = store.get("active_version")
        prev_metrics: dict[str, Any] = {}
        if active_ver:
            prev_rec = next((v for v in versions if v["version"] == active_ver), None)
            if prev_rec:
                prev_metrics = prev_rec.get("metrics", {})

        should_promote = False
        if allow_promote and record.benchmark_approved:
            if not active_ver:
                should_promote = True
            else:
                prev_ndcg = float(prev_metrics.get("ndcg_at_3", 0.0))
                new_ndcg = float(record.metrics.get("ndcg_at_3", 0.0))
                prev_pref = float(prev_metrics.get("pairwise_preference_accuracy", 0.0))
                new_pref = float(record.metrics.get("pairwise_preference_accuracy", 0.0))
                should_promote = new_ndcg >= prev_ndcg - 0.01 and new_pref >= prev_pref - 0.01

        rec_dict = asdict(record)
        rec_dict["promoted_to_production"] = should_promote

        versions = [v for v in versions if v["version"] != record.version]
        versions.append(rec_dict)
        if should_promote:
            for v in versions:
                if v["version"] != record.version:
                    v["promoted_to_production"] = False
            store["active_version"] = record.version

        store["versions"] = versions[-15:]  # Keep last 15 versions cleanly for rollback
        self._write_store(store)

        # Persist full experiment trace
        run_file = self.experiments_dir / f"{record.version}.json"
        run_file.write_text(json.dumps(rec_dict, indent=2), "utf-8")
        return {
            "version": record.version,
            "promoted": should_promote,
            "active_version": store.get("active_version"),
            "previous_metrics": prev_metrics,
        }

    def rollback_to(self, version: str) -> bool:
        store = self._read_store()
        versions = store.get("versions", [])
        target = next((v for v in versions if v["version"] == version), None)
        if not target:
            return False
        for v in versions:
            v["promoted_to_production"] = v["version"] == version
        store["active_version"] = version
        self._write_store(store)
        return True

    def list_models(self) -> dict[str, Any]:
        store = self._read_store()
        return {
            "active_version": store.get("active_version"),
            "total_versions": len(store.get("versions", [])),
            "versions": list(reversed(store.get("versions", []))),
        }

    def compare_latest_vs_previous(self) -> dict[str, Any]:
        store = self._read_store()
        versions = store.get("versions", [])
        if not versions:
            return {"status": "untrained", "versions": 0}
        latest = versions[-1]
        previous = versions[-2] if len(versions) >= 2 else None
        deltas: dict[str, float] = {}
        if previous:
            for k, v in latest.get("metrics", {}).items():
                if isinstance(v, (int, float)) and isinstance(previous.get("metrics", {}).get(k), (int, float)):
                    deltas[k] = round(float(v) - float(previous["metrics"][k]), 4)
        return {
            "active_version": store.get("active_version"),
            "latest": latest,
            "previous": previous,
            "metric_deltas": deltas,
        }
