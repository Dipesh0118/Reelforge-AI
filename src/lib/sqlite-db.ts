import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";

const DB_PATH = path.join(process.cwd(), "data", "reelforge.db");
let schemaInitialized = false;

function sqlEscape(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function ensureSqliteSchema() {
  if (schemaInitialized && fs.existsSync(DB_PATH)) return;
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const ddl = `
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_b64 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_idem ON jobs(idempotency_key, status);
    CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated_at DESC);
    CREATE TABLE IF NOT EXISTS assets (
      asset_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      payload_b64 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project_id, created_at DESC);
  `;
  execFileSync("/usr/bin/sqlite3", [DB_PATH, ddl], { stdio: ["pipe", "pipe", "pipe"] });
  schemaInitialized = true;
}

export function runSqlQuery<T = Record<string, unknown>>(sql: string): T[] {
  ensureSqliteSchema();
  const out = execFileSync("/usr/bin/sqlite3", ["-cmd", ".timeout 5000", "-json", DB_PATH], {
    input: `${sql}\n`,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15000,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  if (!out) return [];
  try {
    return JSON.parse(out) as T[];
  } catch {
    return [];
  }
}

export function runSqlExec(sql: string): void {
  ensureSqliteSchema();
  execFileSync("/usr/bin/sqlite3", ["-cmd", ".timeout 5000", DB_PATH], {
    input: `BEGIN IMMEDIATE;\n${sql}\nCOMMIT;\n`,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15000,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function encodeJsonB64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf-8").toString("base64");
}

export function decodeJsonB64<T>(b64: string): T | null {
  try {
    return JSON.parse(Buffer.from(b64, "base64").toString("utf-8")) as T;
  } catch {
    return null;
  }
}

export { sqlEscape, DB_PATH };
