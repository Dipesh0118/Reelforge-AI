import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { NextRequest, NextResponse } from "next/server";
import { computeVisualAssetIdentity } from "@/lib/asset-store";
import { requireAuth } from "@/lib/auth";
import { readEnvBranding } from "@/lib/brand-profile";
import { callRenderMp4 } from "@/lib/intelligence-client";
import { isOwnerAuthorized, readDb, saveProjectVersion, updateProjectAtomic } from "@/lib/storage";
import { withResourceSlot } from "@/lib/resource-scheduler";
import { buildCanonicalTimeline, verifyPreviewExportParity } from "@/lib/timeline";
import type { FinalQaReport } from "@/types/studio";

const execFileAsync = promisify(execFile);

async function renderMp4LocallyViaVenv(project: Record<string, unknown>, projectId: string) {
  const intelDir = path.join(process.cwd(), "video-intelligence");
  const pyExe = path.join(intelDir, ".venv", "bin", "python");
  const outRel = `/api/media/exports/${projectId}.mp4`;
  const outAbs = path.join(process.cwd(), "data", "private_media", "exports", `${projectId}.mp4`);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tmpProjPath = path.join(process.cwd(), "data", "cache", `render_tmp_${projectId}.json`);
  fs.mkdirSync(path.dirname(tmpProjPath), { recursive: true });
  fs.writeFileSync(tmpProjPath, JSON.stringify(project), "utf-8");

  try {
    const pyScript = [
      "import json, sys",
      "from pathlib import Path",
      "from video_renderer import render_project_to_mp4",
      "from decision_engine.final_qa import inspect_final_mp4",
      "from decision_engine.parity_inspector import inspect_preview_export_visual_parity",
      "base_dir = Path(sys.argv[1])",
      "proj = json.loads(Path(sys.argv[2]).read_text('utf-8'))",
      "out_p = Path(sys.argv[3])",
      "rep = render_project_to_mp4(base_dir, proj, out_p)",
      "rep['visual_parity'] = inspect_preview_export_visual_parity(out_p, proj, rep)",
      "qa = inspect_final_mp4(out_p, proj, rep)",
      "print(json.dumps({'render_report': rep, 'final_qa': qa}))",
    ].join("\n");

    const { stdout } = await execFileAsync(pyExe, ["-c", pyScript, intelDir, tmpProjPath, outAbs], {
      cwd: intelDir,
      env: { ...process.env, PYTHONPATH: intelDir },
      timeout: 180000,
    });
    const parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
      render_report?: Record<string, unknown>;
      final_qa?: FinalQaReport;
    };
    return {
      ok: Boolean(parsed.final_qa?.passed ?? true),
      project_id: projectId,
      public_url: outRel,
      render_report: parsed.render_report || {},
      final_qa: parsed.final_qa,
      renderedOfflineFallback: true,
    };
  } finally {
    if (fs.existsSync(tmpProjPath)) {
      try {
        fs.unlinkSync(tmpProjPath);
      } catch {
        // ignore
      }
    }
  }
}

function applyTargetedExportRepair(
  project: Record<string, unknown> & {
    targetDurationSec?: number;
    totalDurationSec?: number;
    captionPosition?: "lower_safe" | "center_punch";
    musicMood?: string;
    brandProfile?: Record<string, unknown>;
    scenes: Array<{
      index: number;
      startSec: number;
      endSec: number;
      durationSec: number;
      headlineText: string;
      endScreenText?: string;
      wordTimings?: Array<{ startSec: number; endSec: number; word: string; isEmphasis?: boolean }>;
    }>;
  },
  hardFailures: Array<{ code: string; message?: string }>
): string[] {
  const actions: string[] = [];
  const codes = new Set(hardFailures.map((f) => f.code));

  if (codes.has("DURATION_CONTRACT_FAIL") && project.targetDurationSec && project.targetDurationSec > 0) {
    const outroSec = (project.brandProfile?.endingStrategy === "narrative_payoff") ? 0 : 2.4;
    const goal = Math.max(4, project.targetDurationSec - outroSec);
    const curTotal = Math.max(1, project.scenes.reduce((a, s) => a + s.durationSec, 0));
    const scale = goal / curTotal;
    let cursor = 0;
    project.scenes = project.scenes.map((sc) => {
      const nextDur = Math.max(2.0, Number((sc.durationSec * scale).toFixed(2)));
      const nextStart = Number(cursor.toFixed(2));
      const nextEnd = Number((cursor + nextDur).toFixed(2));
      cursor = nextEnd;
      return { ...sc, durationSec: nextDur, startSec: nextStart, endSec: nextEnd };
    });
    project.totalDurationSec = Number(cursor.toFixed(2));
    actions.push(`Rescaled scene timings cleanly toward ${goal.toFixed(1)}s target`);
  }

  if (codes.has("CAPTION_OVERFLOW") || codes.has("CAPTION_SAFE_AREA_COLLISION")) {
    project.captionPosition = "lower_safe";
    project.scenes = project.scenes.map((sc) => ({
      ...sc,
      headlineText: (sc.headlineText || "").slice(0, 62).trim(),
    }));
    actions.push("Trimmed long caption/headline text to <=62 chars inside lower_safe margin");
  }

  if (codes.has("AUDIO_CLIPPING") || codes.has("SILENT_AUDIO_TRACK")) {
    project.musicMood = "warm_ambient";
    actions.push("Switched music bed to low-gain warm_ambient with -16 LUFS master normalization");
  }

  if (codes.has("WEAK_EMPTY_ENDING") || codes.has("STATIC_FROZEN_SPAN")) {
    project.brandProfile = {
      ...(project.brandProfile || {}),
      endingStrategy: "branded_card",
    };
    if (project.scenes.length > 0) {
      const last = project.scenes[project.scenes.length - 1];
      last.endScreenText = last.endScreenText || "FOLLOW FOR PART 2";
    }
    actions.push("Enabled high-contrast branded outro payoff card");
  }

  return actions;
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      projectId?: string;
      // Scoped overrides (preferred): each gate requires its own explicit approval & reason
      sceneApprovalOverride?: { approved?: boolean; reason?: string };
      rightsOverride?: { approved?: boolean; reason?: string; assetIds?: string[] };
      technicalQaOverride?: { approved?: boolean; reason?: string };
      // Legacy backward-compatible override only when explicit overrideScopes are named
      allowHumanOverride?: boolean;
      overrideReason?: string;
      overrideScopes?: Array<"scene_approval" | "rights" | "technical_qa">;
    };
    const projectId = (body.projectId || "").trim();
    if (!projectId) {
      return NextResponse.json({ error: "projectId is required." }, { status: 400 });
    }

    const db = readDb(clientId);
    const pIdx = db.projects.findIndex((p) => p.id === projectId);
    if (pIdx === -1) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }

    const project = db.projects[pIdx];
    if (!isOwnerAuthorized(project.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }

    const legacyScopes = new Set(body.overrideScopes || []);
    const sceneOverrideReason =
      (body.sceneApprovalOverride?.approved && body.sceneApprovalOverride.reason?.trim()) ||
      (body.allowHumanOverride && legacyScopes.has("scene_approval") && body.overrideReason?.trim()) ||
      "";
    const rightsOverrideReason =
      (body.rightsOverride?.approved && body.rightsOverride.reason?.trim()) ||
      (body.allowHumanOverride && legacyScopes.has("rights") && body.overrideReason?.trim()) ||
      "";
    const qaOverrideReason =
      (body.technicalQaOverride?.approved && body.technicalQaOverride.reason?.trim()) ||
      (body.allowHumanOverride && legacyScopes.has("technical_qa") && body.overrideReason?.trim()) ||
      "";

    const overrideAuditEntries: NonNullable<typeof project.overrideAuditLog> = [];
    const nowIso = new Date().toISOString();

    // Gate 1: Strict scene approval state machine before MP4 export (stale overrides cannot pass)
    const hasValidAssetOverride = (s: (typeof project.scenes)[number]): boolean => {
      const ov = s.humanApprovedOverride;
      if (!ov || !ov.reason?.trim() || !ov.approvedBy?.trim() || !ov.timestamp?.trim()) return false;
      if (!s.generatedImageUrl || !ov.assetUrl || ov.assetUrl !== s.generatedImageUrl) return false;
      const currentIdentity = computeVisualAssetIdentity(s.generatedImageUrl);
      if (!currentIdentity.exists || !currentIdentity.assetHash) return false;
      if (!ov.assetHash || ov.assetHash !== currentIdentity.assetHash) return false;
      return true;
    };
    const unapprovedScenes = project.scenes.filter(
      (s) =>
        (s.approvalStatus !== "approved" && !hasValidAssetOverride(s)) ||
        (Boolean(s.humanApprovedOverride) && !hasValidAssetOverride(s))
    );
    if (unapprovedScenes.length > 0 && !sceneOverrideReason) {
      return NextResponse.json(
        {
          error: `${unapprovedScenes.length} scene(s) are not approved for export (${unapprovedScenes.map((s) => `#${s.index + 1}:${s.approvalStatus || "pending"}`).join(", ")}). Approve all scenes in Scene Review or supply sceneApprovalOverride.`,
          blockedByApprovalGate: true,
          requiredOverrideScope: "scene_approval",
          unapprovedSceneIndices: unapprovedScenes.map((s) => s.index),
        },
        { status: 409 }
      );
    }
    if (unapprovedScenes.length > 0 && sceneOverrideReason) {
      overrideAuditEntries.push({
        scope: "scene_approval",
        targetIds: unapprovedScenes.map((s) => s.id),
        reason: sceneOverrideReason,
        approvedBy: clientId || "creator",
        approvedAt: nowIso,
      });
    }

    // Gate 1b: Block export if any scene has an active rejected, failed, missing/deleted, hash-mismatched, or un-evaluated visual without valid immutable human override
    const unverifiedVisualScenes = project.scenes.filter((s) => {
      if (hasValidAssetOverride(s)) return false;
      if (
        s.visualRankingStatus === "rejected" ||
        s.visualRankingStatus === "not_evaluated" ||
        s.visualRankingStatus === "failed"
      ) {
        return true;
      }
      const isProceduralOrVideo =
        s.mlDecision?.op === "GENERATE_VIDEO" || s.mlDecision?.visual_plan?.visual_type === "canvas_diagram";
      if (!s.generatedImageUrl && !isProceduralOrVideo) {
        return true;
      }
      if (s.generatedImageUrl) {
        const currentIdentity = computeVisualAssetIdentity(s.generatedImageUrl);
        const isLocalAsset =
          s.generatedImageUrl.startsWith("/api/media/") || s.generatedImageUrl.startsWith("/generated/");
        if (isLocalAsset && !currentIdentity.exists) {
          return true;
        }
        if (
          s.visualEvaluationMeta?.evaluatedAssetHash &&
          currentIdentity.assetHash &&
          s.visualEvaluationMeta.evaluatedAssetHash !== currentIdentity.assetHash
        ) {
          return true;
        }
      }
      return false;
    });
    if (unverifiedVisualScenes.length > 0 && !sceneOverrideReason) {
      return NextResponse.json(
        {
          error: `${unverifiedVisualScenes.length} scene(s) have unverified/rejected/changed visuals (${unverifiedVisualScenes.map((s) => `#${s.index + 1}:${s.visualRankingStatus || "missing"}`).join(", ")}). Evaluate, replace, or explicitly approve before exporting.`,
          blockedByRejectedVisualGate: true,
          rejectedSceneIndices: unverifiedVisualScenes.map((s) => s.index),
        },
        { status: 409 }
      );
    }

    // Gate 2: Fail-closed Asset Rights & Copyright Compliance Gate across ALL used assets (verified provenance only, never descriptive source labels alone)
    const creatorRefDataUrls = new Set((project.referenceImages || []).map((r) => r.dataUrl).filter(Boolean));
    const creatorRefIds = new Set((project.referenceImages || []).map((r) => r.id).filter(Boolean));
    const hasClearedProvenance = (
      rights: { provenance?: string; status?: string; commercialAllowed?: boolean } | undefined,
      source: string | undefined,
      url: string | null | undefined,
      sceneRefId?: string | null,
      isTrustedInternalCanvas?: boolean
    ): boolean => {
      if (rights) {
        if (rights.provenance === "CREATOR_OWNED" || rights.status === "FIRST_PARTY") return true;
        if (rights.commercialAllowed && rights.status === "VERIFIED_COMMERCIAL") return true;
        return false;
      }
      // Creator reference assets must be verified against registered project.referenceImages (never by source label alone)
      if (url && creatorRefDataUrls.has(url)) return true;
      if (sceneRefId && creatorRefIds.has(sceneRefId) && (!url || url.startsWith("data:image/"))) return true;
      // Internal procedural canvas visuals are only trusted when no external URL is attached
      if (
        isTrustedInternalCanvas &&
        (source === "canvas_diagram" || source === "procedural_canvas" || source === "animated_explainer_canvas") &&
        (!url || url.startsWith("data:image/"))
      ) {
        return true;
      }
      return false;
    };

    const restrictedRightsViolations: Array<{
      sceneIndex: number;
      assetId: string;
      source: string;
      license: string;
      provenance: string;
      status: string;
    }> = [];
    const seenAssetIds = new Set<string>();
    const recordViolation = (v: {
      sceneIndex: number;
      assetId: string;
      source: string;
      license: string;
      provenance: string;
      status: string;
    }) => {
      if (seenAssetIds.has(v.assetId)) return;
      seenAssetIds.add(v.assetId);
      restrictedRightsViolations.push(v);
    };

    for (const scene of project.scenes) {
      const imgs = scene.sceneImages || [];
      for (const img of imgs) {
        if (!hasClearedProvenance(img.rights, img.source, img.url, scene.referenceImageId, Boolean(scene.preferCanvasDiagram || img.preferCanvasDiagram))) {
          recordViolation({
            sceneIndex: scene.index,
            assetId: img.rights?.assetId || img.url || `scene_${scene.index}_img`,
            source: img.rights?.provider || img.source || "unknown",
            license: img.rights?.license || "missing_rights_metadata",
            provenance: img.rights?.provenance || "UNKNOWN_ORIGIN",
            status: img.rights?.status || "UNKNOWN_LICENSE",
          });
        }
      }
      if (scene.generatedImageUrl) {
        const matchedImg = imgs.find((i) => i.url === scene.generatedImageUrl);
        if (!hasClearedProvenance(matchedImg?.rights, matchedImg?.source, scene.generatedImageUrl, scene.referenceImageId, Boolean(scene.preferCanvasDiagram))) {
          recordViolation({
            sceneIndex: scene.index,
            assetId: matchedImg?.rights?.assetId || scene.generatedImageUrl,
            source: matchedImg?.source || "unknown",
            license: matchedImg?.rights?.license || "missing_rights_metadata",
            provenance: matchedImg?.rights?.provenance || "UNKNOWN_ORIGIN",
            status: matchedImg?.rights?.status || "UNKNOWN_LICENSE",
          });
        }
      }
      for (const sub of scene.subBeatAssets || []) {
        if (sub.url) {
          const matchedSub = imgs.find((i) => i.url === sub.url);
          if (!hasClearedProvenance(matchedSub?.rights, sub.source || matchedSub?.source, sub.url, scene.referenceImageId, Boolean(scene.preferCanvasDiagram))) {
            recordViolation({
              sceneIndex: scene.index,
              assetId: matchedSub?.rights?.assetId || sub.url,
              source: sub.source || matchedSub?.source || "unknown",
              license: matchedSub?.rights?.license || "missing_rights_metadata",
              provenance: matchedSub?.rights?.provenance || "UNKNOWN_ORIGIN",
              status: matchedSub?.rights?.status || "UNKNOWN_LICENSE",
            });
          }
        }
      }
    }

    const approvedAssetIdSet = new Set(
      (body.rightsOverride?.assetIds || []).map((id) => id.trim()).filter(Boolean)
    );
    const uncoveredViolations = restrictedRightsViolations.filter((v) => {
      if (!rightsOverrideReason) return true;
      return !approvedAssetIdSet.has(v.assetId);
    });

    if (uncoveredViolations.length > 0) {
      return NextResponse.json(
        {
          error: `${uncoveredViolations.length} visual asset(s) failed commercial license clearance (${uncoveredViolations.map((v) => `Scene #${v.sceneIndex + 1}:${v.assetId}:${v.license}`).join(", ")}). Replace asset or supply rightsOverride with explicit assetIds and reason.`,
          blockedByRightsGate: true,
          requiredOverrideScope: "rights",
          rightsViolations: uncoveredViolations,
        },
        { status: 409 }
      );
    }

    const overriddenViolations = restrictedRightsViolations.filter(
      (v) => Boolean(rightsOverrideReason) && approvedAssetIdSet.has(v.assetId)
    );
    const recordedRightsOverrides = overriddenViolations.map((v) => ({
      assetId: v.assetId,
      approvedBy: clientId || "creator",
      reason: rightsOverrideReason,
      approvedAt: nowIso,
    }));
    if (recordedRightsOverrides.length > 0) {
      for (const ov of overriddenViolations) {
        overrideAuditEntries.push({
          scope: "rights",
          targetIds: [ov.assetId],
          reason: rightsOverrideReason,
          approvedBy: clientId || "creator",
          approvedAt: nowIso,
        });
      }
    }

    let workingProject = JSON.parse(JSON.stringify(project)) as typeof project;
    let projectWithTimeline = {
      ...workingProject,
      envBranding: readEnvBranding(),
      canonicalTimeline: buildCanonicalTimeline(workingProject),
    };

    // Always capture a pre-export restore snapshot so a creator can roll back even after a failed export
    saveProjectVersion(project, "Pre-export snapshot");

    const repairAttempts: Array<{ attempt: number; failedCodes: string[]; actions: string[]; failedRenderUrl?: string }> = [];
    let renderOut: Record<string, unknown> = {};
    let finalQa: FinalQaReport | undefined;
    let prevFailureSignature = "";

    await withResourceSlot("export", async () => {
      for (let pass = 0; pass <= 2; pass++) {
        try {
          renderOut = await callRenderMp4(projectWithTimeline as unknown as Record<string, unknown>);
        } catch {
          renderOut = await renderMp4LocallyViaVenv(projectWithTimeline as unknown as Record<string, unknown>, projectId);
        }
        finalQa = renderOut.final_qa as FinalQaReport | undefined;
        if (!finalQa || finalQa.passed || pass === 2) {
          break;
        }

        // Preserve the failed render artifact & stop if exact same failure signature repeats across retries
        const curSignature = (finalQa.hardFailures || []).map((f) => f.code).sort().join(",");
        let archivedRel: string | undefined;
        const srcMp4 = path.join(process.cwd(), "data", "private_media", "exports", `${projectId}.mp4`);
        if (fs.existsSync(srcMp4)) {
          archivedRel = `/api/media/exports/${projectId}_failed_pass${pass + 1}.mp4`;
          try {
            fs.copyFileSync(srcMp4, path.join(process.cwd(), "data", "private_media", "exports", `${projectId}_failed_pass${pass + 1}.mp4`));
          } catch {
            archivedRel = undefined;
          }
        }
        if (prevFailureSignature && prevFailureSignature === curSignature) {
          break;
        }
        prevFailureSignature = curSignature;

        if (pass === 0) {
          saveProjectVersion(project, "Pre-export auto-repair baseline");
        }

        const actions = applyTargetedExportRepair(
          workingProject as unknown as Parameters<typeof applyTargetedExportRepair>[0],
          finalQa.hardFailures || []
        );
        if (actions.length === 0) {
          break;
        }
        repairAttempts.push({
          attempt: pass + 1,
          failedCodes: (finalQa.hardFailures || []).map((f) => f.code),
          actions,
          failedRenderUrl: archivedRel,
        });
        projectWithTimeline = {
          ...workingProject,
          envBranding: readEnvBranding(),
          canonicalTimeline: buildCanonicalTimeline(workingProject),
        };
      }
    });

    const NON_OVERRIDABLE_QA_CODES = new Set([
      "CORRUPT_OR_EMPTY_OUTPUT",
      "DURATION_CONTRACT_FAIL",
      "MISSING_AUDIO_TRACK",
      "SILENT_AUDIO_TRACK",
    ]);
    const hasNonOverridableFailure = Boolean(
      finalQa && !finalQa.passed && (finalQa.hardFailures || []).some((f) => NON_OVERRIDABLE_QA_CODES.has(f.code))
    );
    const canOverrideQa = Boolean(qaOverrideReason && !hasNonOverridableFailure);
    if (finalQa && !finalQa.passed && canOverrideQa) {
      overrideAuditEntries.push({
        scope: "technical_qa",
        targetIds: (finalQa.hardFailures || []).map((f) => f.code),
        reason: qaOverrideReason,
        approvedBy: clientId || "creator",
        approvedAt: new Date().toISOString(),
      });
    }

    // Persist ONLY export/QA/override metadata atomically onto latest project revision (never overwriting concurrent scene edits)
    const renderManifest = projectWithTimeline.scenes.map((sc) => {
      const iden = computeVisualAssetIdentity(sc.generatedImageUrl);
      return {
        sceneId: sc.id,
        sceneIndex: sc.index,
        finalAssetUrl: sc.generatedImageUrl || null,
        finalAssetId: iden.assetId,
        finalAssetHash: iden.assetHash,
        referenceImageId: sc.referenceImageId || null,
      };
    });

    const savedProject = await updateProjectAtomic(
      projectId,
      (latest) => {
        const reconciledRefs = (latest.referenceImages || []).map((ref) => {
          const refAssetUrl = ref.normalizedAssetUrl || ref.dataUrl;
          const usedInScenes = renderManifest
            .filter((m) => m.referenceImageId === ref.id && m.finalAssetUrl === refAssetUrl && m.finalAssetHash)
            .map((m) => m.sceneId);
          if (usedInScenes.length > 0) {
            return { ...ref, processingStatus: "USED" as const, finalSceneIds: usedInScenes };
          }
          if (ref.processingStatus === "USED" || ref.processingStatus === "APPROVED") {
            return { ...ref, processingStatus: "IGNORED" as const, finalSceneIds: [] };
          }
          return ref;
        });
        return {
          ...latest,
          referenceImages: reconciledRefs,
          finalQaReport: finalQa,
          rightsOverrides: [...(latest.rightsOverrides || []), ...recordedRightsOverrides],
          overrideAuditLog: [...(latest.overrideAuditLog || []), ...overrideAuditEntries],
          exportedCount: (latest.exportedCount || 0) + (finalQa && !finalQa.passed && !canOverrideQa ? 0 : 1),
          executionHistory: [
            ...(latest.executionHistory || []),
            ...(repairAttempts.length > 0
              ? [{ timestamp: new Date().toISOString(), stage: "AUTO_REPAIR_QA", message: `Applied ${repairAttempts.length} automatic repair pass(es): ${repairAttempts.map((r) => r.actions.join("; ")).join(" | ")}` }]
              : []),
          ],
        };
      },
      { ownerClientId: clientId }
    );

    const parityReport = verifyPreviewExportParity(
      projectWithTimeline,
      (renderOut.render_report as Record<string, unknown>) || {}
    );

    if (finalQa && !finalQa.passed && !canOverrideQa) {
      return NextResponse.json(
        {
          error: `Final MP4 QA failed (${finalQa.hardFailures.map((f) => f.code).join(", ")}) after ${repairAttempts.length} repair attempt(s).${hasNonOverridableFailure ? " Contains non-overridable failure." : ""}`,
          blockedByFinalQa: true,
          nonOverridable: hasNonOverridableFailure,
          requiredOverrideScope: hasNonOverridableFailure ? undefined : "technical_qa",
          repairAttempts,
          parityReport,
          renderManifest,
          ...renderOut,
        },
        { status: 422 }
      );
    }

    return NextResponse.json({
      ...renderOut,
      repairAttempts,
      parityReport,
      renderManifest,
      project: savedProject,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "MP4 export failed" },
      { status: 500 }
    );
  }
}
