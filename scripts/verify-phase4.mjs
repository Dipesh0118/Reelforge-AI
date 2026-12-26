#!/usr/bin/env node
/**
 * Phase 4 Verification Suite:
 * - Phase 4A: Apple Silicon resource telemetry (/api/intelligence-status)
 * - Phase 4B: Preview vs Export Canonical Timeline Parity (parityReport on /api/export-mp4)
 * - Phase 4D: Field-Level Project Version Diff Comparison (/api/versions?diffVersionId=...)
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
const HEADERS = {
  "Content-Type": "application/json",
  "X-Client-Id": env.STUDIO_CLIENT_ID,
  "X-Client-Token": env.STUDIO_CLIENT_TOKEN,
};

async function run() {
  console.log("[1/3] Checking Phase 4A Apple Silicon resource scheduler telemetry...");
  const statusRes = await (await fetch(`${BASE}/api/intelligence-status`, { headers: HEADERS })).json();
  assert.ok(statusRes.resources?.totalMemoryMb > 0, "Expected Next.js resource telemetry");
  assert.equal(statusRes.resources?.slots?.job?.max, 1);
  assert.equal(statusRes.resources?.slots?.export?.max, 1);
  assert.ok(statusRes.mlHealth?.reachable, "Expected FastAPI ML reachable");

  console.log("[2/3] Checking Phase 4D Version Diff comparison across scene mutation...");
  const fb = await (await fetch(`${BASE}/api/feedback`, { headers: HEADERS })).json();
  const proj = fb.projects?.[0];
  assert.ok(proj && proj.scenes?.length > 0, "Expected existing project for Phase 4 diff/parity check");
  const sid = proj.scenes[0].id;

  const snap = await (
    await fetch(`${BASE}/api/versions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ action: "save", projectId: proj.id, label: "Phase4DiffBase" }),
    })
  ).json();
  assert.equal(snap.saved, true);

  await fetch(`${BASE}/api/scene-regenerate`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ projectId: proj.id, sceneId: sid, mode: "animation" }),
  });

  const diffRes = await (
    await fetch(`${BASE}/api/versions?projectId=${proj.id}&diffVersionId=${snap.versionId}`, { headers: HEADERS })
  ).json();
  assert.ok(diffRes.diff?.sceneChanges?.length >= 1, "Expected field-level diff on mutated scene");
  assert.ok(
    diffRes.diff.sceneChanges.some((c) => c.changedFields.some((f) => f.includes("animation"))),
    "Expected animation field difference reported"
  );

  // Restore cleanly so baseline stays intact
  const rest = await (
    await fetch(`${BASE}/api/versions`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ action: "restore", projectId: proj.id, versionId: snap.versionId }),
    })
  ).json();
  assert.equal(rest.restored, true);

  console.log("[3/3] Checking Phase 4B Preview vs Export Parity contract on /api/export-mp4...");
  const unapproved = proj.scenes.filter((s) => s.approvalStatus !== "approved");
  for (const sc of unapproved) {
    await fetch(`${BASE}/api/vdpd-review`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ projectId: proj.id, sceneId: sc.id, decision: "approve" }),
    });
  }
  const exp = await (
    await fetch(`${BASE}/api/export-mp4`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ projectId: proj.id }),
    })
  ).json();
  assert.ok(exp.parityReport, "Expected parityReport on /api/export-mp4 response");
  assert.equal(exp.parityReport.subBeatParity, true, `Sub-beat parity mismatch: ${JSON.stringify(exp.parityReport)}`);
  assert.equal(exp.parityReport.resolutionParity, true, "Resolution/FPS parity mismatch");
  assert.equal(exp.parityReport.watermarkParity, true, "Watermark parity mismatch");

  console.log("ALL PHASE 4 RESOURCE, PARITY & VERSION-DIFF CHECKS PASSED.");
}

run().catch((err) => {
  console.error("PHASE 4 VERIFICATION FAILED:", err);
  process.exit(1);
});
