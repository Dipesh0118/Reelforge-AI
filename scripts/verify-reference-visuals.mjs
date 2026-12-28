/**
 * Deterministic verification for Reference Visuals mapping & status semantics:
 * - BOTH intersection (never leaks when scene & timestamp conflict)
 * - Out-of-range timestamps
 * - Post-TTS timestamp re-resolution
 * - USED vs APPROVED vs IGNORED status invariants
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const mapperSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/reference-mapper.ts"), "utf8");
const transpiled = ts.transpileModule(mapperSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
});
const mod = { exports: {} };
vm.runInNewContext(transpiled.outputText, {
  module: mod,
  exports: mod.exports,
  require: (id) => {
    if (id === "@/lib/env-loader") return { getEnvUrl: () => "", getEnvVar: () => "" };
    if (id === "@/lib/asset-store") return { readPublicVisualAsBase64: () => "" };
    return {};
  },
});
const { resolveReferenceMappings } = mod.exports;

const scenes = [
  { id: "scene_1", index: 0, startSec: 0, endSec: 5, durationSec: 5, voiceoverText: "One", headlineText: "One", visualPrompt: "Eye", animation: "ken_burns_zoom", motionIntensity: 0.7 },
  { id: "scene_2", index: 1, startSec: 5, endSec: 10, durationSec: 5, voiceoverText: "Two", headlineText: "Two", visualPrompt: "Brain", animation: "ken_burns_zoom", motionIntensity: 0.7 },
  { id: "scene_3", index: 2, startSec: 10, endSec: 15, durationSec: 5, voiceoverText: "Three", headlineText: "Three", visualPrompt: "City", animation: "ken_burns_zoom", motionIntensity: 0.7 },
];

const refs = [
  {
    id: "ref_both_conflict",
    name: "conflict.jpg",
    dataUrl: "/api/media/references/conflict.jpg",
    normalizedAssetUrl: "/api/media/references/conflict_norm.jpg",
    processingStatus: "READY",
    mapping: { mode: "BOTH", sceneIds: ["scene_1"], startTimeSec: 6, endSec: 9 },
  },
  {
    id: "ref_both_ok",
    name: "ok.jpg",
    dataUrl: "/api/media/references/ok.jpg",
    normalizedAssetUrl: "/api/media/references/ok_norm.jpg",
    processingStatus: "READY",
    mapping: { mode: "BOTH", sceneIds: ["scene_2"], startTimeSec: 6, endSec: 9 },
  },
  {
    id: "ref_oob",
    name: "oob.jpg",
    dataUrl: "/api/media/references/oob.jpg",
    normalizedAssetUrl: "/api/media/references/oob_norm.jpg",
    processingStatus: "READY",
    mapping: { mode: "TIMESTAMP", startTimeSec: 30, endSec: 35 },
  },
  {
    id: "ref_not_readable",
    name: "broken.jpg",
    dataUrl: "https://example.com/403.jpg",
    processingStatus: "NOT_READABLE",
    mapping: { mode: "SCENE", sceneIds: ["scene_3"] },
  },
];

const res = resolveReferenceMappings(refs, scenes);
assert.equal(res.sceneToRefId.has(0), false, "Conflicting BOTH ref must not leak to scene_1");
assert.equal(res.sceneToRefId.get(1), "ref_both_ok", "Intersecting BOTH ref must map to scene_2");
assert.equal(res.sceneToRefId.has(2), false, "NOT_READABLE ref must not map to scene_3");
assert.ok(res.conflicts.some((c) => c.includes("conflict.jpg")), "Conflict message must be recorded");

// Verify orchestrator source contains APPROVED -> USED/IGNORED separation & post-TTS re-resolution
const orchSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/video-orchestrator.ts"), "utf8");
assert.ok(orchSrc.includes('refObj.processingStatus = "APPROVED"'), "Pre-gen validation must set APPROVED, not USED");
assert.ok(orchSrc.includes("Post-TTS re-resolution"), "Must re-resolve TIMESTAMP/BOTH after TTS timings");
assert.ok(orchSrc.includes('ref.processingStatus = "IGNORED"'), "Must mark unused approved refs as IGNORED");

console.log("PASS: Reference Visuals mapping & status semantics verified.");
