"""CLI entrypoint for training classifiers & rankers (Section 8 structure)."""

from __future__ import annotations

import json
from pathlib import Path
from training.pipeline_runner import run_full_training_pipeline

if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    print(json.dumps(run_full_training_pipeline(root), indent=2))
