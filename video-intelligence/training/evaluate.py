"""CLI entrypoint for held-out model evaluation & benchmark comparison."""

from __future__ import annotations

import json
from pathlib import Path
from models.registry import ModelRegistry
from evaluation.benchmark_suite import ensure_fixed_100_benchmark

if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    bench = ensure_fixed_100_benchmark(root)
    reg = ModelRegistry(root)
    print(json.dumps({"benchmark_scripts": len(bench), "comparison": reg.compare_latest_vs_previous()}, indent=2))
