import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { readEnvBranding } from "@/lib/brand-profile";
import { cancelJob, getJobRecord, saveJobRecord } from "@/lib/job-manager";
import { readDb } from "@/lib/storage";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const { jobId } = await context.params;
  let job = getJobRecord(jobId);
  if (!job) {
    return NextResponse.json({ error: "Job not found." }, { status: 404 });
  }
  if (clientId && (!job.ownerClientId || job.ownerClientId !== clientId)) {
    return NextResponse.json({ error: "Forbidden: job belongs to another client." }, { status: 403 });
  }

  // Detect stale interrupted jobs after unexpected process restart (> 4 min stalled mid-flight)
  const inFlight = ["PENDING", "ANALYZING", "PLANNING", "GENERATING", "EVALUATING", "REGENERATING", "RENDERING"].includes(
    job.status
  );
  const ageMs = Date.now() - new Date(job.updatedAt).getTime();
  if (inFlight && ageMs > 4 * 60 * 1000) {
    job = saveJobRecord({
      ...job,
      status: "INTERRUPTED",
      currentStep: "Interrupted (recoverable)",
      error: "Job exceeded execution window or server restarted mid-flight.",
    });
  }

  const project = job.projectId
    ? readDb().projects.find((p) => p.id === job.projectId) || null
    : null;
  if (project && clientId && (!project.ownerClientId || project.ownerClientId !== clientId)) {
    return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
  }
  return NextResponse.json({
    job,
    project: project ? { ...project, envBranding: readEnvBranding() } : null,
  });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const { jobId } = await context.params;
  const existing = getJobRecord(jobId);
  if (!existing) {
    return NextResponse.json({ error: "Job not found." }, { status: 404 });
  }
  if (clientId && (!existing.ownerClientId || existing.ownerClientId !== clientId)) {
    return NextResponse.json({ error: "Forbidden: job belongs to another client." }, { status: 403 });
  }
  const body = (await req.json()) as { action?: "cancel" };
  if (body.action === "cancel") {
    const cancelled = await cancelJob(jobId);
    if (!cancelled) {
      return NextResponse.json({ error: "Job not found." }, { status: 404 });
    }
    return NextResponse.json({ job: cancelled });
  }
  return NextResponse.json({ error: "Unsupported job action." }, { status: 400 });
}
