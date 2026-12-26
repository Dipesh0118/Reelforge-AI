# Phase 2 Integration Audit — ReelForge AI ↔ AI Video Intelligence Engine

> **Inspection Basis:** Direct repository inspection of `src/`, `package.json`, `.env.local`, `data/`, and `video-intelligence/` on `Apple M1 (16 GB RAM, arm64)`.

---

## 1. Current Next.js Architecture
- **Framework & Router:** Next.js `15.5.29` (App Router under `src/app/`), React `19`, TypeScript `5.7.2`, Tailwind CSS `3.4.17`.
- **Authentication:** None currently present (local single-studio workflow; service-to-service auth token needed when talking to the FastAPI ML service).
- **UI Structure (`src/app/page.tsx` + `src/components/`):**
  - Left column ([src/app/page.tsx](file:///Users/dipeshbhattarai/Downloads/AI%20VEDIO%20GENERATOR/src/app/page.tsx)): Script / Topic input (`auto_expand` or `keep_exact_script`), Suggest Ideas drawer, Voice Mood & Speed, Caption Style, Reference Image uploader (client-side JPEG compression to data URLs), Recent Videos list with project ID copy.
  - Center column ([src/components/VideoStudioPlayer.tsx](file:///Users/dipeshbhattarai/Downloads/AI%20VEDIO%20GENERATOR/src/components/VideoStudioPlayer.tsx)): HTML5 9:16 canvas renderer (`renderFrameAtTime` in `src/lib/canvas-renderer.ts` + `scene-illustrator.ts`), Web Audio API multi-scene voice + procedural SFX/music bus (`src/lib/audio-mixer.ts`), client-side `MediaRecorder` WebM export + `.srt` subtitle export, pause-and-click Frame Pin dropping (`FramePin`).
  - Right column ([src/components/DirectorChatPanel.tsx](file:///Users/dipeshbhattarai/Downloads/AI%20VEDIO%20GENERATOR/src/components/DirectorChatPanel.tsx)): Multi-pin natural-language video critique, quick fixes, and RL memory feedback via `/api/director-chat`.

---

## 2. Existing Generation Workflow & Providers
| Stage | Current Files | Current Providers / Execution |
| :--- | :--- | :--- |
| Script Submit Entry | `src/app/page.tsx` (`handleGenerate`) → `POST /api/generate` | Synchronous HTTP request holding open until audio + visuals finish |
| Classification & RL | `src/lib/rl-engine.ts`, `src/lib/token-optimizer.ts` | UCB1 Bandit arm selection + Top-K learned rules |
| Script Parsing & LLM | `src/lib/script-parser.ts`, `src/lib/gemini-client.ts`, `src/lib/gemini-cache.ts`, `src/lib/keyword-parser-cache.ts`, `src/lib/script-self-heal.ts` | Markdown parser + batched Gemini Flash API + disk caches (`data/cache/*.json`) |
| Voice Generation | `src/lib/voiceover-engine.ts` | `python3 -m edge_tts` neural voices (fallback macOS `say`) -> `public/generated/audio/*.wav` |
| Stock / Visual Sourcing | `src/lib/visual-fetcher.ts`, `src/lib/scene-illustrator.ts` | Pexels / Pixabay (unconfigured keys) → Openverse OAuth2 (`flickr,stocksnap,...`) → Unsplash Demo (`max 2/video`) → Canvas 2D animated motifs |
| Scene Editing / Chat | `src/app/api/director-chat/route.ts`, `src/app/api/patch/route.ts` | Gemini Flash + local semantic fallback; updates project JSON + appends to RL memory & audit |
| Storage & Audit | `src/lib/storage.ts`, `src/lib/audit.ts` | JSON files in `data/projects/<id>.json`, `data/memory.json`, `data/audits/<id>.json`, binary assets in `public/generated/` |

---

## 3. Target Integration Points (Stage B–J)
1. **ML Service Upgrade (`video-intelligence/api/` + `decision_engine/`):**
   - Expose versioned operation-based endpoints (`ANALYZE_SCRIPT`, `PLAN_SCENE`, `EVALUATE_SCENE`, `EVALUATE_VIDEO`, `REGENERATE`, `REPAIR_ASSET`, `HUMAN_REVIEW`, `APPROVE_SCENE`, `RENDER_VIDEO`, etc.) alongside existing Phase 1 routes.
   - Add service auth header (`X-Intelligence-Token`) and asset reading via explicit `storage_uri` / HTTP URL / byte payload so FastAPI never assumes shared filesystem blindly.
   - Keep low-accuracy `M4`/`M5` in advisory mode alongside semantic heuristics/Grounding/CLIP until expanded human labels validate promotion.
2. **Server-Side ML Client (`src/lib/intelligence-client.ts`):**
   - Configurable private server env `VIDEO_INTELLIGENCE_API_URL` (default `http://127.0.0.1:8001`) + `VIDEO_INTELLIGENCE_API_TOKEN` (never `NEXT_PUBLIC_*`).
   - Zod/TypeScript runtime validation, timeouts, bounded retries, request IDs, structured execution logs, and health-check fallback reporting (`modelVersion`, `usedFallback`, `fallbackReason`).
3. **Central Video Orchestrator (`src/lib/video-orchestrator.ts`) & Prompt Builder (`src/lib/prompt-builder.ts`):**
   - Orchestrator consumes ML decisions (`SEARCH_ASSET`, `GENERATE_IMAGE`, `GENERATE_VIDEO`, `REUSE_REFERENCE`, `REGENERATE`, `REPAIR_ASSET`, `HUMAN_REVIEW`, `APPROVE_SCENE`, `RENDER_VIDEO`) and executes them using `visual-fetcher.ts`, Gemini/Canvas providers, and `voiceover-engine.ts`.
   - Prompt builder maintains global style consistency, camera/angle variation, character continuity, and negative prompts.
4. **Asset Evaluation Loop & Persistent Async Jobs (`src/lib/job-manager.ts` + `/api/jobs`):**
   - Replace long-blocking single-request generation with persistent disk-backed jobs (`PENDING`, `ANALYZING`, `PLANNING`, `GENERATING`, `EVALUATING`, `REGENERATING`, `AWAITING_REVIEW`, `APPROVED`, `RENDERING`, `COMPLETED`, `FAILED`, `CANCELLED`) stored in `data/jobs/<jobId>.json` with idempotency keys, max regeneration caps, and recovery on restart.
   - Evaluates each generated scene asset via `EVALUATE_SCENE`, executes targeted `REGENERATE` / `REPAIR_ASSET` up to configurable max retries, and pauses scenes needing `HUMAN_REVIEW` before rendering.
5. **Asset Registry & Execution Audit (`src/lib/asset-store.ts`, `src/types/studio.ts`):**
   - Persistent per-asset metadata (`assetId`, `projectId`, `sceneId`, `assetType`, `provider`, `storageUri`, `prompt`, `modelVersion`, `evaluation`, `approvalStatus`, `attemptHistory`) and scene-level `decisionAudit` + `mlPlan`.
6. **Human-in-the-Loop UI & VDPD Feedback (`src/components/SceneReviewDrawer.tsx`, `/api/vdpd-review`):**
   - Displays narration, generated visual, ML recommendation, 12-dimension evaluation scores, failed quality gates, alternative candidates, and regeneration history.
   - Lets the creator Approve, Reject (with structured rejection reasons), Swap Candidate, Edit Prompt/Category, or Regenerate — sending verified human labels directly to FastAPI `POST /api/v1/feedback` (`VDPD`).
7. **Renderer Integrity (`src/lib/canvas-renderer.ts` & `src/components/VideoStudioPlayer.tsx`):**
   - Respects approved visual decisions/manifest (`approvedForRender` gate badge/check; only exports verified approved scenes when in orchestrated mode while preserving full backward compatibility for existing projects and manual generation fallback).

---

## 4. Risks & Backward-Compatibility Safeguards
- **ML Service Down / Timeout (`127.0.0.1:8001` unreachable):** Next.js `/api/generate` and `/api/jobs` must stay usable via explicit manual fallback (clearly labeled `mlFallbackUsed: true`, never misrepresenting fallback as ML predictions).
- **Existing Projects (`data/projects/*.json`):** All new project/scene fields (`intelligenceMeta`, `mlDecision`, `assetRecord`, `approvalStatus`, `jobId`) must be optional on `VideoProject` / `VideoScene` so older projects (`proj-mxniy4xa`, `proj-mxnjtdfp`, etc.) load and play cleanly without migration errors.
- **16 GB Apple Silicon RAM Limit:** Keep FastAPI ML engine on port `8001` cleanly separate from Next.js on `3000`, enforce `AdapterCoordinator` single-VLM limit, and never auto-spawn duplicate Python ML processes per request.
