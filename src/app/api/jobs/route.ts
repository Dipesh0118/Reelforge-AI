import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, requireAuth } from "@/lib/auth";
import { findJobByIdempotencyKey, listRecentJobs, saveJobRecord, appendJobLog } from "@/lib/job-manager";
import { withResourceSlot } from "@/lib/resource-scheduler";
import {
  computeOrchestrationIdempotencyKey,
  executeOrchestratedGeneration,
  type OrchestratedGenerateParams,
} from "@/lib/video-orchestrator";

export async function GET(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  return NextResponse.json({ jobs: listRecentJobs(20, clientId) });
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const limited = checkRateLimit(clientId, "jobs_create", 25, 60_000);
  if (limited) return limited;
  try {
    const body = (await req.json()) as OrchestratedGenerateParams;
    const ideaOrScript = (body.ideaOrScript || "").trim();
    if (!ideaOrScript) {
      return NextResponse.json({ error: "Please enter an idea or script." }, { status: 400 });
    }

    const idempotencyKey = computeOrchestrationIdempotencyKey({ ...body, ownerClientId: clientId });
    if (!body.forceFresh) {
      const existing = findJobByIdempotencyKey(idempotencyKey);
      if (existing) {
        return NextResponse.json({
          job: existing,
          deduplicated: true,
        });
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
          message: "Persistent orchestration job created.",
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    // Launch serialized Apple Silicon background job via resource semaphore
    void withResourceSlot("job", () =>
      executeOrchestratedGeneration({ ...body, jobId, ownerClientId: clientId })
    ).catch((err) => {
      const msg = err instanceof Error ? err.message : "Orchestration failed";
      appendJobLog(
        jobId,
        { stage: "FAILED", message: msg },
        { status: msg.includes("cancelled") ? "CANCELLED" : "FAILED", error: msg, currentStep: "Failed" }
      );
    });

    return NextResponse.json({ job: initialJob, deduplicated: false }, { status: 202 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to start generation job" },
      { status: 500 }
    );
  }
}
