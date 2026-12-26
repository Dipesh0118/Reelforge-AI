# AI Video Intelligence Engine (`video-intelligence`) — Architecture Documentation

> Independent Phase-1 ML Intelligence Service (decoupled from any web frontend or video renderer).

## 1. Design Principles
1. **Relevance beats Aesthetics:** Hard semantic, scientific, visual, temporal, and audio quality gates cannot be averaged away by a high aesthetic score.
2. **Modular Specialist Ensemble:** Rather than training one monolithic foundation model, 9 lightweight supervised models (`M1`–`M9`) sit cleanly on top of deterministic visual/script features and cached pretrained adapter embeddings (`Qwen2.5-VL`, `CLIP`, `Grounding DINO`, `SAM 2`, `LAION Aesthetics`, `SALICON Saliency`, `VBench`, `WhisperX`).
3. **Strict Label Provenance:** Public datasets (`dataset_manifest.json`), bootstrap seed records (`curated_seed`), pseudo-labels, model predictions, and human-verified feedback (`VDPD` — VideoDirector-Preference Dataset) are never mixed under fake human labels.
4. **Hardware-Aware Execution:** Detects `CUDA` → `Apple Silicon MPS` → `CPU fallback`, prevents simultaneous heavy VLM loading, and uses LightGBM/PyTorch CPU/MPS efficiently.
5. **Explainable + Confidence-Gated Decisions:** Every decision returns per-dimension scores across the 12 Human Perception Dimensions, calibrated confidence, detected gate issues, selection rationale, and `requires_human_review`.

## 2. System Modules
- **Module 1 — Script Intelligence (`inference/script_analyzer.py`, `M4`, `M5`)**: Segments scripts, detects factual claims/statistics/mechanisms/experiments, infers emotion (`10` classes) and multilabel visual categories (`12` categories), producing the Standardized Scene Representation.
- **Module 2 — Visual Decision Engine (`decision_engine/orchestrator.py`, `M1`, `M2`, `M3`, `M6`)**: Scores candidate assets on relevance, aesthetics, 9:16 mobile safe-zone composition/saliency, and scene-to-scene visual continuity.
- **Module 3 — Multimodal Quality Intelligence (`decision_engine/quality_gates.py`, `M7`, `M8`)**: Enforces 5-level quality gates (`Semantic`, `Scientific`, `Visual`, `Temporal`, `Audio`) separating hard failures from soft warnings.
- **Module 4 — Optimization & Preference Ranking (`M9` + `training/train_preference.py`)**: Pairwise PyTorch ranker trained with `L = -y log(p) - (1-y) log(1-p)` on human VDPD preferences + constraint checks.
- **Human Feedback Loop (`feedback/vdpd_store.py`)**: Captures selections, rejected alternatives, 18 structured rejection reasons, pairwise comparisons, and exports verified JSONL splits for controlled model retraining & gated version promotion.

## 3. FastAPI Endpoints (`api/main.py`)
- `POST /api/v1/analyze-script`
- `POST /api/v1/analyze-image`
- `POST /api/v1/rank-candidates`
- `POST /api/v1/evaluate-scene`
- `POST /api/v1/evaluate-video`
- `POST /api/v1/feedback`
- `POST /api/v1/train` (async background training job)
- `GET  /api/v1/models`
- `GET  /api/v1/models/metrics`
- `GET  /api/v1/datasets`
- `GET  /api/v1/health`
