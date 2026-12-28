import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import {
  ConcurrencyConflictError,
  computeProjectVersionDiff,
  listProjectVersions,
  readDb,
  restoreProjectVersion,
  saveProjectVersion,
  withProjectWriteLock,
} from "@/lib/storage";

export async function GET(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  const projectId = (req.nextUrl.searchParams.get("projectId") || "").trim();
  if (!projectId) {
    return NextResponse.json({ error: "projectId is required" }, { status: 400 });
  }
  const diffVersionId = (req.nextUrl.searchParams.get("diffVersionId") || "").trim();
  if (diffVersionId) {
    const diff = computeProjectVersionDiff(projectId, diffVersionId, clientId);
    if (!diff) {
      return NextResponse.json({ error: "Version snapshot not found for diff" }, { status: 404 });
    }
    return NextResponse.json({ projectId, diff });
  }
  const versions = listProjectVersions(projectId, clientId);
  return NextResponse.json({ projectId, versions });
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      action?: "save" | "restore";
      projectId?: string;
      versionId?: string;
      label?: string;
      preserveCurrentLocks?: boolean;
      expectedRevision?: number;
      expectedUpdatedAt?: string;
    };
    const projectId = (body.projectId || "").trim();
    if (!projectId) {
      return NextResponse.json({ error: "projectId is required" }, { status: 400 });
    }

    if (body.action === "restore") {
      if (!body.versionId) {
        return NextResponse.json({ error: "versionId is required to restore" }, { status: 400 });
      }
      const result = await restoreProjectVersion(projectId, body.versionId, clientId, {
        preserveCurrentLocks: body.preserveCurrentLocks ?? true,
        expectedRevision: body.expectedRevision,
        expectedUpdatedAt: body.expectedUpdatedAt,
      });
      if (!result) {
        return NextResponse.json({ error: "Version snapshot not found or forbidden" }, { status: 404 });
      }
      return NextResponse.json({
        restored: true,
        project: result.project,
        preRollbackVersionId: result.preRollbackVersionId,
        restoredVersionId: result.restoredVersionId,
        missingAssets: result.missingAssets,
        preservedLockedSceneIds: result.preservedLockedSceneIds,
        versions: listProjectVersions(projectId, clientId),
      });
    }

    const db = readDb(clientId);
    const project = db.projects.find((p) => p.id === projectId);
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const snapshot = saveProjectVersion(project, body.label || "Manual snapshot");
    return NextResponse.json({
      saved: true,
      versionId: snapshot.versionId,
      versions: listProjectVersions(projectId, clientId),
    });
  } catch (err) {
    if (err instanceof ConcurrencyConflictError) {
      return NextResponse.json({ error: err.message, conflict: true }, { status: 409 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Version operation failed" },
      { status: 500 }
    );
  }
}
