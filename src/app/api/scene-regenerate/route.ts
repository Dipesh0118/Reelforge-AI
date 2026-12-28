import { NextRequest, NextResponse } from "next/server";
import { computeVisualAssetIdentity, readPublicVisualAsBase64 } from "@/lib/asset-store";
import { requireAuth } from "@/lib/auth";
import { evaluateGeneratedKeyframe } from "@/lib/media-generation-router";
import { computeWordTimings } from "@/lib/rl-engine";
import {
  ConcurrencyConflictError,
  isOwnerAuthorized,
  readDb,
  updateProjectAtomic,
} from "@/lib/storage";
import { buildCanonicalTimeline, EXPORT_PLATFORM_PROFILES } from "@/lib/timeline";
import { regenerateSingleSceneVisual } from "@/lib/visual-fetcher";
import { synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import type { AnimationPreset, PlatformTarget, VideoScene } from "@/types/studio";

function recomputeTimelineCursors(scenes: VideoScene[]): { scenes: VideoScene[]; totalDurationSec: number } {
  let cursor = 0;
  const next = scenes.map((sc, idx) => {
    const dur = Math.max(1.5, Number(sc.durationSec || 4.0));
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + dur).toFixed(2));
    cursor = endSec;
    const prevStart = sc.startSec || 0;
    const delta = startSec - prevStart;
    const wordTimings =
      sc.wordTimings && sc.wordTimings.length > 0
        ? sc.wordTimings.map((wt) => ({
            ...wt,
            startSec: Number((wt.startSec + delta).toFixed(3)),
            endSec: Number((wt.endSec + delta).toFixed(3)),
          }))
        : computeWordTimings(sc.voiceoverText, startSec, dur, sc.emphasisWords || []);
    return {
      ...sc,
      index: idx,
      startSec,
      endSec,
      durationSec: dur,
      wordTimings,
    };
  });
  return { scenes: next, totalDurationSec: Number(cursor.toFixed(2)) };
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      projectId?: string;
      sceneId?: string;
      mode?: "visual" | "narration" | "animation" | "reorder" | "lock" | "update" | "export_profile" | "select_candidate" | "restore_visual" | "retry_eval" | "manual_override";
      direction?: "up" | "down";
      candidateUrl?: string;
      overrideReason?: string;
      volume?: number;
      muted?: boolean;
      headlineText?: string;
      voiceoverText?: string;
      visualPrompt?: string;
      endScreenText?: string;
      durationSec?: number;
      refreshVisual?: boolean;
      reSyncAudio?: boolean;
      animation?: AnimationPreset;
      exportProfile?: PlatformTarget;
      expectedRevision?: number;
      expectedUpdatedAt?: string;
    };

    const projectId = (body.projectId || "").trim();
    if (!projectId) {
      return NextResponse.json({ error: "projectId is required" }, { status: 400 });
    }

    const db = readDb(clientId);
    const project = db.projects.find((p) => p.id === projectId);
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (!isOwnerAuthorized(project.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }
    const baseRevision = project.revision || 0;
    if (body.expectedRevision !== undefined && baseRevision !== body.expectedRevision) {
      throw new ConcurrencyConflictError(
        `Stale project revision ${body.expectedRevision}; latest is ${baseRevision}.`
      );
    }
    if (body.expectedUpdatedAt && project.updatedAt !== body.expectedUpdatedAt) {
      throw new ConcurrencyConflictError(
        `Project modified concurrently (expected ${body.expectedUpdatedAt}, found ${project.updatedAt}).`
      );
    }

    if (body.mode === "export_profile" && body.exportProfile) {
      const prof = EXPORT_PLATFORM_PROFILES[body.exportProfile];
      const exportProfile = body.exportProfile;
      const updated = await updateProjectAtomic(
        projectId,
        (latest) => {
          const next = {
            ...latest,
            platform: exportProfile,
            exportProfile,
            brandProfile: latest.brandProfile
              ? {
                  ...latest.brandProfile,
                  safeAreaTopPx: prof.safeAreaTopPx,
                  safeAreaBottomPx: prof.safeAreaBottomPx,
                }
              : latest.brandProfile,
          };
          next.canonicalTimeline = buildCanonicalTimeline(next);
          return next;
        },
        {
          ownerClientId: clientId,
          expectedRevision: body.expectedRevision ?? baseRevision,
          expectedUpdatedAt: body.expectedUpdatedAt,
          snapshotLabel: "Before export_profile",
        }
      );
      return NextResponse.json({ project: updated });
    }

    const sceneId = (body.sceneId || "").trim();
    const sIdx = project.scenes.findIndex((s) => s.id === sceneId);
    if (sIdx === -1) {
      return NextResponse.json({ error: "Scene not found in project" }, { status: 404 });
    }

    // Perform potentially slow visual/TTS operations OUTSIDE any filesystem lock
    const scenes = [...project.scenes];
    const target = scenes[sIdx];

    if (body.mode === "lock") {
      scenes[sIdx] = { ...target, lockedByUser: !target.lockedByUser };
    } else if (body.mode === "reorder") {
      const swapIdx = body.direction === "up" ? sIdx - 1 : sIdx + 1;
      if (swapIdx < 0 || swapIdx >= scenes.length) {
        return NextResponse.json({ error: "Cannot move scene beyond timeline boundary" }, { status: 400 });
      }
      if (target.lockedByUser || scenes[swapIdx].lockedByUser) {
        return NextResponse.json({ error: "Unlock both scenes before reordering" }, { status: 409 });
      }
      const tmp = scenes[swapIdx];
      scenes[swapIdx] = target;
      scenes[sIdx] = tmp;
    } else if (body.mode === "select_candidate" && body.candidateUrl) {
      const pickedUrl = body.candidateUrl.trim();
      const candidate = (target.visualCandidates || []).find((c) => c.url === pickedUrl);
      const existingSub = (target.sceneImages || []).find((im) => im.url === pickedUrl);
      const nextPrimary = {
        url: pickedUrl,
        keywords: candidate?.keywords || existingSub?.keywords || target.searchKeywords || target.headlineText,
        source: candidate?.provider || existingSub?.source || "selected_candidate",
        rankingStatus: candidate?.rankingStatus || existingSub?.rankingStatus || target.visualRankingStatus,
        rights: candidate?.rights || existingSub?.rights,
      };
      const restSubs = (target.sceneImages || []).filter((im) => im.url !== pickedUrl);
      scenes[sIdx] = {
        ...target,
        originalGeneratedImageUrl: target.originalGeneratedImageUrl || target.generatedImageUrl || null,
        generatedImageUrl: pickedUrl,
        visualRankingStatus: nextPrimary.rankingStatus,
        humanApprovedOverride: undefined,
        approvalStatus: nextPrimary.rankingStatus === "ml_approved" ? "approved" : "awaiting_review",
        sceneImages: [nextPrimary, ...restSubs],
      };
    } else if (body.mode === "restore_visual") {
      if (!target.originalGeneratedImageUrl) {
        return NextResponse.json({ error: "No original visual recorded to restore" }, { status: 400 });
      }
      scenes[sIdx] = {
        ...target,
        generatedImageUrl: target.originalGeneratedImageUrl,
        humanApprovedOverride: undefined,
        approvalStatus: "awaiting_review",
      };
    } else if (body.mode === "retry_eval") {
      const evaluatedUrl = target.generatedImageUrl || null;
      const evaluatedIdentity = computeVisualAssetIdentity(evaluatedUrl);
      const b64 = readPublicVisualAsBase64(evaluatedUrl);
      if (!b64 || !evaluatedIdentity.exists) {
        scenes[sIdx] = {
          ...target,
          visualRankingStatus: "not_evaluated",
          approvalStatus: "awaiting_review",
          humanApprovedOverride: undefined,
          visualEvaluationMeta: {
            evaluatedAssetHash: evaluatedIdentity.assetHash,
            evaluatedAssetUrl: evaluatedUrl,
            evaluatorModel: "gpt-4o-mini",
            evaluatorVersion: "vision_multidim_v3",
            evaluatedAt: new Date().toISOString(),
          },
        };
      } else {
        const rawB64 = b64.includes(",") ? b64.split(",", 2)[1] : b64;
        const evalRes = await evaluateGeneratedKeyframe(Buffer.from(rawB64, "base64"), target);
        const nextRank = evalRes.evaluated ? (evalRes.approved ? "ml_approved" : "rejected") : "not_evaluated";
        scenes[sIdx] = {
          ...target,
          visualRankingStatus: nextRank,
          approvalStatus: nextRank === "ml_approved" ? "approved" : "awaiting_review",
          humanApprovedOverride: undefined,
          visualEvaluationMeta: {
            evaluatedAssetHash: evaluatedIdentity.assetHash,
            evaluatedAssetUrl: evaluatedUrl,
            evaluatorModel: evalRes.evaluatorModel,
            evaluatorVersion: evalRes.evaluatorVersion,
            evaluatedAt: evalRes.evaluatedAt,
            dimensions: evalRes.dimensions,
          },
          mlDecision: target.mlDecision
            ? { ...target.mlDecision, reason: `Re-evaluation: ${evalRes.reason}` }
            : target.mlDecision,
        };
      }
      const evaluatedScenePatch = scenes[sIdx];
      const updatedProject = await updateProjectAtomic(
        projectId,
        (latest) => {
          const latestIdx = latest.scenes.findIndex((s) => s.id === sceneId);
          if (latestIdx === -1) {
            throw new ConcurrencyConflictError("Scene was deleted while evaluation was running.");
          }
          const latestScene = latest.scenes[latestIdx];
          const latestIdentity = computeVisualAssetIdentity(latestScene.generatedImageUrl);
          if (
            (latestScene.generatedImageUrl || null) !== evaluatedUrl ||
            latestIdentity.assetHash !== evaluatedIdentity.assetHash
          ) {
            throw new ConcurrencyConflictError(
              "Scene visual changed while evaluation was running; stale evaluation discarded."
            );
          }
          const nextScenes = [...latest.scenes];
          nextScenes[latestIdx] = {
            ...latestScene,
            visualRankingStatus: evaluatedScenePatch.visualRankingStatus,
            approvalStatus: evaluatedScenePatch.approvalStatus,
            humanApprovedOverride: undefined,
            visualEvaluationMeta: evaluatedScenePatch.visualEvaluationMeta,
            mlDecision: evaluatedScenePatch.mlDecision,
          };
          const next = { ...latest, scenes: nextScenes };
          next.canonicalTimeline = buildCanonicalTimeline(next);
          return next;
        },
        {
          ownerClientId: clientId,
          expectedRevision: body.expectedRevision ?? baseRevision,
          expectedUpdatedAt: body.expectedUpdatedAt,
          snapshotLabel: "Before retry_eval",
        }
      );
      return NextResponse.json({
        project: updatedProject,
        mode: "retry_eval",
        sceneId,
      });
    } else if (body.mode === "manual_override") {
      const reason = (body.overrideReason || "").trim();
      if (reason.length < 4) {
        return NextResponse.json({ error: "overrideReason (min 4 chars) is required for manual approval." }, { status: 400 });
      }
      const assetIdentity = computeVisualAssetIdentity(target.generatedImageUrl);
      if (!target.generatedImageUrl || !assetIdentity.exists || !assetIdentity.assetHash) {
        return NextResponse.json(
          { error: "Cannot manually approve a missing or unreadable visual asset." },
          { status: 400 }
        );
      }
      const overrideRecord = {
        approvedBy: clientId || "creator",
        reason,
        timestamp: new Date().toISOString(),
        assetUrl: target.generatedImageUrl,
        assetHash: assetIdentity.assetHash,
        assetId: assetIdentity.assetId,
        originalRankingStatus: target.visualRankingStatus,
      };
      const updatedProject = await updateProjectAtomic(
        projectId,
        (latest) => {
          const latestIdx = latest.scenes.findIndex((s) => s.id === sceneId);
          if (latestIdx === -1) {
            throw new ConcurrencyConflictError("Scene was deleted before manual override could be saved.");
          }
          const latestScene = latest.scenes[latestIdx];
          const latestIdentity = computeVisualAssetIdentity(latestScene.generatedImageUrl);
          if (
            latestScene.generatedImageUrl !== overrideRecord.assetUrl ||
            latestIdentity.assetHash !== overrideRecord.assetHash
          ) {
            throw new ConcurrencyConflictError("Scene asset changed before manual override could be saved.");
          }
          const nextScenes = [...latest.scenes];
          nextScenes[latestIdx] = {
            ...latestScene,
            approvalStatus: "approved",
            humanApprovedOverride: overrideRecord,
          };
          const next = { ...latest, scenes: nextScenes };
          next.canonicalTimeline = buildCanonicalTimeline(next);
          return next;
        },
        {
          ownerClientId: clientId,
          expectedRevision: body.expectedRevision ?? baseRevision,
          expectedUpdatedAt: body.expectedUpdatedAt,
          snapshotLabel: "Before manual_override",
        }
      );
      return NextResponse.json({
        project: updatedProject,
        mode: "manual_override",
        sceneId,
      });
    } else if (body.mode === "visual") {
      const refreshed = await regenerateSingleSceneVisual(target, project.title);
      scenes[sIdx] = {
        ...refreshed.scene,
        regenerationCount: (target.regenerationCount || 0) + 1,
        humanApprovedOverride: undefined,
        approvalStatus: refreshed.scene.visualRankingStatus === "ml_approved" ? "approved" : "awaiting_review",
      };
      } else if (body.mode === "narration") {
        const nextText = (body.voiceoverText ?? target.voiceoverText).trim();
        const synth = await synthesizeSceneVoiceover({
          sceneId: `${target.id}_regen_${Date.now().toString(36)}`,
          text: nextText,
          emphasisWords: target.emphasisWords,
          mood: project.voiceover.mood,
          speed: project.voiceover.speed,
        });
        const nextDur =
          synth.durationSec && synth.durationSec > 1.2
            ? Number((synth.durationSec + 0.12).toFixed(2))
            : Math.max(2.0, Number(body.durationSec || target.durationSec));
        const timings =
          synth.wordTimings && synth.wordTimings.length > 0
            ? synth.wordTimings.map((wt) => ({
                ...wt,
                startSec: Number(((target.startSec || 0) + wt.startSec).toFixed(3)),
                endSec: Number(((target.startSec || 0) + wt.endSec).toFixed(3)),
              }))
            : computeWordTimings(nextText, target.startSec || 0, nextDur, target.emphasisWords || []);
        scenes[sIdx] = {
          ...target,
          voiceoverText: nextText,
          audioUrl: synth.audioUrl ?? target.audioUrl,
          audioDurationSec: synth.durationSec ?? target.audioDurationSec,
          durationSec: nextDur,
          wordTimings: timings,
        };
      } else if (body.mode === "animation") {
        const presets: AnimationPreset[] = [
          "ken_burns_zoom",
          "cinematic_push",
          "parallax_pan_right",
          "parallax_pan_left",
          "whip_zoom_punch",
          "floating_3d_tilt",
          "glitch_pulse",
        ];
        const nextAnim =
          body.animation || presets[(presets.indexOf(target.animation) + 1) % presets.length];
        scenes[sIdx] = {
          ...target,
          animation: nextAnim,
          motionIntensity: Math.min(2.0, Math.max(0.7, Number((target.motionIntensity + 0.15).toFixed(2)))),
        };
      } else {
        const nextHeadline = body.headlineText !== undefined ? body.headlineText.trim() : target.headlineText;
        const nextVo = body.voiceoverText !== undefined ? body.voiceoverText.trim() : target.voiceoverText;
        const nextVisual = body.visualPrompt !== undefined ? body.visualPrompt.trim() : target.visualPrompt;
        const nextEndScreen = body.endScreenText !== undefined ? body.endScreenText.trim() : target.endScreenText;
        const voChanged = nextVo !== target.voiceoverText;
        const visualChanged = nextVisual !== target.visualPrompt;

        let nextAudioUrl = target.audioUrl;
        let nextAudioDur = target.audioDurationSec;
        let nextDur =
          body.durationSec !== undefined ? Math.max(1.5, Number(body.durationSec)) : target.durationSec;
        let nextTimings = target.wordTimings;

        if (voChanged || body.reSyncAudio) {
          const synth = await synthesizeSceneVoiceover({
            sceneId: `${target.id}_edit_${Date.now().toString(36)}`,
            text: nextVo,
            emphasisWords: target.emphasisWords,
            mood: project.voiceover.mood,
            speed: project.voiceover.speed,
          });
          if (synth.audioUrl) nextAudioUrl = synth.audioUrl;
          if (synth.durationSec && synth.durationSec > 1.2) {
            nextAudioDur = synth.durationSec;
            if (body.durationSec === undefined) {
              nextDur = Number((synth.durationSec + 0.12).toFixed(2));
            }
          }
          nextTimings =
            synth.wordTimings && synth.wordTimings.length > 0
              ? synth.wordTimings.map((wt) => ({
                  ...wt,
                  startSec: Number(((target.startSec || 0) + wt.startSec).toFixed(3)),
                  endSec: Number(((target.startSec || 0) + wt.endSec).toFixed(3)),
                }))
              : computeWordTimings(nextVo, target.startSec || 0, nextDur, target.emphasisWords || []);
        } else if (body.durationSec !== undefined) {
          nextTimings = computeWordTimings(nextVo, target.startSec || 0, nextDur, target.emphasisWords || []);
        }

        const extractedKw = visualChanged
          ? nextVisual
              .toLowerCase()
              .replace(/[^a-z0-9\s]/g, " ")
              .split(/\s+/)
              .filter((w) => w.length > 2)
              .slice(0, 4)
              .join(" ")
          : target.searchKeywords;

        let editedScene: VideoScene = {
          ...target,
          headlineText: nextHeadline,
          voiceoverText: nextVo,
          visualPrompt: nextVisual,
          animationNotes: visualChanged && nextVisual ? [nextVisual] : target.animationNotes,
          searchKeywords: extractedKw || target.searchKeywords,
          subQueries: visualChanged && nextVisual ? [nextVisual.slice(0, 60)] : target.subQueries,
          endScreenText: nextEndScreen || undefined,
          audioUrl: nextAudioUrl,
          audioDurationSec: nextAudioDur,
          durationSec: nextDur,
          wordTimings: nextTimings,
          volume: body.volume !== undefined ? Math.max(0, Math.min(1.5, Number(body.volume))) : target.volume,
          muted: body.muted !== undefined ? Boolean(body.muted) : target.muted,
        };

        if (body.refreshVisual) {
          const refreshed = await regenerateSingleSceneVisual(editedScene, project.title);
          editedScene = {
            ...refreshed.scene,
            regenerationCount: (target.regenerationCount || 0) + 1,
            humanApprovedOverride: undefined,
            visualEvaluationMeta: undefined,
            approvalStatus: refreshed.scene.visualRankingStatus === "ml_approved" ? "approved" : "awaiting_review",
          };
        }
        scenes[sIdx] = editedScene;
      }

      const editedSingleScene = scenes[sIdx];
      const updatedProject = await updateProjectAtomic(
        projectId,
        (latest) => {
          let merged = [...latest.scenes];
          if (body.mode === "reorder") {
            merged = scenes;
          } else {
            const latestIdx = merged.findIndex((s) => s.id === sceneId);
            if (latestIdx === -1) {
              throw new ConcurrencyConflictError("Scene was deleted concurrently.");
            }
            merged[latestIdx] = editedSingleScene;
          }
          const recomputed = recomputeTimelineCursors(merged);
          const next = {
            ...latest,
            scenes: recomputed.scenes,
            totalDurationSec: recomputed.totalDurationSec,
          };
          next.canonicalTimeline = buildCanonicalTimeline(next);
          return next;
        },
        {
          ownerClientId: clientId,
          expectedRevision: body.expectedRevision ?? baseRevision,
          expectedUpdatedAt: body.expectedUpdatedAt,
          snapshotLabel: `Before ${body.mode || "scene_edit"}`,
        }
      );

      return NextResponse.json({
        project: updatedProject,
        mode: body.mode || "update",
        sceneId,
      });
  } catch (err) {
    if (err instanceof ConcurrencyConflictError) {
      return NextResponse.json({ error: err.message, conflict: true }, { status: 409 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Scene regeneration failed" },
      { status: 500 }
    );
  }
}
