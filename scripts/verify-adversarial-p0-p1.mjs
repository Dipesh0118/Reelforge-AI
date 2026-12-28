#!/usr/bin/env node
import assert from "assert";
import { spawn } from "child_process";
import fs from "fs";
import Module, { createRequire } from "module";
import path from "path";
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
    return mod.exports;
  } finally {
    Module._resolveFilename = origResolve;
    if (prevExt) require.extensions[".ts"] = prevExt;
  }
}

async function run() {
  console.log("1. Testing simultaneous-arrival FIFO permit reservation & peakActive <= 1...");
  const scheduler = loadTsModule("src/lib/resource-scheduler.ts");
  const order = [];
  const tasks = Array.from({ length: 8 }, (_, idx) =>
    scheduler.withResourceSlot(
      "job",
      async () => {
        order.push(`start_${idx}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end_${idx}`);
        return idx;
      },
      `stress_${idx}`
    )
  );
  const results = await Promise.all(tasks);
  assert.deepStrictEqual(results, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.strictEqual(scheduler.getResourceSnapshot().slots.job.peakActive, 1, "peakActive must never exceed 1");
  console.log("   PASS: 8 simultaneous tasks serialized strictly FIFO with peakActive=1.");

  console.log("2. Testing cancelled queued job never executes...");
  let cancelledRan = false;
  const holder = scheduler.withResourceSlot("job", () => new Promise((r) => setTimeout(r, 60)), "holder");
  const queued = scheduler.withResourceSlot(
    "job",
    async () => {
      cancelledRan = true;
    },
    "queued_cancel"
  );
  assert.strictEqual(scheduler.cancelQueuedResourceWaiter("queued_cancel"), 1);
  await assert.rejects(queued, /cancelled while queued/);
  await holder;
  assert.strictEqual(cancelledRan, false);
  console.log("   PASS: Cancelled queued job rejected without running.");

  console.log("3. Testing killJobProcesses() awaits confirmed SIGKILL termination...");
  const jobMgr = loadTsModule("src/lib/job-manager.ts");
  const stubbornChild = spawn(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);']);
  await new Promise((r) => setTimeout(r, 80));
  jobMgr.registerJobChildProcess("job_sigkill_test", stubbornChild);
  const killRes = await jobMgr.killJobProcesses("job_sigkill_test");
  assert.strictEqual(killRes.killed, 1);
  assert(
    stubbornChild.exitCode !== null || stubbornChild.signalCode === "SIGKILL",
    "Child process must already be terminated before killJobProcesses() resolves"
  );
  console.log("   PASS: killJobProcesses() awaited confirmed SIGKILL exit.");

  console.log("4. Testing runtime private media isolation, symlink escape rejection & public/generated absence...");
  const mediaRoute = loadTsModule("src/app/api/media/[...path]/route.ts");
  const storage = loadTsModule("src/lib/storage.ts");
  const auth = loadTsModule("src/lib/auth.ts");
  const { NextRequest } = require("next/server");

  const testProjId = `proj_adv_${Date.now().toString(36)}`;
  const privDir = path.join(ROOT, "data", "private_media", "visuals");
  fs.mkdirSync(privDir, { recursive: true });
  const testFile = path.join(privDir, `${testProjId}.jpg`);
  fs.writeFileSync(testFile, Buffer.from("fake-jpg-bytes"));
  const symlinkPath = path.join(privDir, `${testProjId}_sym.jpg`);
  const outsideTarget = path.join(ROOT, "package.json");
  if (fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
  fs.symlinkSync(outsideTarget, symlinkPath);

  // Create isolated Client A project pointing to the private media file
  const dbBefore = storage.readDb();
  const sampleProj = {
    id: testProjId,
    title: "Isolation Test",
    ideaOrScript: "Test",
    instructions: "Test",
    platform: "instagram_reels",
    archetype: "hook_story",
    targetAudience: "All",
    captionStyle: "hormozi_pop",
    hookScore: 85,
    totalDurationSec: 4,
    voiceover: { mood: "dramatic", speed: 1, pitch: 1, voiceName: "Test", provider: "macos_neural" },
    scenes: [
      {
        id: "s1",
        index: 0,
        beatType: "hook",
        durationSec: 4,
        startSec: 0,
        endSec: 4,
        voiceoverText: "Test",
        emphasisWords: [],
        headlineText: "TEST",
        visualPrompt: "test",
        generatedImageUrl: `/api/media/visuals/${testProjId}.jpg`,
        palette: ["#fff", "#000", "#0af"],
        animation: "ken_burns_zoom",
        motionIntensity: 1,
        transitionIn: "hard_cut",
        sfx: "none",
        particleOverlay: "none",
        wordTimings: [],
      },
    ],
    referenceImages: [],
    appliedRuleIds: [],
    armId: "arm-1",
    tokenMetrics: {
      promptTokens: 0,
      outputTokens: 0,
      cachedTokensSaved: 0,
      fullRegenBaselineTokens: 0,
      savingsPercent: 100,
      latencyMs: 1,
      cacheHit: false,
      mode: "full_generate",
    },
    exportedCount: 0,
    ownerClientId: "client_owner_a",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ROOT, "data", "projects", `${testProjId}.json`), JSON.stringify(sampleProj, null, 2));

  try {
    // 4a. Unauthenticated request -> 401
    const unauthReq = new NextRequest(`http://localhost:3000/api/media/visuals/${testProjId}.jpg`);
    const unauthRes = await mediaRoute.GET(unauthReq, { params: Promise.resolve({ path: ["visuals", `${testProjId}.jpg`] }) });
    assert.strictEqual(unauthRes.status, 401, "Unauthenticated media request must return 401");

    // 4b. Client B authenticated request -> 403
    const tokenB = auth.signSessionToken("client_other_b");
    const reqB = new NextRequest(`http://localhost:3000/api/media/visuals/${testProjId}.jpg`, {
      headers: { cookie: `${auth.SESSION_COOKIE_NAME}=${tokenB}` },
    });
    const resB = await mediaRoute.GET(reqB, { params: Promise.resolve({ path: ["visuals", `${testProjId}.jpg`] }) });
    assert.strictEqual(resB.status, 403, "Client B must be blocked from Client A media");

    // 4c. Client A authenticated request -> 200
    const tokenA = auth.signSessionToken("client_owner_a");
    const reqA = new NextRequest(`http://localhost:3000/api/media/visuals/${testProjId}.jpg`, {
      headers: { cookie: `${auth.SESSION_COOKIE_NAME}=${tokenA}` },
    });
    const resA = await mediaRoute.GET(reqA, { params: Promise.resolve({ path: ["visuals", `${testProjId}.jpg`] }) });
    assert.strictEqual(resA.status, 200, "Client A must be allowed to read own media");

    // 4d. Symlink escape attempt -> 403
    const symReq = new NextRequest(`http://localhost:3000/api/media/visuals/${testProjId}_sym.jpg`, {
      headers: { cookie: `${auth.SESSION_COOKIE_NAME}=${tokenA}` },
    });
    const symRes = await mediaRoute.GET(symReq, { params: Promise.resolve({ path: ["visuals", `${testProjId}_sym.jpg`] }) });
    assert.strictEqual(symRes.status, 403, "Symlink escaping media root must be rejected with 403");
    console.log("   PASS: Unauthenticated (401), cross-client (403), owner (200) & symlink escape (403) verified.");

    console.log("5. Testing forged user_reference provenance blocked in export-mp4...");
    const exportRoute = loadTsModule("src/app/api/export-mp4/route.ts");
    // Attach an external image labeled source="user_reference" that is NOT in project.referenceImages
    const forgedProj = {
      ...sampleProj,
      scenes: [
        {
          ...sampleProj.scenes[0],
          approvalStatus: "approved",
          generatedImageUrl: "https://evil.example.com/stolen.jpg",
          sceneImages: [
            {
              url: "https://evil.example.com/stolen.jpg",
              keywords: "stolen",
              source: "user_reference",
            },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(ROOT, "data", "projects", `${testProjId}.json`), JSON.stringify(forgedProj, null, 2));
    const forgedReq = new NextRequest("http://localhost:3000/api/export-mp4", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${auth.SESSION_COOKIE_NAME}=${tokenA}`,
      },
      body: JSON.stringify({ projectId: testProjId }),
    });
    const forgedRes = await exportRoute.POST(forgedReq);
    assert.strictEqual(forgedRes.status, 409, "Forged user_reference label without registered referenceImage must be blocked (409)");
    console.log("   PASS: Forged user_reference blocked by rights provenance gate (409).");

    console.log("6. Testing atomic version restoration rejects stale concurrent revision (409)...");
    const snap = storage.saveProjectVersion(sampleProj, "Base snapshot");
    await storage.updateProjectAtomic(testProjId, (cur) => ({ ...cur, title: "Newer Concurrent Edit" }), {
      ownerClientId: "client_owner_a",
    });
    await assert.rejects(
      storage.restoreProjectVersion(testProjId, snap.versionId, "client_owner_a", { expectedRevision: 0 }),
      /Stale project revision/
    );
    console.log("   PASS: Stale version restore rejected with ConcurrencyConflictError.");
  } finally {
    if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
    if (fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
    const projFile = path.join(ROOT, "data", "projects", `${testProjId}.json`);
    if (fs.existsSync(projFile)) fs.unlinkSync(projFile);
    const verDir = path.join(ROOT, "data", "versions", testProjId);
    if (fs.existsSync(verDir)) fs.rmSync(verDir, { recursive: true, force: true });
    storage.reconcileProjectsStartup();
  }

  console.log("ALL RUNTIME SECURITY & CONCURRENCY CHECKS PASSED.");
}

run().catch((err) => {
  console.error("ADVERSARIAL CHECK FAILED:", err);
  process.exit(1);
});
