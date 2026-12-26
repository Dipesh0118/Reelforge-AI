import { NextRequest, NextResponse } from "next/server";
import { readAuditByProjectId, readAuditLog, recordGenerationAudit } from "@/lib/audit";
import { requireAuth } from "@/lib/auth";
import { isOwnerAuthorized, readDb } from "@/lib/storage";
import type { VideoProject } from "@/types/studio";

export async function GET(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const projectId = req.nextUrl.searchParams.get("projectId");
  if (projectId) {
    const rawFound = readAuditByProjectId(projectId);
    if (!rawFound) {
      return NextResponse.json({ error: "Audit record not found" }, { status: 404 });
    }
    if (!isOwnerAuthorized(rawFound.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: audit record belongs to another client." }, { status: 403 });
    }
    return NextResponse.json({ audit: rawFound });
  }
  const records = readAuditLog(clientId);
  return NextResponse.json({
    count: records.length,
    maxEntries: 20,
    audits: records,
  });
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      project?: VideoProject;
      projectId?: string;
      providerNote?: string;
      imageSources?: Record<string, string>;
    };
    const requestedId = (body.projectId || body.project?.id || "").trim();
    if (!requestedId) {
      return NextResponse.json({ error: "projectId is required" }, { status: 400 });
    }
    // Look up authoritative stored project and verify ownership (never trust client-supplied project object)
    const db = readDb();
    const stored = db.projects.find((p) => p.id === requestedId);
    if (!stored) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (!isOwnerAuthorized(stored.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }
    const audit = recordGenerationAudit({
      project: stored,
      providerNote: body.providerNote || "Manual audit post",
      imageSources: body.imageSources,
    });
    return NextResponse.json({ ok: true, audit });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to record audit" },
      { status: 500 }
    );
  }
}
