#!/usr/bin/env node
/**
 * Challenges A, B & D Automated Verification Suite:
 * - Challenge A: Concurrent export serialization, TTS concurrency cap, & crashed slot recovery
 * - Challenge B: Visual parity telemetry on /api/export-mp4
 * - Challenge D: Version rollback history-preservation, scene lock survival, deleted-asset safety,
 *                post-failed-export recovery, 409 concurrency conflict guard, & reorder/delete diffs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
const HEADERS = {
  "Content-Type": "application/json",
  "X-Client-Id": env.STUDIO_CLIENT_ID,
  "X-Client-Token": env.STUDIO_CLIENT_TOKEN,
};

async function testDirectSchedulerRecovery() {
  console.log("[0/6] Challenge A0 — Verifying TypeScript resource-scheduler slot release on crashed job & failed concurrent TTS...");
  execFileSync(
    "npx",
    [
      "tsc",
      "--outDir",
      "/tmp/rs-check",
      "--module",
      "commonjs",
      "--target",
      "es2022",
      "--esModuleInterop",
      "--skipLibCheck",
      path.join(ROOT, "src/lib/resource-scheduler.ts"),
    ],
    { cwd: ROOT, stdio: "pipe" }
  );
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const rs = await import("/tmp/rs-check/resource-scheduler.js");

  await assert.rejects(
    rs.withResourceSlot(
      "job",
      async () => {
        const snap = rs.getResourceSnapshot();
        assert.equal(snap.slots.job.active, 1);
        assert.equal(snap.hasRunningWork, true);
        throw new Error("Simulated crashed job");
      },
      "crash-job-1"
    )
  );
  const afterJobCrash = rs.getResourceSnapshot();
  assert.equal(afterJobCrash.slots.job.active, 0);
  assert.equal(afterJobCrash.slots.job.failed, 1);
  assert.equal(afterJobCrash.hasRunningWork, false);

  const ttsResults = await Promise.allSettled([
    rs.withResourceSlot("tts", async () => {
      await new Promise((r) => setTimeout(r, 40));
      throw new Error("TTS failure 1");
    }, "tts-1"),
    rs.withResourceSlot("tts", async () => {
      await new Promise((r) => setTimeout(r, 40));
      return "ok-2";
    }, "tts-2"),
    rs.withResourceSlot("tts", async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error("TTS failure 2");
    }, "tts-3"),
    rs.withResourceSlot("tts", async () => {
      await new Promise((r) => setTimeout(r, 30));
      return "ok-4";
    }, "tts-4"),
    rs.withResourceSlot("tts", async () => "ok-5", "tts-5"),
  ]);
  assert.equal(ttsResults.filter((r) => r.status === "rejected").length, 2);
  assert.equal(ttsResults.filter((r) => r.status === "fulfilled").length, 3);
  const afterTts = rs.getResourceSnapshot();
  assert.equal(afterTts.slots.tts.active, 0);
  assert.ok(afterTts.slots.tts.peakActive <= 2 && afterTts.slots.tts.peakActive >= 1);
  assert.equal(afterTts.slots.tts.failed, 2);
  assert.equal(afterTts.slots.tts.completed, 3);
  assert.equal(afterTts.hasRunningWork, false);
}

async function run() {
  await testDirectSchedulerRecovery();
  console.log("[1/6] Loading existing studio project...");
  const fb = await (await fetch(`${BASE}/api/feedback`, { headers: HEADERS })).json();
  const baseProj = fb.projects?.find((p) => p.scenes?.length >= 3);
  assert.ok(baseProj && baseProj.scenes?.length >= 3, "Expected a project with >=3 scenes");
  const pid = baseProj.id;

  // Approve all scenes up front so we can also verify Challenge B visualParity & Challenge D failed-export snapshot
  for (const sc of baseProj.scenes) {
    if (sc.approvalStatus !== "approved") {
      await fetch(`${BASE}/api/vdpd-review`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ projectId: pid, sceneId: sc.id, decision: "approve" }),
      });
    }
  }

  console.log("[2/6] Challenge D1 — Creating baseline snapshot & testing rollback history preservation...");
  const v1 = await (
    await fetch(`${BASE}/api/versions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ action: "save", projectId: pid, label: "ChallengeD_Base_v1" }),
    })
  ).json();
  assert.equal(v1.saved, true);

  // Lock scene #2 via API
  const lockTargetId = baseProj.scenes[1].id;
  if (!baseProj.scenes[1].lockedByUser) {
    const lockRes = await (
      await fetch(`${BASE}/api/scene-regenerate`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ projectId: pid, sceneId: lockTargetId, mode: "lock" }),
      })
    ).json();
    assert.equal(lockRes.project.scenes[1].lockedByUser, true);
  }

  // Mutate scene #1 headline + duration
  const mutRes = await (
    await fetch(`${BASE}/api/scene-regenerate`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        projectId: pid,
        sceneId: baseProj.scenes[0].id,
        mode: "update",
        headlineText: "TEMP EDITED HEADLINE BEFORE ROLLBACK",
      }),
    })
  ).json();
  const revAfterMut = mutRes.project.revision;
  assert.ok(typeof revAfterMut === "number" && revAfterMut >= 1);

  console.log("[3/6] Challenge D2 — Testing 409 optimistic concurrency conflict guard...");
  const staleRev = Math.max(0, revAfterMut - 1);
  const conflictResp = await fetch(`${BASE}/api/scene-regenerate`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      projectId: pid,
      sceneId: baseProj.scenes[0].id,
      mode: "animation",
      expectedRevision: staleRev,
    }),
  });
  assert.equal(conflictResp.status, 409, "Expected HTTP 409 Conflict when saving with stale revision");
  const conflictBody = await conflictResp.json();
  assert.equal(conflictBody.conflict, true);

  console.log("[4/6] Challenge D3 — Testing rollback preserves history & scene locks...");
  const preRestoreList = await (await fetch(`${BASE}/api/versions?projectId=${pid}`, { headers: HEADERS })).json();
  const prevCount = preRestoreList.versions.length;

  const restoreRes = await (
    await fetch(`${BASE}/api/versions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        action: "restore",
        projectId: pid,
        versionId: v1.versionId,
        preserveCurrentLocks: true,
      }),
    })
  ).json();
  assert.equal(restoreRes.restored, true);
  assert.ok(restoreRes.preRollbackVersionId, "Expected Pre-rollback safety snapshot created");
  assert.ok(restoreRes.restoredVersionId, "Expected Restored-from version snapshot created");
  assert.ok(restoreRes.preservedLockedSceneIds.includes(lockTargetId), "Expected scene lock preserved across rollback");
  assert.equal(restoreRes.project.scenes[1].lockedByUser, true, "Scene #2 must stay locked after rollback");

  const postRestoreList = await (await fetch(`${BASE}/api/versions?projectId=${pid}`, { headers: HEADERS })).json();
  assert.ok(postRestoreList.versions.length >= prevCount, "History must NOT be destroyed on rollback");

  console.log("[5/6] Challenge D4 & D5 — Testing deleted-asset safety & scene-reorder/delete diff accuracy...");
  // Inject a temporary snapshot with a non-existent local image & removed/reordered scene via direct JSON snapshot test
  const vDir = path.join(ROOT, "data", "versions", pid);
  const brokenSnapId = `v_test_missing_${Date.now().toString(36)}`;
  const reorderedProj = JSON.parse(JSON.stringify(restoreRes.project));
  reorderedProj.scenes = [
    {
      ...reorderedProj.scenes[1],
      index: 0,
      lockedByUser: false,
      generatedImageUrl: "/generated/images/definitely_deleted_asset_999.jpg",
    },
    { ...reorderedProj.scenes[0], index: 1 },
  ];
  fs.writeFileSync(
    path.join(vDir, `${brokenSnapId}.json`),
    JSON.stringify({
      versionId: brokenSnapId,
      projectId: pid,
      label: "DeletedAssetReorderTest",
      createdAt: new Date().toISOString(),
      ownerClientId: reorderedProj.ownerClientId,
      project: reorderedProj,
    }),
    "utf8"
  );

  const reorderDiffRes = await (
    await fetch(`${BASE}/api/versions?projectId=${pid}&diffVersionId=${brokenSnapId}`, { headers: HEADERS })
  ).json();
  assert.equal(reorderDiffRes.diff.sceneCountDelta, restoreRes.project.scenes.length - 2);
  assert.ok(
    reorderDiffRes.diff.sceneChanges.some((c) => c.changedFields.some((f) => f.includes("order"))),
    "Expected reorder diff entry"
  );
  assert.ok(
    reorderDiffRes.diff.sceneChanges.some((c) => c.changeType === "added" || c.changeType === "removed"),
    "Expected scene count difference detected in diff"
  );

  // Restore the snapshot referencing the deleted image (preserveCurrentLocks=false so missing asset is cleaned)
  const deletedAssetRestore = await (
    await fetch(`${BASE}/api/versions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        action: "restore",
        projectId: pid,
        versionId: brokenSnapId,
        preserveCurrentLocks: false,
      }),
    })
  ).json();
  assert.equal(deletedAssetRestore.restored, true);
  assert.ok(
    deletedAssetRestore.missingAssets.includes("/generated/images/definitely_deleted_asset_999.jpg"),
    "Expected missing deleted asset flagged safely"
  );
  assert.equal(deletedAssetRestore.project.scenes[0].generatedImageUrl, "", "Expected broken image path cleared to procedural fallback");

  // Restore original clean v1 state cleanly
  await fetch(`${BASE}/api/versions`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ action: "restore", projectId: pid, versionId: v1.versionId, preserveCurrentLocks: false }),
  });

  // Unlock scene #2 if we locked it purely for test
  if (!baseProj.scenes[1].lockedByUser) {
    await fetch(`${BASE}/api/scene-regenerate`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ projectId: pid, sceneId: lockTargetId, mode: "lock" }),
    });
  }

  console.log("[6/6] Challenge A & B & D6 — Testing concurrent export queueing, pre-export snapshot & visual parity...");
  const [exp1Resp, exp2Resp] = await Promise.all([
    fetch(`${BASE}/api/export-mp4`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ projectId: pid }),
    }),
    fetch(`${BASE}/api/export-mp4`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ projectId: pid }),
    }),
  ]);
  const exp1 = await exp1Resp.json();
  const exp2 = await exp2Resp.json();
  assert.equal(exp1.ok, true, "First queued export should succeed");
  assert.equal(exp2.ok, true, "Second queued export should succeed");
  assert.ok(exp1.parityReport?.parityPassed, `Expected Challenge B parityPassed=true, got ${JSON.stringify(exp1.parityReport?.issues)}`);
  assert.ok(exp1.parityReport?.visualParity?.visualParityPassed, "Expected pixel/boundary visualParityPassed=true");

  const finalVersions = await (await fetch(`${BASE}/api/versions?projectId=${pid}`, { headers: HEADERS })).json();
  assert.ok(
    finalVersions.versions.some((v) => v.label.includes("Pre-export snapshot")),
    "Expected pre-export snapshot recorded so creators can recover after any failed export"
  );

  const statusAfter = await (await fetch(`${BASE}/api/intelligence-status`, { headers: HEADERS })).json();
  assert.equal(statusAfter.resources.slots.export.active, 0, "Export slot must be released cleanly");
  assert.equal(statusAfter.resources.slots.job.active, 0, "Job slot must be released cleanly");
  assert.equal(statusAfter.resources.slots.tts.active, 0, "TTS slot must be released cleanly");
  assert.ok(statusAfter.resources.slots.export.completed >= 2, "Expected completed counter >= 2");

  // Clean temporary broken fixture file
  try {
    fs.unlinkSync(path.join(vDir, `${brokenSnapId}.json`));
  } catch {
    // ignore
  }

  console.log("ALL CHALLENGE A, B, AND D VERIFICATION CHECKS PASSED.");
}

run().catch((err) => {
  console.error("Challenge verification failed:", err);
  process.exit(1);
});
