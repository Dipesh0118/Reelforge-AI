import crypto from "crypto";
import os from "os";

export type ResourceBucket = "job" | "export" | "tts";

interface BucketState {
  maxConcurrent: number;
  active: number;
  peakActive: number;
  completed: number;
  failed: number;
  lastError: string | null;
  lastCompletedAt: string | null;
  activeLabels: string[];
  waiters: Array<() => void>;
}

const BOOT_ID = crypto.randomBytes(6).toString("hex");
const STARTED_AT = new Date().toISOString();

function createInitialBucket(maxConcurrent: number): BucketState {
  return {
    maxConcurrent,
    active: 0,
    peakActive: 0,
    completed: 0,
    failed: 0,
    lastError: null,
    lastCompletedAt: null,
    activeLabels: [],
    waiters: [],
  };
}

const BUCKETS: Record<ResourceBucket, BucketState> = {
  job: createInitialBucket(1),
  export: createInitialBucket(1),
  tts: createInitialBucket(2),
};

/**
 * Apple Silicon Resource Scheduler (Phase 4A + Challenge A Hardened):
 * Serializes heavy jobs/exports and caps TTS workers while guaranteeing slot release
 * on crashes, timeouts, or cancellations.
 */
export async function withResourceSlot<T>(
  bucket: ResourceBucket,
  fn: () => Promise<T>,
  label = "task"
): Promise<T> {
  const st = BUCKETS[bucket];
  if (st.active >= st.maxConcurrent) {
    await new Promise<void>((resolve) => {
      st.waiters.push(resolve);
    });
  }
  st.active += 1;
  if (st.active > st.peakActive) {
    st.peakActive = st.active;
  }
  st.activeLabels.push(label);

  let failed = false;
  try {
    // Brief memory-pressure yield if free RAM drops below 512MB
    if (os.freemem() < 512 * 1024 * 1024) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const result = await fn();
    st.completed += 1;
    st.lastCompletedAt = new Date().toISOString();
    return result;
  } catch (err) {
    failed = true;
    st.failed += 1;
    st.lastError = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    const idx = st.activeLabels.indexOf(label);
    if (idx !== -1) {
      st.activeLabels.splice(idx, 1);
    }
    st.active = Math.max(0, st.active - 1);
    const next = st.waiters.shift();
    if (next) next();
    if (!failed && st.lastError && st.active === 0) {
      // Keep historical lastError only as diagnostic; slot itself is completely healthy
    }
  }
}

export function getResourceSnapshot() {
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  const totalActive = BUCKETS.job.active + BUCKETS.export.active + BUCKETS.tts.active;
  return {
    bootId: BOOT_ID,
    startedAt: STARTED_AT,
    totalMemoryMb: totalMb,
    freeMemoryMb: freeMb,
    memoryPressure: freeMb < 1024 ? "elevated" : "normal",
    hasRunningWork: totalActive > 0,
    slots: {
      job: {
        active: BUCKETS.job.active,
        queued: BUCKETS.job.waiters.length,
        max: BUCKETS.job.maxConcurrent,
        peakActive: BUCKETS.job.peakActive,
        completed: BUCKETS.job.completed,
        failed: BUCKETS.job.failed,
        activeTasks: [...BUCKETS.job.activeLabels],
        lastError: BUCKETS.job.lastError,
      },
      export: {
        active: BUCKETS.export.active,
        queued: BUCKETS.export.waiters.length,
        max: BUCKETS.export.maxConcurrent,
        peakActive: BUCKETS.export.peakActive,
        completed: BUCKETS.export.completed,
        failed: BUCKETS.export.failed,
        activeTasks: [...BUCKETS.export.activeLabels],
        lastError: BUCKETS.export.lastError,
      },
      tts: {
        active: BUCKETS.tts.active,
        queued: BUCKETS.tts.waiters.length,
        max: BUCKETS.tts.maxConcurrent,
        peakActive: BUCKETS.tts.peakActive,
        completed: BUCKETS.tts.completed,
        failed: BUCKETS.tts.failed,
        activeTasks: [...BUCKETS.tts.activeLabels],
        lastError: BUCKETS.tts.lastError,
      },
    },
  };
}
