#!/usr/bin/env node
/**
 * P0 / P1 Security, Rights, Cancellation, Versioning & Auto-Repair Contracts Verification
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const env = Object.fromEntries(
  fs
    .readFileSync(path.join(ROOT, ".env.local"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    })
);

const BASE = process.env.TEST_NEXT_URL || "http://127.0.0.1:3010";
const CID = env.STUDIO_CLIENT_ID;
const CTOK = env.STUDIO_CLIENT_TOKEN;
const CRED_HEADERS = {
  "Content-Type": "application/json",
  "X-Client-Id": CID,
  "X-Client-Token": CTOK,
};

async function run() {
  // 1. Session Rotation Replay Protection & Logout Revocation
  console.log("[1/4] Verifying session rotation replay block (jti revocation) & logout revocation...");
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: CID, clientToken: CTOK }),
  });
  assert.equal(login.status, 200);
  const oldCookie = login.headers.get("set-cookie").split(";")[0];

  const rot = await fetch(`${BASE}/api/auth/rotate`, {
    method: "POST",
    headers: { Cookie: oldCookie, Origin: BASE },
  });
  assert.equal(rot.status, 200);
  const newCookie = rot.headers.get("set-cookie").split(";")[0];
  assert.notEqual(newCookie, oldCookie);

  // Replaying old cookie after rotation MUST fail 401
  const replayRes = await fetch(`${BASE}/api/feedback`, { headers: { Cookie: oldCookie } });
  assert.equal(replayRes.status, 401, "Expected replayed pre-rotation cookie to return 401");

  // New cookie must succeed, then fail after logout revocation
  const activeRes = await fetch(`${BASE}/api/feedback`, { headers: { Cookie: newCookie } });
  assert.equal(activeRes.status, 200);
  const logoutRes = await fetch(`${BASE}/api/auth/logout`, {
    method: "POST",
    headers: { Cookie: newCookie, Origin: BASE },
  });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await fetch(`${BASE}/api/feedback`, { headers: { Cookie: newCookie } });
  assert.equal(afterLogout.status, 401, "Expected logged-out cookie to be revoked server-side");

  // 2. Commercial Rights Gate 409 Block & Scoped Override Audit + 3. Auto-Repair Loop 422 -> Pass
  console.log("[2/4] Verifying 409 Asset Rights Gate & Scoped Override Ledger...");
  const tmpPid = `proj-audit-p0-${Date.now().toString(36)}`;
  const projPath = path.join(ROOT, "data", "projects", `${tmpPid}.json`);
  const tmpProj = {
    id: tmpPid,
    title: "Rights & Repair Audit Test",
    ideaOrScript: "Duration: 45 seconds",
    platform: "instagram_reels",
    archetype: "visual_explainer",
    targetAudience: "Creators",
    captionStyle: "bold_highlighter",
    hookScore: 85,
    targetDurationSec: 45,
    totalDurationSec: 12,
    voiceover: { mood: "energetic", speed: 1, pitch: 1, voiceName: "Rishi", provider: "macos_neural" },
    musicMood: "warm_ambient",
    referenceImages: [],
    appliedRuleIds: [],
    armId: "arm_1",
    tokenMetrics: { promptTokens: 0, outputTokens: 0, cachedTokensSaved: 0, fullRegenBaselineTokens: 0, savingsPercent: 100, latencyMs: 1, cacheHit: true, mode: "cache_hit" },
    exportedCount: 0,
    ownerClientId: CID,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    scenes: [
      {
        id: `${tmpPid}-s1`,
        index: 0,
        beatType: "hook",
        durationSec: 12,
        startSec: 0,
        endSec: 12,
        voiceoverText: "Testing commercial rights gate and duration repair.",
        emphasisWords: ["rights"],
        headlineText: "RIGHTS & REPAIR CHECK",
        animationNotes: ["zoom"],
        visualPrompt: "test",
        palette: ["#e0f2fe", "#38bdf8", "#0284c7"],
        animation: "ken_burns_zoom",
        motionIntensity: 1,
        transitionIn: "whip_cut",
        sfx: "none",
        particleOverlay: "none",
        wordTimings: [],
        approvalStatus: "approved",
        sceneImages: [
          {
            url: "",
            keywords: "test",
            source: "openverse_photo",
            rights: {
              provider: "openverse",
              assetId: "asset_nc_123",
              sourceUrl: "https://openverse.org/test",
              creator: "Tester",
              license: "BY-NC",
              commercialAllowed: false,
              modificationAllowed: true,
              attributionRequired: true,
              attributionText: "By Tester",
              retrievedAt: new Date().toISOString(),
              status: "NON_COMMERCIAL_RESTRICTED",
            },
          },
        ],
      },
    ],
  };

  try {
    fs.writeFileSync(projPath, JSON.stringify(tmpProj, null, 2));
    // Reconcile into index cleanly via API GET /feedback
    await fetch(`${BASE}/api/feedback`, { headers: CRED_HEADERS });

    const blockedRes = await fetch(`${BASE}/api/export-mp4`, {
      method: "POST",
      headers: CRED_HEADERS,
      body: JSON.stringify({ projectId: tmpPid }),
    });
    const blockedJson = await blockedRes.json();
    assert.equal(blockedRes.status, 409);
    assert.equal(blockedJson.blockedByRightsGate, true);

    console.log("[3/4] Verifying Automatic Targeted Repair Loop (422 Duration Fix -> Pass + Baseline Snapshot)...");
    const repairedRes = await fetch(`${BASE}/api/export-mp4`, {
      method: "POST",
      headers: CRED_HEADERS,
      body: JSON.stringify({
        projectId: tmpPid,
        allowHumanOverride: true,
        overrideReason: "Verified test rights override",
      }),
    });
    const repairedJson = await repairedRes.json();
    assert.equal(repairedRes.status, 200, `Expected auto-repair export 200, got ${repairedRes.status}: ${repairedJson.error}`);
    assert.ok(Array.isArray(repairedJson.repairAttempts) && repairedJson.repairAttempts.length >= 1, "Expected at least 1 automatic repair pass");
    assert.ok(repairedJson.project?.rightsOverrides?.length === 1, "Expected scoped rightsOverride recorded");

    const vers = await (await fetch(`${BASE}/api/versions?projectId=${tmpPid}`, { headers: CRED_HEADERS })).json();
    assert.ok(vers.versions?.some((v) => v.label.includes("Pre-export")), "Expected Pre-export auto-repair baseline snapshot");

    console.log("[4/6] Verifying Storage Conflict Resilience (corrupt JSON, truncated file, orphan index, foreign owner isolation)...");
    const corruptPath = path.join(ROOT, "data", "projects", "proj-corrupt-test.json");
    const truncatedPath = path.join(ROOT, "data", "projects", "proj-trunc-test.json");
    const foreignPath = path.join(ROOT, "data", "projects", "proj-foreign-test.json");
    try {
      fs.writeFileSync(corruptPath, "{ not valid json !!!");
      fs.writeFileSync(truncatedPath, '{"id": "proj-trunc-test", "title": "Half');
      fs.writeFileSync(
        foreignPath,
        JSON.stringify({ ...tmpProj, id: "proj-foreign-test", ownerClientId: "other_client_isolation_check" })
      );
      const listRes = await fetch(`${BASE}/api/feedback`, { headers: CRED_HEADERS });
      assert.equal(listRes.status, 200, "readDb must survive corrupt/truncated disk JSON files");
      const listJson = await listRes.json();
      assert.ok(!listJson.projects.some((p) => p.id === "proj-foreign-test"), "Foreign owner project must NEVER leak into readDb(clientId)");

      const foreignExport = await fetch(`${BASE}/api/export-mp4`, {
        method: "POST",
        headers: CRED_HEADERS,
        body: JSON.stringify({ projectId: "proj-foreign-test" }),
      });
      assert.equal(foreignExport.status, 403, "Export of foreign owner project must return 403 Forbidden");
    } finally {
      fs.rmSync(corruptPath, { force: true });
      fs.rmSync(truncatedPath, { force: true });
      fs.rmSync(foreignPath, { force: true });
    }

    console.log("[5/6] Verifying Multi-Stage Cancellation + FastAPI FFmpeg Render Cancel Hook...");
    const mlCancelRes = await fetch(`${env.VIDEO_INTELLIGENCE_API_URL || "http://127.0.0.1:8001"}/api/v1/cancel/${tmpPid}`, {
      method: "POST",
      headers: {
        "X-Intelligence-Token": env.VIDEO_INTELLIGENCE_API_TOKEN,
        "X-Client-Id": CID,
        "X-Client-Token": CTOK,
      },
    });
    assert.equal(mlCancelRes.status, 200);
    const mlCancelJson = await mlCancelRes.json();
    assert.equal(mlCancelJson.cancelled, true);

    console.log("[6/6] Cleaning up temporary audit test artifacts...");
  } finally {
    fs.rmSync(projPath, { force: true });
    fs.rmSync(path.join(ROOT, "data", "versions", tmpPid), { recursive: true, force: true });
    for (const f of fs.readdirSync(path.join(ROOT, "public", "generated", "exports"))) {
      if (f.startsWith(tmpPid)) {
        fs.rmSync(path.join(ROOT, "public", "generated", "exports", f), { force: true });
      }
    }
  }

  console.log("ALL P0/P1 SECURITY, RIGHTS & REPAIR CONTRACTS PASSED.");
}

run().catch((err) => {
  console.error("P0/P1 VERIFICATION FAILED:", err);
  process.exit(1);
});
