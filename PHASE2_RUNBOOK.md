# ReelForge AI + AI Video Intelligence Engine — Local & Production Runbook

## 1. Local Startup (Apple Silicon / 16 GB RAM)
Run the two services in separate terminals so heavy ML models stay isolated from Next.js:

### Terminal 1: Standalone AI Video Intelligence API (Port 8001)
```bash
cd video-intelligence
source .venv/bin/activate
export VIDEO_INTELLIGENCE_API_TOKEN=reelforge-local-intel-secret
uvicorn api.main:app --host 127.0.0.1 --port 8001
```

### Terminal 2: Next.js Video Generator (Port 3000)
```bash
npm run dev
```

## 2. Environment Variables (`.env.local`, server-only)
- `VIDEO_INTELLIGENCE_API_URL=http://127.0.0.1:8001`
- `VIDEO_INTELLIGENCE_API_TOKEN=reelforge-local-intel-secret`
- Existing providers: `GEMINI_API_KEY`, `GEMINI_MODEL`, `OPENVERSE_*`, `UNSPLASH_*`, `PEXELS_*`, `PIXABAY_*`.

## 3. Verifying Phase 2 Pipeline & Retraining
1. Run Python ML & Phase 2 contract tests:
   ```bash
   cd video-intelligence && PYTHONPATH=. .venv/bin/pytest -v
   ```
2. Run Next.js typecheck & build:
   ```bash
   npx tsc --noEmit && npm run build
   ```
3. Retrain ML rankers after accumulating creator reviews in **VDPD** (`data/vdpd/vdpd_preferences.jsonl`):
   ```bash
   cd video-intelligence && PYTHONPATH=. .venv/bin/python -m training.pipeline_runner
   ```
