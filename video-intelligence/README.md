# AI Video Director — Standalone Intelligence Engine (`video-intelligence`)

Phase 1 independent Machine Learning intelligence engine for evaluating scripts, visual perception, 9:16 composition, candidate ranking, quality gates, and continuous human preference learning (VDPD).

## Environment Setup
```bash
cd video-intelligence
.venv/bin/python -m pip install -r requirements.txt
```

## Train & Benchmark (M1–M6, M9 + Fixed 100-Script Suite)
```bash
cd video-intelligence
.venv/bin/python -m training.pipeline_runner
```

## Run FastAPI Service
```bash
cd video-intelligence
.venv/bin/uvicorn api.main:app --host 127.0.0.1 --port 8010
```

## Run Automated Tests
```bash
cd video-intelligence
.venv/bin/pytest -v
```
