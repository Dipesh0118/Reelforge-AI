#!/usr/bin/env node
/**
 * Phase 2 Integration Verification Suite (Stage I)
 * Verifies:
 *  1. ML Intelligence offline fallback (`usedFallback: true`) without blocking Next.js generation
 *  2. Job idempotency deduplication (`POST /api/jobs`)
 *  3. Job cancellation (`PATCH /api/jobs/[jobId]`)
 *  4. Interrupted stale-job recovery (`GET /api/jobs/[jobId]` after > 4m in-flight)
 *  5. FastAPI REGENERATE & HUMAN_REVIEW gate escalation contract
 *  6. Backward-compatibility + `/api/vdpd-review` creator override & clean DB restoration
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const JOBS_DIR = path.join(ROOT, "data", "jobs");
const JOBS_INDEX = path.join(JOBS_DIR, "index.json");
const STUDIO_DB = path.join(ROOT, "data", "studio-db.json");

function loadEnvFromDisk() {
  const out = {};
  for (const fname of [".env.local", ".env"]) {
    const p = path.join(ROOT, fname);
    if (!fs.existsSync(p)) continue;
    for (const raw of fs.readFileSync(p, "utf-8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return out;
}

const diskEnv = loadEnvFromDisk();
const NEXT_URL = process.env.TEST_NEXT_URL || "http://127.0.0.1:3010";
const ML_URL = process.env.TEST_ML_URL || diskEnv.VIDEO_INTELLIGENCE_API_URL || "http://127.0.0.1:8001";
const ML_TOKEN = process.env.VIDEO_INTELLIGENCE_API_TOKEN || diskEnv.VIDEO_INTELLIGENCE_API_TOKEN;
const CLIENT_ID = process.env.STUDIO_CLIENT_ID || diskEnv.STUDIO_CLIENT_ID;
const CLIENT_TOKEN = process.env.STUDIO_CLIENT_TOKEN || diskEnv.STUDIO_CLIENT_TOKEN;

if (!ML_TOKEN || !CLIENT_ID || !CLIENT_TOKEN) {
  throw new Error(
    "Missing required credentials in env/.env.local (VIDEO_INTELLIGENCE_API_TOKEN, STUDIO_CLIENT_ID, STUDIO_CLIENT_TOKEN). Run scripts/generate-client-credentials.mjs --write-env."
  );
}

const AUTH_HEADERS = {
  "X-Client-Id": CLIENT_ID,
  "X-Client-Token": CLIENT_TOKEN,
};
const ML_AUTH_HEADERS = {
  "X-Intelligence-Token": ML_TOKEN,
  "X-Client-Id": CLIENT_ID,
  "X-Client-Token": CLIENT_TOKEN,
};

const createdProjectIds = [];
const createdJobIds = [];

async function jsonFetch(url, options = {}) {
  const sendAuth = options.skipAuth ? {} : options.mlAuth ? ML_AUTH_HEADERS : AUTH_HEADERS;
  const res = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...sendAuth,
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, data };
}

function cleanupArtifacts() {
  const projectsDir = path.join(ROOT, "data", "projects");
  for (const pid of createdProjectIds) {
    const pFile = path.join(projectsDir, `${pid}.json`);
    if (fs.existsSync(pFile)) fs.unlinkSync(pFile);
  }
  const pIdx = path.join(projectsDir, "index.json");
  if (createdProjectIds.length > 0 && fs.existsSync(pIdx)) {
    try {
      const idx = JSON.parse(fs.readFileSync(pIdx, "utf-8"));
      if (Array.isArray(idx)) {
        fs.writeFileSync(
          pIdx,
          JSON.stringify(idx.filter((e) => !createdProjectIds.includes(e.id)), null, 2)
        );
      }
    } catch {
      // ignore
    }
  }

  for (const jid of createdJobIds) {
    const jf = path.join(JOBS_DIR, `${jid}.json`);
    if (fs.existsSync(jf)) fs.unlinkSync(jf);
  }
  const sqlitePath = path.join(ROOT, "data", "reelforge.db");
  if (createdJobIds.length > 0 && fs.existsSync(sqlitePath)) {
    try {
      const idsSql = createdJobIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");
      execFileSync("/usr/bin/sqlite3", [sqlitePath, `DELETE FROM jobs WHERE job_id IN (${idsSql});`]);
    } catch {
      // ignore
    }
  }
}

async function run() {
  try {
    // 0. Fail-closed 401 checks (unauthenticated + wrong client token must throw 401)
    console.log("[0/6] Verifying fail-closed 401 auth on Next.js endpoints...");
    const noAuth = await jsonFetch(`${NEXT_URL}/api/jobs`, { skipAuth: true });
    assert.equal(noAuth.status, 401, "Expected 401 when X-Client-Id / X-Client-Token missing");
    const badAuth = await jsonFetch(`${NEXT_URL}/api/jobs`, {
      skipAuth: true,
      headers: { "X-Client-Id": CLIENT_ID, "X-Client-Token": "wrong-invalid-token-value" },
    });
    assert.equal(badAuth.status, 401, "Expected 401 when X-Client-Token is invalid");
    const badLogin = await jsonFetch(`${NEXT_URL}/api/auth/login`, {
      skipAuth: true,
      method: "POST",
      body: JSON.stringify({ clientId: CLIENT_ID, clientToken: "wrong-invalid-token-value" }),
    });
    assert.equal(badLogin.status, 401);

    // 1. Offline / unreachable ML fallback check
    console.log("[1/6] Checking /api/intelligence-status reporting...");
    const statusRes = await jsonFetch(`${NEXT_URL}/api/intelligence-status`);
    assert.equal(statusRes.status, 200);
    assert.ok(statusRes.data.mlHealth && typeof statusRes.data.mlHealth.reachable === "boolean");
    assert.ok(Array.isArray(statusRes.data.recentJobs));
    if (process.env.EXPECT_ML_OFFLINE === "1") {
      assert.equal(statusRes.data.mlHealth.reachable, false, "Expected ML to appear offline in fallback phase");
    } else if (process.env.TEST_ML_LIVE === "1") {
      assert.equal(statusRes.data.mlHealth.reachable, true, "Expected ML to appear reachable in live phase");
    }

    // 2. Stale interrupted job recovery (> 4 min old in-flight job)
    console.log("[2/6] Verifying stale interrupted job detection...");
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    const staleId = `job-test-stale-${Date.now().toString(36)}`;
    createdJobIds.push(staleId);
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    fs.writeFileSync(
      path.join(JOBS_DIR, `${staleId}.json`),
      JSON.stringify(
        {
          jobId: staleId,
          idempotencyKey: `idem-${staleId}`,
          status: "EVALUATING",
          progressPercent: 72,
          currentStep: "Evaluating scene visuals",
          requestPayload: { title: "Stale test", platform: "instagram_reels", scriptMode: "auto_expand" },
          usedFallback: false,
          warnings: [],
          executionLogs: [],
          createdAt: tenMinAgo,
          updatedAt: tenMinAgo,
        },
        null,
        2
      )
    );
    const staleGet = await jsonFetch(`${NEXT_URL}/api/jobs/${staleId}`);
    assert.equal(staleGet.status, 200);
    assert.equal(staleGet.data.job.status, "INTERRUPTED");
    assert.equal(staleGet.data.job.currentStep, "Interrupted (recoverable)");

    // 3. Job idempotency deduplication & cancellation
    console.log("[3/6] Verifying duplicate job deduplication and PATCH cancel...");
    const payload = {
      ideaOrScript: `Why sleep resets memory ${Date.now()}`,
      scriptMode: "auto_expand",
      platform: "instagram_reels",
    };
    const first = await jsonFetch(`${NEXT_URL}/api/jobs`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    assert.equal(first.status, 202);
    const jobId = first.data.job.jobId;
    createdJobIds.push(jobId);
    assert.equal(first.data.deduplicated, false);

    const dup = await jsonFetch(`${NEXT_URL}/api/jobs`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    assert.equal(dup.status, 200);
    assert.equal(dup.data.deduplicated, true);
    assert.equal(dup.data.job.jobId, jobId);

    const cancelRes = await jsonFetch(`${NEXT_URL}/api/jobs/${jobId}`, {
      method: "PATCH",
      body: JSON.stringify({ action: "cancel" }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.job.status, "CANCELLED");

    // Poll briefly until any background work settles and track projectId for cleanup
    await new Promise((r) => setTimeout(r, 1200));
    const settled = await jsonFetch(`${NEXT_URL}/api/jobs/${jobId}`);
    if (settled.data.job?.projectId) {
      createdProjectIds.push(settled.data.job.projectId);
    }

    // 4. Full Next.js generation via POST /api/jobs (offline fallback OR live ML)
    if (process.env.EXPECT_ML_OFFLINE === "1" || process.env.TEST_ML_LIVE === "1") {
      const modeLabel = process.env.EXPECT_ML_OFFLINE === "1" ? "offline fallback (usedFallback=true)" : "live ML orchestration (usedFallback=false)";
      console.log(`[4/6] Verifying full Next.js generation in ${modeLabel} mode...`);
      const testScript = `# THREE OCEAN SECRETS\n\n## SCENE 1 — THE HOOK\n**Time:** 0:00-0:04\n**Voiceover:**\n"Sunlight vanishes completely two hundred meters below the ocean surface."\n**On-screen text:** TWILIGHT ZONE\n\n## SCENE 2 — THE GLOW\n**Time:** 0:04-0:08\n**Voiceover:**\n"Deep-sea fish invent their own bioluminescent light to hunt in darkness."\n**On-screen text:** LIVING LIGHT`;
      const offRes = await jsonFetch(`${NEXT_URL}/api/jobs`, {
        method: "POST",
        body: JSON.stringify({
          ideaOrScript: testScript,
          scriptMode: "keep_exact_script",
          platform: "instagram_reels",
          forceFresh: true,
        }),
      });
      assert.equal(offRes.status, 202);
      const runJobId = offRes.data.job.jobId;
      createdJobIds.push(runJobId);

      let finalJob = offRes.data.job;
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const poll = await jsonFetch(`${NEXT_URL}/api/jobs/${runJobId}`);
        finalJob = poll.data.job;
        if (["COMPLETED", "AWAITING_REVIEW", "FAILED", "CANCELLED"].includes(finalJob.status)) break;
      }
      if (finalJob.projectId) createdProjectIds.push(finalJob.projectId);
      if (process.env.EXPECT_ML_OFFLINE === "1") {
        assert.equal(finalJob.status, "COMPLETED", `Expected COMPLETED job, got ${finalJob.status}: ${finalJob.error} (step=${finalJob.currentStep})`);
        assert.equal(finalJob.usedFallback, true, "Expected usedFallback=true when ML service is unreachable");
        assert.ok((finalJob.warnings || []).length >= 1, "Expected explicit fallback warning");
      } else {
        assert.ok(
          ["COMPLETED", "AWAITING_REVIEW"].includes(finalJob.status),
          `Expected COMPLETED or AWAITING_REVIEW job, got ${finalJob.status}: ${finalJob.error} (step=${finalJob.currentStep})`
        );
        assert.equal(finalJob.usedFallback, false, `Expected usedFallback=false with live ML, fallbackReason=${finalJob.fallbackReason}`);
        assert.ok(finalJob.modelVersion && finalJob.modelVersion.startsWith("v1."), `Unexpected modelVersion: ${finalJob.modelVersion}`);
        console.log(`      Live E2E OK -> jobId=${runJobId}, status=${finalJob.status}, projectId=${finalJob.projectId}, modelVersion=${finalJob.modelVersion}`);
      }
    } else {
      console.log("[4/6] Skipping generation run");
    }

    // 5. FastAPI REGENERATE vs HUMAN_REVIEW escalation & fail-closed 401 + rank-candidates (when TEST_ML_LIVE=1)
    if (process.env.TEST_ML_LIVE === "1") {
      console.log("[5/6] Verifying FastAPI 401 auth, rank-candidates, and REGENERATE -> HUMAN_REVIEW...");
      const mlBase = ML_URL.replace(/\/+$/, "");

      const mlNoAuth = await jsonFetch(`${mlBase}/api/v1/rank-candidates`, {
        skipAuth: true,
        method: "POST",
        body: JSON.stringify({ narration: "test", candidates: [{ candidate_id: "c1", description: "test" }] }),
      });
      assert.equal(mlNoAuth.status, 401, "Expected 401 from FastAPI without valid tokens");

      const rankRes = await jsonFetch(`${mlBase}/api/v1/rank-candidates`, {
        mlAuth: true,
        method: "POST",
        body: JSON.stringify({
          narration: "Glowing human brain neural pathways inside skull",
          must_have: ["brain", "neural"],
          candidates: [
            { candidate_id: "c_bad", description: "empty coffee cup on table" },
            { candidate_id: "c_good", description: "3d glowing human brain neural pathways bright studio 9:16" },
          ],
        }),
      });
      assert.equal(rankRes.status, 200);
      assert.equal(rankRes.data.selected_candidate, "c_good");

      const evalBody = (reqId, assetId, attemptNumber) => ({
        contract_version: "2.0",
        request_id: reqId,
        operation: "EVALUATE_SCENE",
        project_id: "proj_test_regen",
        scene_id: "scene_001",
        attempt_number: attemptNumber,
        max_attempts: 2,
        script_context: {
          narration: "Your brain predicts every move.",
          visual_intent: "Glowing human brain neural pathways",
        },
        generated_asset: {
          asset_id: assetId,
          asset_type: "image",
          storage_uri: "",
          description: "unrelated blank white wall",
          width: 320,
          height: 240,
          duration_seconds: 4,
          motion_preset: "ken_burns_zoom",
          motion_intensity: 1.0,
          on_screen_text: "",
          word_timings: [],
        },
        expected: {
          required_subjects: ["brain"],
          required_actions: [],
          must_not_have: ["watermark"],
          contains_factual_claim: false,
          previous_scene: null,
        },
      });

      const regenAttempt1 = await jsonFetch(`${mlBase}/api/v1/orchestrate/evaluate-scene`, {
        mlAuth: true,
        method: "POST",
        body: JSON.stringify(evalBody("req_test_regen_1", "asset_bad_1", 1)),
      });
      assert.equal(regenAttempt1.status, 200);
      assert.equal(regenAttempt1.data.decision.op, "REGENERATE");
      assert.equal(regenAttempt1.data.decision.approved, false);

      const regenAttempt2 = await jsonFetch(`${mlBase}/api/v1/orchestrate/evaluate-scene`, {
        mlAuth: true,
        method: "POST",
        body: JSON.stringify(evalBody("req_test_regen_2", "asset_bad_2", 2)),
      });
      assert.equal(regenAttempt2.status, 200);
      assert.equal(regenAttempt2.data.decision.op, "HUMAN_REVIEW");
      assert.equal(regenAttempt2.data.decision.requires_human_review, true);
    } else {
      console.log("[5/6] Skipping FastAPI live REGENERATE check (TEST_ML_LIVE != 1)");
    }

    // 6. Backward compatibility + /api/vdpd-review + /api/director-chat check on a legacy-shaped project
    console.log("[6/6] Verifying backward-compatible legacy project + /api/vdpd-review...");
    const projectsDir = path.join(ROOT, "data", "projects");
    const pIdxPath = path.join(projectsDir, "index.json");
    fs.mkdirSync(projectsDir, { recursive: true });
    const legacyProjectId = `proj-legacy-test-${Date.now().toString(36)}`;
    createdProjectIds.push(legacyProjectId);
    const nowIso = new Date().toISOString();
    const legacyProject = {
      id: legacyProjectId,
      createdAt: nowIso,
      updatedAt: nowIso,
      title: "Legacy Schema Test",
      ideaOrScript: "Legacy test",
      scriptMode: "auto_expand",
      instructions: "",
      platform: "instagram_reels",
      targetAudience: "General",
      archetype: "hook_story",
      captionStyle: "bold_highlighter",
      captionPosition: "lower_safe",
      captionSize: "medium",
      voiceover: {
        mood: "storyteller",
        speed: 1.0,
        pitch: 1.0,
        voiceName: "Daniel",
        provider: "edge_neural_tts",
      },
      totalDurationSec: 4,
      hookScore: 80,
      appliedRuleIds: [],
      armId: "arm-rapid-curiosity",
      exportedCount: 0,
      tokenMetrics: {
        promptTokens: 0,
        outputTokens: 0,
        cachedTokensSaved: 0,
        fullRegenBaselineTokens: 0,
        savingsPercent: 0,
        latencyMs: 10,
        cacheHit: false,
        mode: "full_generate",
      },
      referenceImages: [],
      scenes: [
        {
          id: "legacy-scene-1",
          index: 0,
          beatType: "hook",
          durationSec: 4,
          startSec: 0,
          endSec: 4,
          voiceoverText: "Legacy scene narration.",
          emphasisWords: ["Legacy"],
          headlineText: "LEGACY SCENE",
          subLabel: "01 • HOOK",
          animationNotes: ["Slow push"],
          visualPrompt: "Minimal studio backdrop",
          generatedImageUrl: null,
          palette: { bgFrom: "#0f172a", bgTo: "#1e293b", accent: "#38bdf8", text: "#ffffff" },
          animation: "ken_burns_zoom",
          motionIntensity: 1.0,
          transitionIn: "hard_cut",
          sfx: "whoosh",
          particleOverlay: "none",
          wordTimings: [],
        },
      ],
    };
    fs.writeFileSync(path.join(projectsDir, `${legacyProjectId}.json`), JSON.stringify(legacyProject, null, 2));
    const existingIdx = fs.existsSync(pIdxPath) ? JSON.parse(fs.readFileSync(pIdxPath, "utf-8")) : [];
    fs.writeFileSync(
      pIdxPath,
      JSON.stringify(
        [
          {
            id: legacyProjectId,
            title: legacyProject.title,
            archetype: legacyProject.archetype,
            totalDurationSec: 4,
            hookScore: 80,
            updatedAt: nowIso,
          },
          ...(Array.isArray(existingIdx) ? existingIdx : []),
        ],
        null,
        2
      )
    );

    const reviewRes = await jsonFetch(`${NEXT_URL}/api/vdpd-review`, {
      method: "POST",
      body: JSON.stringify({
        projectId: legacyProjectId,
        sceneId: "legacy-scene-1",
        decision: "approve",
        humanRelevance: 5,
        humanAesthetic: 4,
        humanClarity: 5,
      }),
    });
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.data.scene.approvalStatus, "approved");

    const chatRes = await jsonFetch(`${NEXT_URL}/api/director-chat`, {
      method: "POST",
      body: JSON.stringify({
        projectId: legacyProjectId,
        message: "Make animation ken burns and avoid logo overlays",
        pins: [{ id: "p1", number: 1, timestampSec: 1.0, x: 50, y: 50, sceneId: "legacy-scene-1", sceneIndex: 0 }],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.data.videoUpdated, true);
    if (process.env.TEST_ML_LIVE === "1") {
      assert.ok(chatRes.data.mlVdpdSyncedCount >= 1, "Expected Director Chat feedback synced to ML VDPD");
    }

    console.log("ALL PHASE 2 NEXT.JS INTEGRATION CHECKS PASSED.");
  } finally {
    cleanupArtifacts();
  }
}

run().catch((err) => {
  console.error("PHASE 2 INTEGRATION CHECK FAILED:", err);
  process.exit(1);
});
