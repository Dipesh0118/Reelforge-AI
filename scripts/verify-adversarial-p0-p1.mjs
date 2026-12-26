#!/usr/bin/env node
import assert from "assert";
import { spawn } from "child_process";
import fs from "fs";
import Module, { createRequire } from "module";
import path from "path";
import ts from "typescript";

const require = createRequire(import.meta.url);

const ROOT = process.cwd();

// Lightweight TypeScript loader for testing src/lib/* modules directly under Node 20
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
  console.log("1. Testing FIFO permit reservation & peakActive <= 1 under simultaneous stress...");
  const scheduler = loadTsModule("src/lib/resource-scheduler.ts");
  const order = [];
  const p1 = scheduler.withResourceSlot(
    "job",
    async () => {
      order.push("A_start");
      await new Promise((r) => setTimeout(r, 80));
      order.push("A_end");
      return "A";
    },
    "jobA"
  );
  const p2 = scheduler.withResourceSlot(
    "job",
    async () => {
      order.push("B_start");
      await new Promise((r) => setTimeout(r, 40));
      order.push("B_end");
      return "B";
    },
    "jobB"
  );
  const p3 = scheduler.withResourceSlot(
    "job",
    async () => {
      order.push("C_start");
      await new Promise((r) => setTimeout(r, 20));
      order.push("C_end");
      return "C";
    },
    "jobC"
  );
  assert.deepStrictEqual(await Promise.all([p1, p2, p3]), ["A", "B", "C"]);
  assert.deepStrictEqual(order, ["A_start", "A_end", "B_start", "B_end", "C_start", "C_end"]);
  assert.strictEqual(scheduler.getResourceSnapshot().slots.job.peakActive, 1, "peakActive must never exceed 1");
  console.log("   PASS: FIFO order & peakActive=1 verified.");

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
  const dequeued = scheduler.cancelQueuedResourceWaiter("queued_cancel");
  assert.strictEqual(dequeued, 1);
  await assert.rejects(queued, /cancelled while queued/);
  await holder;
  assert.strictEqual(cancelledRan, false, "Cancelled queued job must never execute");
  console.log("   PASS: Cancelled queued job rejected & never executed.");

  console.log("3. Testing SIGTERM -> SIGKILL escalation on SIGTERM-resistant child process...");
  const jobMgr = loadTsModule("src/lib/job-manager.ts");
  const stubbornChild = spawn(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);']);
  await new Promise((r) => setTimeout(r, 80));
  jobMgr.registerJobChildProcess("job_sigkill_test", stubbornChild);
  const exitPromise = new Promise((resolve) => {
    stubbornChild.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const killRes = jobMgr.killJobProcesses("job_sigkill_test");
  assert.strictEqual(killRes.killed, 1);
  const exited = await exitPromise;
  assert.strictEqual(exited.signal, "SIGKILL", "SIGTERM-resistant child must be terminated by SIGKILL");
  console.log("   PASS: Stubborn child terminated with SIGKILL.");

  console.log("4. Testing fail-closed ownership checks (isOwnerAuthorized)...");
  const storage = loadTsModule("src/lib/storage.ts");
  assert.strictEqual(storage.isOwnerAuthorized("client_a", "client_a"), true);
  assert.strictEqual(storage.isOwnerAuthorized("client_a", "client_b"), false);
  assert.strictEqual(storage.isOwnerAuthorized(undefined, "client_a"), false, "Missing owner must fail closed");
  console.log("   PASS: Fail-closed ownership checks verified.");

  console.log("5. Testing route source invariants for VDPD, Audit, Media, Generate & Rights...");
  const vdpdSrc = fs.readFileSync("src/app/api/vdpd-review/route.ts", "utf8");
  assert(vdpdSrc.includes("readDb(clientId)") && vdpdSrc.includes("isOwnerAuthorized") && vdpdSrc.includes("updateProjectAtomic"));
  const auditSrc = fs.readFileSync("src/app/api/audit/route.ts", "utf8");
  assert(auditSrc.includes("readAuditLog(clientId)") && auditSrc.includes("isOwnerAuthorized"));
  const mediaSrc = fs.readFileSync("src/app/api/media/[...path]/route.ts", "utf8");
  assert(mediaSrc.includes("verifyMediaOwnership") && mediaSrc.includes("PRIVATE_MEDIA_ROOT"));
  const genSrc = fs.readFileSync("src/app/api/generate/route.ts", "utf8");
  assert(genSrc.includes('withResourceSlot(\n        "job"') && !genSrc.includes("synthesizeProjectVoiceovers"));
  const expSrc = fs.readFileSync("src/app/api/export-mp4/route.ts", "utf8");
  assert(expSrc.includes("approvedAssetIdSet") && expSrc.includes("hasClearedProvenance") && !expSrc.includes("isFirstPartyAssetUrl"));
  console.log("   PASS: All route source invariants verified.");
  console.log("ALL ADVERSARIAL P0/P1 CHECKS PASSED.");
}

run().catch((err) => {
  console.error("ADVERSARIAL CHECK FAILED:", err);
  process.exit(1);
});
