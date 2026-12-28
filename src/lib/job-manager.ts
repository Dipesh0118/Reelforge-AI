import type { ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { cancelQueuedResourceWaiter } from "@/lib/resource-scheduler";
import { decodeJsonB64, encodeJsonB64, runSqlExec, runSqlQuery, sqlEscape } from "@/lib/sqlite-db";
import type { ExecutionLogEntry, GenerationJobRecord } from "@/types/intelligence";

const LEGACY_JOBS_DIR = path.join(process.cwd(), "data", "jobs");

const activeControllers = new Map<string, Set<AbortController>>();
const activeChildren = new Map<string, Set<ChildProcess>>();

export function registerJobAbortController(jobId: string | undefined, controller: AbortController): () => void {
  if (!jobId) return () => {};
  const set = activeControllers.get(jobId) || new Set<AbortController>();
  set.add(controller);
  activeControllers.set(jobId, set);
  return () => {
    set.delete(controller);
    if (set.size === 0) activeControllers.delete(jobId);
  };
}

export function registerJobChildProcess(jobId: string | undefined, child: ChildProcess): () => void {
  if (!jobId) return () => {};
  const set = activeChildren.get(jobId) || new Set<ChildProcess>();
  set.add(child);
  activeChildren.set(jobId, set);
  const cleanup = () => {
    set.delete(child);
    if (set.size === 0) activeChildren.delete(jobId);
  };
  child.once("exit", cleanup);
  return cleanup;
}

function waitForChildExit(ch: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (ch.exitCode !== null || ch.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ch.removeListener("exit", onExit);
      ch.removeListener("close", onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(ch.exitCode !== null || ch.signalCode !== null), timeoutMs);
    ch.once("exit", onExit);
    ch.once("close", onExit);
  });
}

export async function killJobProcesses(jobId: string): Promise<{ aborted: number; killed: number }> {
  let aborted = 0;
  let killed = 0;
  const ctrls = activeControllers.get(jobId);
  if (ctrls) {
    for (const c of ctrls) {
      try {
        c.abort(new Error(`Job ${jobId} cancelled`));
        aborted += 1;
      } catch {
        // ignore
      }
    }
    activeControllers.delete(jobId);
  }
  const children = activeChildren.get(jobId);
  if (children) {
    const childList = Array.from(children);
    await Promise.all(
      childList.map(async (ch) => {
        try {
          if (ch.exitCode === null && ch.signalCode === null) {
            ch.kill("SIGTERM");
            const exitedGracefully = await waitForChildExit(ch, 800);
            if (!exitedGracefully && ch.exitCode === null && ch.signalCode === null) {
              ch.kill("SIGKILL");
              await waitForChildExit(ch, 2000);
            }
            killed += 1;
          }
        } catch {
          // ignore
        } finally {
          children.delete(ch);
        }
      })
    );
    if (children.size === 0) {
      activeChildren.delete(jobId);
    }
  }
  return { aborted, killed };
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "");
}

export function findJobByIdempotencyKey(idempotencyKey: string): GenerationJobRecord | null {
  const rows = runSqlQuery<{ payload_b64: string }>(
    `SELECT payload_b64 FROM jobs WHERE idempotency_key = ${sqlEscape(idempotencyKey)} AND status NOT IN ('FAILED', 'CANCELLED', 'INTERRUPTED') ORDER BY updated_at DESC LIMIT 1;`
  );
  if (rows.length > 0) {
    return decodeJsonB64<GenerationJobRecord>(rows[0].payload_b64);
  }
  return null;
}

export function getJobRecord(jobId: string): GenerationJobRecord | null {
  const safeId = sanitizeId(jobId);
  const rows = runSqlQuery<{ payload_b64: string }>(
    `SELECT payload_b64 FROM jobs WHERE job_id = ${sqlEscape(safeId)} LIMIT 1;`
  );
  if (rows.length > 0) {
    return decodeJsonB64<GenerationJobRecord>(rows[0].payload_b64);
  }

  // Backward-compatible import of any pre-SQLite or fixture JSON job file
  const legacyPath = path.join(LEGACY_JOBS_DIR, `${safeId}.json`);
  if (fs.existsSync(legacyPath)) {
    try {
      const rec = JSON.parse(fs.readFileSync(legacyPath, "utf-8")) as GenerationJobRecord;
      if (rec?.jobId) {
        return saveJobRecord(rec, true);
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function listRecentJobs(limit = 20, ownerClientId?: string): GenerationJobRecord[] {
  recoverStaleInterruptedJobs();
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = runSqlQuery<{ payload_b64: string }>(
    `SELECT payload_b64 FROM jobs ORDER BY updated_at DESC LIMIT ${safeLimit * 2};`
  );
  const out: GenerationJobRecord[] = [];
  for (const r of rows) {
    const parsed = decodeJsonB64<GenerationJobRecord>(r.payload_b64);
    if (!parsed) continue;
    if (ownerClientId && (!parsed.ownerClientId || parsed.ownerClientId !== ownerClientId)) continue;
    out.push(parsed);
    if (out.length >= safeLimit) break;
  }
  return out;
}

export function isJobCancelled(jobId?: string): boolean {
  if (!jobId) return false;
  return getJobRecord(jobId)?.status === "CANCELLED";
}

export function recoverStaleInterruptedJobs(staleThresholdMs = 4 * 60 * 1000): number {
  const activeStatuses = ["PENDING", "ANALYZING", "PLANNING", "GENERATING", "EVALUATING", "REGENERATING", "RENDERING"];
  const inClause = activeStatuses.map((s) => sqlEscape(s)).join(",");
  const rows = runSqlQuery<{ job_id: string; payload_b64: string }>(
    `SELECT job_id, payload_b64 FROM jobs WHERE status IN (${inClause}) ORDER BY updated_at ASC LIMIT 50;`
  );
  let recovered = 0;
  const nowMs = Date.now();
  for (const row of rows) {
    const rec = decodeJsonB64<GenerationJobRecord>(row.payload_b64);
    if (!rec) continue;
    const age = nowMs - new Date(rec.updatedAt).getTime();
    if (age > staleThresholdMs) {
      saveJobRecord({
        ...rec,
        status: "INTERRUPTED",
        currentStep: "Interrupted (recoverable)",
        error: "Job exceeded execution window or server restarted mid-flight.",
        executionLogs: [
          ...rec.executionLogs,
          {
            timestamp: new Date().toISOString(),
            stage: "RECOVERED",
            message: "Marked interrupted after exceeding stale threshold; safe to re-run.",
          },
        ],
      });
      recovered += 1;
    }
  }
  return recovered;
}

export function saveJobRecord(job: GenerationJobRecord, preserveUpdatedAt = false): GenerationJobRecord {
  const safeId = sanitizeId(job.jobId);
  const updated: GenerationJobRecord = {
    ...job,
    updatedAt: preserveUpdatedAt && job.updatedAt ? job.updatedAt : new Date().toISOString(),
  };
  const payloadB64 = encodeJsonB64(updated);
  runSqlExec(`
    INSERT INTO jobs (job_id, idempotency_key, status, updated_at, payload_b64)
    VALUES (${sqlEscape(safeId)}, ${sqlEscape(updated.idempotencyKey)}, ${sqlEscape(updated.status)}, ${sqlEscape(updated.updatedAt)}, ${sqlEscape(payloadB64)})
    ON CONFLICT(job_id) DO UPDATE SET
      idempotency_key = excluded.idempotency_key,
      status = excluded.status,
      updated_at = excluded.updated_at,
      payload_b64 = excluded.payload_b64;
  `);
  return updated;
}

export function appendJobLog(
  jobId: string,
  entry: Omit<ExecutionLogEntry, "timestamp">,
  patch?: Partial<Pick<GenerationJobRecord, "status" | "progressPercent" | "currentStep" | "projectId" | "modelVersion" | "usedFallback" | "fallbackReason" | "error">>
): GenerationJobRecord | null {
  const cur = getJobRecord(jobId);
  if (!cur) return null;
  const fullEntry: ExecutionLogEntry = {
    ...entry,
    timestamp: new Date().toISOString(),
  };
  return saveJobRecord({
    ...cur,
    ...patch,
    executionLogs: [...cur.executionLogs, fullEntry],
  });
}

export async function cancelJob(jobId: string): Promise<GenerationJobRecord | null> {
  const cur = getJobRecord(jobId);
  if (!cur) return null;
  if (cur.status === "COMPLETED" || cur.status === "CANCELLED") return cur;
  const dequeued = cancelQueuedResourceWaiter(jobId);
  const { aborted, killed } = await killJobProcesses(jobId);
  const mlUrl = getEnvUrl("VIDEO_INTELLIGENCE_API_URL");
  const mlToken = (getEnvVar("VIDEO_INTELLIGENCE_API_TOKEN") || "").trim();
  const mlClientId = (getEnvVar("STUDIO_CLIENT_ID") || "reelforge-nextjs-studio").trim();
  const mlClientToken = (getEnvVar("STUDIO_CLIENT_TOKEN") || "").trim();
  if (mlUrl && mlToken) {
    fetch(`${mlUrl}/api/v1/cancel/${encodeURIComponent(cur.projectId || jobId)}`, {
      method: "POST",
      headers: {
        "X-Intelligence-Token": mlToken,
        "X-Client-Id": mlClientId,
        ...(mlClientToken ? { "X-Client-Token": mlClientToken } : {}),
      },
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
  }
  return appendJobLog(
    jobId,
    { stage: "cancel", message: `Job cancelled cleanly (dequeued=${dequeued}, abortedRequests=${aborted}, killedProcesses=${killed}).` },
    { status: "CANCELLED", currentStep: "Cancelled" }
  );
}

export function deleteJobRecord(jobId: string): void {
  const safeId = sanitizeId(jobId);
  runSqlExec(`DELETE FROM jobs WHERE job_id = ${sqlEscape(safeId)};`);
}
