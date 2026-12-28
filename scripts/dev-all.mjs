#!/usr/bin/env node
/**
 * Unified Studio Launcher (`npm run dev:all`):
 * Starts both FastAPI ML Intelligence Engine (:8001) and Next.js (:3000)
 * in one terminal and cleans up both child processes on Ctrl+C / exit.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const ML_DIR = path.join(ROOT, "video-intelligence");
const VENV_PY = path.join(ML_DIR, ".venv", "bin", "python");

if (!fs.existsSync(VENV_PY)) {
  console.error(`Missing Python virtualenv at ${VENV_PY}. Run setup first.`);
  process.exit(1);
}

const mlProc = spawn(
  VENV_PY,
  [
    "-m",
    "uvicorn",
    "api.main:app",
    "--host",
    "127.0.0.1",
    "--port",
    "8001",
    "--reload",
    "--reload-dir",
    "api",
    "--reload-dir",
    "decision_engine",
    "--reload-dir",
    "inference",
    "--reload-dir",
    "models",
    "--reload-dir",
    "pretrained",
    "--reload-dir",
    "feature_extraction",
    "--reload-dir",
    "semantic",
  ],
  {
    cwd: ML_DIR,
    env: { ...process.env, PYTHONPATH: ML_DIR },
    stdio: ["ignore", "pipe", "pipe"],
  }
);

const webProc = spawn(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["next", "dev", "-p", "3000"],
  {
    cwd: ROOT,
    env: process.env,
    stdio: ["inherit", "pipe", "pipe"],
  }
);

function pipePrefixed(stream, prefix, target) {
  let buf = "";
  stream.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const ln of lines) {
      if (ln.trim()) target.write(`${prefix} ${ln}\n`);
    }
  });
}

pipePrefixed(mlProc.stdout, "\x1b[36m[ML :8001]\x1b[0m", process.stdout);
pipePrefixed(mlProc.stderr, "\x1b[36m[ML :8001]\x1b[0m", process.stderr);
pipePrefixed(webProc.stdout, "\x1b[35m[WEB :3000]\x1b[0m", process.stdout);
pipePrefixed(webProc.stderr, "\x1b[35m[WEB :3000]\x1b[0m", process.stderr);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const ch of [mlProc, webProc]) {
    try {
      if (!ch.killed) ch.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    for (const ch of [mlProc, webProc]) {
      try {
        if (!ch.killed) ch.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    process.exit(code);
  }, 1000).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

mlProc.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`[ML :8001] exited (code=${code}). Stopping studio...`);
    shutdown(code ?? 1);
  }
});

webProc.on("exit", (code) => {
  if (!shuttingDown) {
    console.error(`[WEB :3000] exited (code=${code}). Stopping studio...`);
    shutdown(code ?? 1);
  }
});
