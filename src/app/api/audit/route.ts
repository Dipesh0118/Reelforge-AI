import { NextRequest, NextResponse } from "next/server";
import { readAuditByProjectId, readAuditLog, recordGenerationAudit } from "@/lib/audit";
import { requireAuth } from "@/lib/auth";
import type { VideoProject } from "@/types/studio";

export async function GET(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  const projectId = req.nextUrl.searchParams.get("projectId");
  if (projectId) {
    const found = readAuditByProjectId(projectId);
    if (!found) {
      return NextResponse.json({ error: "Audit record not found" }, { status: 404 });
    }
    return NextResponse.json({ audit: found });
  }
  const records = readAuditLog();
  return NextResponse.json({
    count: records.length,
    maxEntries: 20,
    audits: records,
  });
}

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      project?: VideoProject;
      providerNote?: string;
      imageSources?: Record<string, string>;
    };
    if (!body.project?.id) {
      return NextResponse.json({ error: "project is required" }, { status: 400 });
    }
    const audit = recordGenerationAudit({
      project: body.project,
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
