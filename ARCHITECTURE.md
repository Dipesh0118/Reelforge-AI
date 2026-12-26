# ReelForge AI — Architecture & Design Blueprint

## 1. System Overview
ReelForge AI is an autonomous, self-improving Short-Form Video Generation Studio built for **Instagram Reels** and **YouTube Shorts** (9:16 vertical, 1080×1920, 30/60fps). You paste a raw idea or script, attach optional reference images, and the pipeline generates a high-retention animated video with appealing voiceover, synchronized kinetic captions, visual transitions, timestamped review/fix loops, and real video export.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         NEXT.JS STUDIO FRONTEND                         │
│  Idea/Script + Ref Images │ 9:16 Canvas Video Engine │ Timeline Review  │
│  Token & RL Telemetry     │ Kinetic Captions & SFX   │ MP4/WebM Export  │
└──────────────┬─────────────────────────┬───────────────────────────┬────┘
               │                         │                           │
               ▼                         ▼                           ▼
┌──────────────────────────┐ ┌────────────────────────┐ ┌────────────────┐
│   ORCHESTRATION API      │ │  RL & MEMORY ENGINE    │ │ ASSET / TTS    │
│  /api/generate           │ │  - Video Type Router   │ │  - Gemini API  │
│  /api/patch (surgical)   │◄┤  - Policy Rules (TopK) │ │  - Image Gen   │
│  /api/feedback           │ │  - Mistake Guardrails  │ │  - Voiceover   │
│  - Token Optimizer       │ │  - Bandit Arm Weights  │ │  - Audio Mix   │
└──────────────┬───────────┘ └───────────┬────────────┘ └────────────────┘
               │                         │
               ▼                         ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    PERSISTENT STORE (SQLite / JSON DB)                  │
│  projects | scenes | feedback_comments | learned_rules | bandit_arms    │
│  token_metrics | prompt_cache | reference_assets                        │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Core Pipelines

### A. Token Optimization Engine (`src/lib/token-optimizer.ts`)
To keep Gemini API usage lean while improving quality on every call:
1. **Strict Schema Compression**: Uses Gemini `responseMimeType: "application/json"` with compact typed schemas (`scenes`, `hook`, `vo`, `anim`, `sfx`) instead of verbose prose or markdown wrappers.
2. **Top-K Memory Retrieval (No History Bloat)**: Instead of sending all past videos/chats, retrieves only the **top 6 highest-reward learned rules** and **top 3 anti-patterns (mistakes to avoid)** matching the detected `videoType` (`story`, `explainer`, `listicle`, `product`, `tutorial`, `motivational`).
3. **Surgical Beat Patching (`/api/patch`)**: When you leave a timestamped comment on a mistake (e.g., at `00:04`), only that scene + 1-line neighbor context is sent to Gemini — reducing token consumption by ~70–85% compared to full regeneration.
4. **Content-Hash Prompt & Asset Caching**: Identical `(ideaHash + ruleVersion + refIds)` or unchanged beat TTS/visual prompts hit local cache (`0` extra LLM tokens).
5. **Reference Image Token Budgeting**: Compresses/resizes uploaded reference images (max 768px edge, WebP/JPEG) before sending inline multimodal parts to Gemini, and reuses extracted visual style tokens (`refStyleBrief`) across scenes.

### B. Iterative Reinforcement Learning & Mistake Memory (`src/lib/rl-engine.ts`)
Every generation, rating, export, and timestamped correction feeds a closed-loop learning system:
1. **Video-Type Classification & Contextual Bandit**:
   - Classifies ideas into archetypes (`hook_story`, `fast_listicle`, `visual_explainer`, `product_showcase`, `cinematic_quote`, `myth_buster`).
   - Maintains Thompson-sampling / UCB1-style **style arm scores** per archetype (pacing speed, hook pattern, caption preset, animation energy, voice cadence).
2. **Mistake Extraction & Prevention (`anti_patterns`)**:
   - When you submit a comment like *"00:03 animation is too slow and caption blocks the face"*, Gemini distills a compact rule (`"Keep scene 2 motion >= 1.2x ken-burns; place captions y=76% safe zone"`) with a penalty weight.
   - Future calls for that video type inject these rules into the system instruction so mistakes do not recur.
3. **Reward Signal Update**:
   - Implicit & explicit rewards: Export (`+1.0`), 5-star approval (`+1.0`), Partial Edit (`+0.2`), Comment Fix (`-0.3` on old arm, `+0.6` on patched arm), Regenerate (`-0.7`).
   - Tracks learning curve & quality score trend across generations in the Studio UI.

### C. High-Retention Video & Animation Engine (`src/lib/video-renderer.ts` + Studio Player)
Built specifically to stop the scroll on Instagram Reels & YouTube Shorts:
- **0–3s Hook Lock**: Visual shock / bold kinetic hook title + zoom punch + whoosh SFX cue.
- **Realistic Motion & Reference Integration**:
  - Multi-layer 2.5D compositing: AI-generated / reference-anchored scene image + depth-simulated parallax zoom/pan + vignette + film grain + light leaks + dynamic subject framing.
  - Reference images can be assigned to specific scenes or used as consistent character/product/style anchors across the whole video.
- **Appealing Voiceover + Auto-Ducking**:
  - Multi-provider Voiceover Engine: Supports Gemini/Google TTS & Expressive Web/Local Neural Voice Synthesis with adjustable pace, pitch, energy, and emotion tags (`[excited]`, `[whisper]`, `[dramatic]`), synced down to millisecond word timings.
- **Word-by-Word Kinetic Captions**:
  - Hormozi / Reels-style active word highlighting, pop scale springs, and safe-zone positioning (avoiding Reels/Shorts bottom UI & right-side icon overlays).

### D. Timestamped Review, Fix & Export Flow
1. Pause or click anywhere on the timeline -> type what's wrong (e.g., *"Voice sounds rushed at 00:06, switch visual to Reference #1 with zoom-in"*).
2. Click **Fix Mistake & Learn**:
   - Patches only the targeted beat/layer.
   - Extracts a permanent RL rule + mistake-avoidance entry into SQLite/JSON memory.
   - Re-renders immediately so you can verify.
3. **Export**:
   - **Real-time / Offline Canvas + Audio Mix Recorder** exporting downloadable video (`.webm` / `.mp4` where codec supported) at 1080×1920, plus **SRT captions**, **Voiceover WAV/MP3**, and **Production Script JSON**.
