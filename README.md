# ReelForge AI

AI-directed 9:16 short-form video studio (Instagram Reels & YouTube Shorts) combining a **Next.js Orchestrator & Studio UI** with a standalone **Python FastAPI Video Intelligence Engine** (`video-intelligence/`).

---

## Core Capabilities

- **Script & Storyboard Intelligence**:
  - Supports both **AI Writes Script + Voice** (from a topic/title) and **Use My Exact Script** (preserving narration verbatim while extracting visual cues, timing, and production instructions).
  - Interactive **Storyboard** preview & approval flow before full asset generation.
- **ML-Directed Scene Planning & Visual Retrieval**:
  - Specialist ML models (`M1`–`M11`, OpenCLIP embeddings, LightGBM/PyTorch rankers) plan scenes, evaluate visual relevance/aesthetics/composition, and match user-uploaded reference images (`hero_cutout`, `full_scene`, `pip_card`, `style_palette`).
  - Multi-provider visual sourcing (Pexels, Pixabay, Openverse, Unsplash fallback) with license/rights governance and SSRF-safe asset inspection.
- **Factual Research & Claim Verification**:
  - Atomic claim extraction & normalization with 2–3 natural-language search queries per claim.
  - Two-stage MediaWiki Action API discovery (`search` + ranked `extracts`) alongside NASA, NOAA, PubMed, and Crossref authoritative retrieval.
  - Four verification states (`SUPPORTED`, `PARTIALLY_SUPPORTED`, `CONTRADICTED`, `INSUFFICIENT_EVIDENCE`) with expandable source evidence in the review UI and strict non-auto-approval for unsupported/contradicted claims.
- **Non-Compensable Quality Gates (`G1`–`G5`) & Canonical MP4 Export**:
  - Enforces script integrity, visual action relevance, narrative continuity, audio/caption sync, and strict total duration (60s contract including outro) via `ffmpeg` and post-export MP4 QA.
- **Human-in-the-Loop VDPD Review & AI Director Chat**:
  - Pause & drop numbered pins (`#1`, `#2`, ...) directly on video frames to surgically patch scenes via AI Director Chat.
  - Bulk **Approve All** / **Reject All** (image, content, or both) and per-scene review feeding continuous VDPD preference learning and version snapshots/rollbacks.
- **Multi-Key Gemini Failover & Token Optimization**:
  - Ordered API key failover (`GEMINI_API_KEY` → `GEMINI_API_KEY_2` → `GEMINI_API_KEY_3` → ...), rolling per-minute RPM pacing (`GEMINI_MAX_RPM`), persistent daily per-key audit (`data/cache/gemini-key-usage.json`), and unified prompt/keyword caching (`data/cache/gemini-unified-cache.json`).

---

## Repository Structure

```text
.
├── src/
│   ├── app/                    # Next.js App Router UI & API routes (/api/*)
│   ├── components/             # VideoStudioPlayer, SceneReviewPanel, DirectorChatPanel, IntelligencePanel
│   ├── lib/                    # Orchestrator, Gemini cache/failover, visual fetcher, TTS, FFmpeg/canvas helpers
│   └── types/                  # Studio & Intelligence TypeScript contracts
├── video-intelligence/
│   ├── api/                    # FastAPI service (main.py, schemas.py)
│   ├── decision_engine/        # Orchestrator, research_providers, claim_verifier, visual_verifier, quality_gates, final_qa
│   ├── inference/              # Script analyzer & feature extraction
│   ├── models/                 # Specialist models (M1–M11) & model registry
│   ├── training/               # Training pipeline & preference ranker
│   └── tests/                  # Pytest suites (API, P0/P1 invariants, adversarial, factual research)
├── scripts/                    # dev-all launcher, credential generator, verification scripts
├── ARCHITECTURE.md
├── PHASE2_INTEGRATION_AUDIT.md
└── PHASE2_RUNBOOK.md
```

---

## Setup

### 1. Install Dependencies

**Node.js (Next.js Studio):**
```bash
npm install
```

**Python (Video Intelligence Engine):**
```bash
cd video-intelligence
python3.11 -m venv .venv
.venv/bin/pip install -r requirements.txt
cd ..
```

### 2. Configure `.env.local`

Create `.env.local` in the project root (never commit this file). All external API endpoints and keys are read from environment variables:

```env
# Gemini (supports ordered failover: GEMINI_API_KEY -> GEMINI_API_KEY_2 -> GEMINI_API_KEY_3 ...)
GEMINI_API_KEY=
GEMINI_API_KEY_2=
GEMINI_API_KEY_3=
GEMINI_MODEL=gemini-flash-latest
GEMINI_API_BASE_URL=https://generativelanguage.googleapis.com/v1beta/models
GEMINI_MAX_RPM=12

# Visual Providers
PEXELS_API_BASE_URL=https://api.pexels.com/v1
PIXABAY_API_BASE_URL=https://pixabay.com/api
OPENVERSE_API_BASE_URL=https://api.openverse.org/v1
OPENVERSE_CLIENT_ID=
OPENVERSE_CLIENT_SECRET=
UNSPLASH_API_BASE_URL=https://api.unsplash.com
UNSPLASH_ACCESS_KEY=

# Factual Research Providers
WIKIPEDIA_ACTION_API_URL=https://en.wikipedia.org/w/api.php
CROSSREF_API_BASE_URL=https://api.crossref.org/works
NASA_IMAGES_API_BASE_URL=https://images-api.nasa.gov/search
NOAA_API_BASE_URL=https://www.ncei.noaa.gov/access/services/search/v1/data
PUBMED_ESEARCH_URL=https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi
PUBMED_ESUMMARY_URL=https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi
PUBMED_EFETCH_URL=https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi
RESEARCH_USER_AGENT=ReelForgeAI/1.0 (https://reelforge.local; research@reelforge.local)

# Hugging Face Hub (for OpenCLIP weights)
HF_TOKEN=

# Intelligence Engine & Studio Auth
VIDEO_INTELLIGENCE_API_URL=http://127.0.0.1:8001
VIDEO_INTELLIGENCE_API_TOKEN=
STUDIO_AUTH_SECRET=
STUDIO_CLIENT_ID=
STUDIO_CLIENT_TOKEN=

# Live Branding & Outro Switches (auto-reloaded without restart)
BRAND_COPYRIGHT_NAME=
BRAND_INSTAGRAM_HANDLE=
ENABLE_FORCED_OUTRO=true
```

---

## Running Locally

Start both the Next.js Studio (`http://localhost:3000`) and the FastAPI Intelligence Engine (`http://127.0.0.1:8001`):

```bash
npm run dev:all
```

Or run them separately:
```bash
npm run dev      # Next.js frontend & orchestrator (:3000)
npm run dev:ml   # Python FastAPI intelligence engine (:8001)
```

Stop all running studio/ML processes cleanly:
```bash
npm run stop:all
```

---

## Testing & Verification

Run the consolidated verification suite (TypeScript typecheck + Next.js production build + Python Intelligence Engine suites):

```bash
npm run test:all
```

Or run individual checks:
```bash
# TypeScript check + production Next.js build
npx tsc --noEmit && npm run build

# Python Intelligence Engine tests
cd video-intelligence
.venv/bin/python -m pytest -v tests/test_factual_research_and_claims.py tests/test_frozen_p0_p1_invariants.py tests/test_phase1_to_3_adversarial.py
```

> **Note on deployment & benchmark scope:** ReelForge AI is designed for local single-instance deployment (Next.js `:3000` + FastAPI `:8001`). The 30-video `synthetic_renderer_benchmark` in `video-intelligence/evaluation/benchmark_suite.py` validates renderer & QA mechanics using synthetic audio/Canvas fixtures; live narrated production videos are generated through `/api/jobs` and `/api/export-mp4`.
