import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, requireAuth } from "@/lib/auth";
import {
  appendJobLog,
  findJobByIdempotencyKey,
  getJobRecord,
  registerJobAbortController,
  saveJobRecord,
} from "@/lib/job-manager";
import { withResourceSlot } from "@/lib/resource-scheduler";
import {
  computeOrchestrationIdempotencyKey,
  executeOrchestratedGeneration,
  type OrchestratedGenerateParams,
} from "@/lib/video-orchestrator";

/**
 * Compatibility endpoint unified with `/api/jobs`.
 * By default returns immediately (HTTP 202) with `{ job, jobId, deduplicated }` so callers can poll
 * `/api/jobs/[jobId]` or cancel via `PATCH /api/jobs/[jobId]` while generation is running.
 * Pass `sync: true` only for explicit synchronous callers.
 */
export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  const limited = checkRateLimit(clientId, "jobs_create", 25, 60_000);
  if (limited) return limited;

  try {
    const body = (await req.json()) as OrchestratedGenerateParams & { sync?: boolean };
    const ideaOrScript = (body.ideaOrScript || "").trim();
    if (!ideaOrScript) {
      return NextResponse.json({ error: "Please enter an idea or script." }, { status: 400 });
    }

    const voiceSpeed = Math.max(0.88, Math.min(1.12, Number(body.voiceSpeed) || 1.0));
    const idempotencyKey = computeOrchestrationIdempotencyKey({
      ...body,
      voiceSpeed,
      ownerClientId: clientId,
    });

    if (!body.forceFresh && !body.sync) {
      const existing = findJobByIdempotencyKey(idempotencyKey);
      if (existing) {
        return NextResponse.json({ job: existing, jobId: existing.jobId, deduplicated: true });
      }
    }

    const jobId = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const initialJob = saveJobRecord({
      jobId,
      idempotencyKey,
      ownerClientId: clientId,
      status: "PENDING",
      progressPercent: 5,
      currentStep: "Queued for ML Intelligence Analysis",
      requestPayload: {
        title: ideaOrScript.split("\n")[0]?.slice(0, 80) || "Untitled",
        platform: body.platform || "instagram_reels",
        scriptMode: body.scriptMode || "auto_expand",
      },
      usedFallback: false,
      warnings: [],
      executionLogs: [
        {
          timestamp: now,
          stage: "PENDING",
          message: "Orchestration job created via /api/generate.",
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    const jobAbortController = new AbortController();
    const unregisterAbort = registerJobAbortController(jobId, jobAbortController);

    const runPromise = withResourceSlot(
      "job",
      () =>
        executeOrchestratedGeneration({
          ...body,
          voiceSpeed,
          jobId,
          ownerClientId: clientId,
          signal: jobAbortController.signal,
        }),
      {
        label: jobId,
        signal: jobAbortController.signal,
        isCancelled: () => getJobRecord(jobId)?.status === "CANCELLED",
      }
    )
      .catch((err) => {
        const msg = err instanceof Error ? err.message : "Orchestration failed";
        appendJobLog(
          jobId,
          { stage: msg.toLowerCase().includes("cancel") ? "CANCELLED" : "FAILED", message: msg },
          {
            status: msg.toLowerCase().includes("cancel") ? "CANCELLED" : "FAILED",
            error: msg,
            currentStep: msg.toLowerCase().includes("cancel") ? "Cancelled" : "Failed",
          }
        );
        throw err;
      })
      .finally(() => {
        unregisterAbort();
      });

    if (body.sync) {
      const orchestrated = await runPromise;
      return NextResponse.json({ ...orchestrated, jobId });
    }

    // Prevent unhandled rejection warning in async background mode
    void runPromise.catch(() => {});
    return NextResponse.json({ job: initialJob, jobId, deduplicated: false }, { status: 202 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to generate video";
    const status = msg.toLowerCase().includes("cancel") ? 499 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
