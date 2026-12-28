#!/usr/bin/env node
/**
 * Post-Milestone Adversarial Integrity Audit (14 cases)
 * Covers:
 * 1-4:  Manual override SHA-256 binding, byte mutation behind same URL -> 409 export block
 * 5-8:  retry_eval race (asset changes mid-eval -> 409 discarded), concurrent retries
 * 9-10: Vision API timeout & malformed/partial evaluator output -> fail-closed
 * 11-12: Cache corruption recovery & concurrent cache writes
 * 13-14: Export blocking on unresolved/deleted scenes vs valid manual override passing Gate 1/1b
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

const require = createRequire(import.meta.url);
const ROOT = process.cwd();

function loadTsModule(relPath) {
  const fullPath = path.resolve(ROOT, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = new Module(fullPath);
  mod.filename = fullPath;
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request === "next/server") {
      return path.join(ROOT, "node_modules", "next", "server.js");
    }
    if (request.startsWith("@/")) {
      const target = path.resolve(ROOT, "src", request.slice(2));
      if (fs.existsSync(`${target}.ts`)) return `${target}.ts`;
      if (fs.existsSync(`${target}.tsx`)) return `${target}.tsx`;
    }
    return origResolve.call(this, request, parent, isMain, options);
  };
  const prevExt = require.extensions[".ts"];
  require.extensions[".ts"] = function (m, filename) {
    const code = fs.readFileSync(filename, "utf8");
    const compiled = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    m._compile(compiled, filename);
  };
  try {
    mod._compile(outputText, fullPath);
  } finally {
    Module._resolveFilename = origResolve;
    if (prevExt) require.extensions[".ts"] = prevExt;
    else delete require.extensions[".ts"];
  }
  return mod.exports;
}

const { NextRequest } = require(path.join(ROOT, "node_modules", "next", "server.js"));
const { SESSION_COOKIE_NAME, signSessionToken } = loadTsModule("src/lib/auth.ts");
const { readDb, writeDb } = loadTsModule("src/lib/storage.ts");
function saveProject(proj) {
  const db = readDb();
  const idx = db.projects.findIndex((p) => p.id === proj.id);
  if (idx >= 0) db.projects[idx] = proj;
  else db.projects.unshift(proj);
  writeDb(db);
}
function deleteProject(id) {
  const db = readDb();
  db.projects = db.projects.filter((p) => p.id !== id);
  writeDb(db);
}
const { computeVisualAssetIdentity } = loadTsModule("src/lib/asset-store.ts");
const {
  evaluateGeneratedKeyframe,
  readApprovedKeyframeCache,
  writeApprovedKeyframeCache,
} = loadTsModule("src/lib/media-generation-router.ts");
const regenRoute = loadTsModule("src/app/api/scene-regenerate/route.ts");
const exportRoute = loadTsModule("src/app/api/export-mp4/route.ts");

const OWNER = "audit_owner_client";
const OTHER = "audit_other_client";
const PROJ_ID = `proj-audit-${Date.now().toString(36)}`;
const VISUALS_DIR = path.join(ROOT, "data", "private_media", "visuals");
const IMG_REL = `/api/media/visuals/${PROJ_ID}_sc1.png`;
const IMG_ABS = path.join(VISUALS_DIR, `${PROJ_ID}_sc1.png`);
const CACHE_TMP = path.join(ROOT, "data", "cache", `audit_cache_${Date.now()}.json`);

const PNG_1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAP5FDvcfRYWgAAAAAElFTkSuQmCC",
  "base64"
);
const PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  "base64"
);

function makeReq(url, body, clientId = OWNER) {
  const token = signSessionToken(clientId);
  return new NextRequest(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost",
      cookie: `${SESSION_COOKIE_NAME}=${token}`,
    },
    body: JSON.stringify(body),
  });
}

function makeBaseProject(overrides = {}) {
  return {
    id: PROJ_ID,
    ownerClientId: OWNER,
    title: "Integrity Audit Project",
    rawScript: "Scene one narration. Scene two narration.",
    topic: "Audit",
    archetype: "visual_explainer",
    platform: "instagram_reels",
    aspectRatio: "9:16",
    totalDurationSec: 8,
    hookScore: 80,
    captionStyle: "neon_cyber",
    captionPosition: "bottom",
    captionSize: "medium",
    voiceover: { mood: "authoritative", speed: 1.0, voiceName: "Test" },
    musicMood: "none",
    musicVolume: 0,
    watermarkText: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    scenes: [
      {
        id: "sc_1",
        index: 0,
        durationSec: 4,
        startSec: 0,
        endSec: 4,
        voiceoverText: "Scene one narration.",
        emphasisWords: ["one"],
        headlineText: "Scene One",
        visualPrompt: "A glowing neural network",
        generatedImageUrl: IMG_REL,
        visualRankingStatus: "rejected",
        approvalStatus: "awaiting_review",
        palette: ["#111", "#222", "#333"],
        animation: "ken_burns_zoom",
        motionIntensity: 0.8,
        transitionIn: "hard_cut",
        sfx: "none",
        particleOverlay: "none",
        wordTimings: [],
      },
      {
        id: "sc_2",
        index: 1,
        durationSec: 4,
        startSec: 4,
        endSec: 8,
        voiceoverText: "Scene two narration.",
        emphasisWords: ["two"],
        headlineText: "Scene Two",
        visualPrompt: "A futuristic lab",
        generatedImageUrl: IMG_REL,
        visualRankingStatus: "ml_approved",
        approvalStatus: "approved",
        palette: ["#111", "#222", "#333"],
        animation: "ken_burns_zoom",
        motionIntensity: 0.8,
        transitionIn: "hard_cut",
        sfx: "none",
        particleOverlay: "none",
        wordTimings: [],
      },
    ],
    ...overrides,
  };
}

const origFetch = globalThis.fetch;

try {
  fs.mkdirSync(VISUALS_DIR, { recursive: true });
  fs.writeFileSync(IMG_ABS, PNG_1);
  saveProject(makeBaseProject());

  // 1. Unauthorized client cannot apply manual_override
  const unauthOvRes = await regenRoute.POST(
    makeReq("http://localhost/api/scene-regenerate", {
      projectId: PROJ_ID,
      sceneId: "sc_1",
      mode: "manual_override",
      overrideReason: "Trying to hijack",
    }, OTHER)
  );
  assert.ok([403, 404].includes(unauthOvRes.status), "Non-owner must be blocked from manual_override");

  // 1b. Approve asset manually (binds SHA-256 assetHash)
  const ovRes = await regenRoute.POST(
    makeReq("http://localhost/api/scene-regenerate", {
      projectId: PROJ_ID,
      sceneId: "sc_1",
      mode: "manual_override",
      overrideReason: "Verified visual fits narration",
    })
  );
  assert.equal(ovRes.status, 200, "Owner manual_override should succeed");
  const ovJson = await ovRes.json();
  const expectedHash1 = crypto.createHash("sha256").update(PNG_1).digest("hex");
  assert.equal(ovJson.project.scenes[0].humanApprovedOverride.assetHash, expectedHash1);
  assert.equal(ovJson.project.scenes[0].humanApprovedOverride.approvedBy, OWNER);

  // 2-4. Mutate bytes on disk while keeping exact same URL -> export MUST reject stale approval (409)
  fs.writeFileSync(IMG_ABS, PNG_2);
  const staleExportRes = await exportRoute.POST(
    makeReq("http://localhost/api/export-mp4", { projectId: PROJ_ID })
  );
  assert.equal(staleExportRes.status, 409, "Export must block when image bytes changed behind same URL");

  // 5-7. Start retry_eval; mutate project scene asset mid-eval -> old eval MUST NOT approve new asset (409)
  fs.writeFileSync(IMG_ABS, PNG_1);
  saveProject(makeBaseProject({
    scenes: makeBaseProject().scenes.map((s) =>
      s.id === "sc_1" ? { ...s, visualRankingStatus: "not_evaluated", approvalStatus: "awaiting_review" } : s
    ),
  }));

  let mutatedMidEval = false;
  globalThis.fetch = async () => {
    if (!mutatedMidEval) {
      mutatedMidEval = true;
      // Simulate concurrent asset replacement before Vision response returns
      fs.writeFileSync(IMG_ABS, PNG_2);
      const latestProj = makeBaseProject({
        scenes: makeBaseProject().scenes.map((s) =>
          s.id === "sc_1" ? { ...s, visualRankingStatus: "not_evaluated", approvalStatus: "awaiting_review" } : s
        ),
      });
      latestProj.revision = 99;
      saveProject(latestProj);
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                subjectMatch: true,
                actionMatch: true,
                visualQuality: true,
                composition: true,
                noTextArtifacts: true,
                approved: true,
                reason: "Looks good",
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const raceEvalRes = await regenRoute.POST(
    makeReq("http://localhost/api/scene-regenerate", {
      projectId: PROJ_ID,
      sceneId: "sc_1",
      mode: "retry_eval",
    })
  );
  assert.equal(raceEvalRes.status, 409, "Stale retry_eval after mid-flight asset change must return 409");

  // 8. Concurrent retry_eval requests -> no corruption, scene 2 untouched
  fs.writeFileSync(IMG_ABS, PNG_1);
  saveProject(makeBaseProject({
    scenes: makeBaseProject().scenes.map((s) =>
      s.id === "sc_1" ? { ...s, visualRankingStatus: "not_evaluated", approvalStatus: "awaiting_review" } : s
    ),
  }));
  const [c1, c2] = await Promise.all([
    regenRoute.POST(makeReq("http://localhost/api/scene-regenerate", { projectId: PROJ_ID, sceneId: "sc_1", mode: "retry_eval" })),
    regenRoute.POST(makeReq("http://localhost/api/scene-regenerate", { projectId: PROJ_ID, sceneId: "sc_1", mode: "retry_eval" })),
  ]);
  assert.ok([c1.status, c2.status].includes(200), "At least one concurrent retry_eval should succeed");
  const okBody = await (c1.status === 200 ? c1 : c2).json();
  assert.equal(okBody.project.scenes[1].voiceoverText, "Scene two narration.", "Other scene narration preserved");
  assert.equal(okBody.project.scenes[0].visualEvaluationMeta.evaluatorVersion, "vision_multidim_v3");

  // 9. Vision API timeout -> fail-closed (evaluated=false, approved=false)
  globalThis.fetch = async () => {
    throw new DOMException("Timed out", "TimeoutError");
  };
  const timeoutEval = await evaluateGeneratedKeyframe(PNG_1, makeBaseProject().scenes[0]);
  assert.equal(timeoutEval.evaluated, false);
  assert.equal(timeoutEval.approved, false);

  // 10. Malformed & partial evaluator response -> fail-closed
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "not-json-at-all" } }] }), { status: 200 });
  const malformedEval = await evaluateGeneratedKeyframe(PNG_1, makeBaseProject().scenes[0]);
  assert.equal(malformedEval.approved, false);

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ subjectMatch: true, approved: true }) } }],
      }),
      { status: 200 }
    );
  const partialEval = await evaluateGeneratedKeyframe(PNG_1, makeBaseProject().scenes[0]);
  assert.equal(partialEval.evaluated, true);
  assert.equal(partialEval.approved, false, "Partial dimensions must fail closed");

  // 11-12. Cache corruption recovery & concurrent cache writes
  fs.mkdirSync(path.dirname(CACHE_TMP), { recursive: true });
  fs.writeFileSync(CACHE_TMP, "{corrupt_json_!@#", "utf-8");
  assert.equal(readApprovedKeyframeCache("k1", CACHE_TMP), null, "Corrupt cache must return null safely");

  const hash1 = computeVisualAssetIdentity(IMG_REL).assetHash;
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      Promise.resolve().then(() =>
        writeApprovedKeyframeCache(
          `k_${idx}`,
          {
            url: IMG_REL,
            provider: "openai_image",
            model: "gpt-image-1",
            promptUsed: "test",
            generationMode: "image_keyframe",
            width: 1024,
            height: 1536,
            evaluatorApproved: true,
            evaluatorReason: "ok",
            contentHash: hash1,
            rights: { commercialAllowed: true, status: "VERIFIED_COMMERCIAL" },
          },
          CACHE_TMP
        )
      )
    )
  );
  const parsedCache = JSON.parse(fs.readFileSync(CACHE_TMP, "utf-8"));
  assert.equal(Object.keys(parsedCache).length, 8, "All 8 concurrent cache writes must persist atomically");
  assert.equal(readApprovedKeyframeCache("k_3", CACHE_TMP)?.cacheHit, true);

  // 13. Export blocks unresolved/deleted scenes
  for (const status of ["not_evaluated", "rejected", "failed"]) {
    saveProject(
      makeBaseProject({
        scenes: makeBaseProject().scenes.map((s) =>
          s.id === "sc_1" ? { ...s, visualRankingStatus: status, approvalStatus: "awaiting_review" } : s
        ),
      })
    );
    const blk = await exportRoute.POST(makeReq("http://localhost/api/export-mp4", { projectId: PROJ_ID }));
    assert.equal(blk.status, 409, `Export must block ${status} scene`);
  }

  // Deleted asset behind URL -> blocked (409)
  fs.unlinkSync(IMG_ABS);
  saveProject(
    makeBaseProject({
      scenes: makeBaseProject().scenes.map((s) =>
        s.id === "sc_1" ? { ...s, visualRankingStatus: "ml_approved", approvalStatus: "approved" } : s
      ),
    })
  );
  const delBlk = await exportRoute.POST(makeReq("http://localhost/api/export-mp4", { projectId: PROJ_ID }));
  assert.equal(delBlk.status, 409, "Export must block deleted local asset");

  // 14. Valid manual override clears Gate 1 & Gate 1b (reaches Gate 2/rendering, not blocked by Gate 1/1b)
  fs.writeFileSync(IMG_ABS, PNG_1);
  saveProject(makeBaseProject());
  const ovOkRes = await regenRoute.POST(
    makeReq("http://localhost/api/scene-regenerate", {
      projectId: PROJ_ID,
      sceneId: "sc_1",
      mode: "manual_override",
      overrideReason: "Creator verified asset",
    })
  );
  assert.equal(ovOkRes.status, 200);
  const expAfterOv = await exportRoute.POST(makeReq("http://localhost/api/export-mp4", { projectId: PROJ_ID }));
  const expBody = await expAfterOv.json();
  assert.equal(Boolean(expBody.blockedByApprovalGate), false, "Valid manual override must clear Gate 1");
  assert.equal(Boolean(expBody.blockedByRejectedVisualGate), false, "Valid manual override must clear Gate 1b");

  console.log("ALL 14 ADVERSARIAL INTEGRITY AUDIT CHECKS PASSED.");
} finally {
  globalThis.fetch = origFetch;
  try {
    deleteProject(PROJ_ID, OWNER);
  } catch {
    // ignore
  }
  for (const f of [IMG_ABS, CACHE_TMP, `${CACHE_TMP}.lock`]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {
      // ignore
    }
  }
}
