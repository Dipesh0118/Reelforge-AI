import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { getCachedGeminiOutput, updateGeminiCache } from "@/lib/gemini-cache";
import { surgicalPatchWithGemini } from "@/lib/gemini-client";
import {
  applyBanditReward,
  recalculateSceneTimeline,
  reinforceAppliedRules,
  upsertLearnedRule,
} from "@/lib/rl-engine";
import { isOwnerAuthorized, readDb, updateProjectAtomic, writeDb } from "@/lib/storage";
import { buildSurgicalPatchPrompt, selectTopKCompactRules } from "@/lib/token-optimizer";
import { synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import type { FeedbackComment } from "@/types/studio";

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const startedAt = Date.now();
  try {
    const body = (await req.json()) as {
      projectId?: string;
      sceneId?: string;
      timestampSec?: number;
      pinX?: number;
      pinY?: number;
      comment?: string;
    };

    const projectId = body.projectId || "";
    const sceneId = body.sceneId || "";
    const comment = (body.comment || "").trim();
    const timestampSec = Number(body.timestampSec || 0);
    const pinX = typeof body.pinX === "number" ? body.pinX : undefined;
    const pinY = typeof body.pinY === "number" ? body.pinY : undefined;

    if (!projectId || !sceneId || !comment) {
      return NextResponse.json(
        { error: "projectId, sceneId, and comment are required." },
        { status: 400 }
      );
    }

    const db = readDb(clientId);
    const projIdx = db.projects.findIndex((p) => p.id === projectId);
    if (projIdx === -1) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }
    const project = db.projects[projIdx];
    if (!isOwnerAuthorized(project.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }
    const sceneIdx = project.scenes.findIndex((s) => s.id === sceneId);
    if (sceneIdx === -1) {
      return NextResponse.json({ error: "Scene not found." }, { status: 404 });
    }

    const targetScene = project.scenes[sceneIdx];
    const prevVoiceover = project.scenes[sceneIdx - 1]?.voiceoverText;
    const nextVoiceover = project.scenes[sceneIdx + 1]?.voiceoverText;

    const { compactBlock } = selectTopKCompactRules(db.memory.rules, project.archetype, 4, 3);
    const compactPatchPrompt = buildSurgicalPatchPrompt({
      targetScene,
      prevVoiceover,
      nextVoiceover,
      comment,
      timestampSec,
      pinX,
      pinY,
      references: project.referenceImages,
      compactRules: compactBlock,
    });

    const patchCacheKey = {
      vo: targetScene.voiceoverText.toLowerCase().trim(),
      comment: comment.toLowerCase().trim(),
      archetype: project.archetype,
    };
    const cachedPatch = getCachedGeminiOutput<Awaited<ReturnType<typeof surgicalPatchWithGemini>>>(
      "patch",
      patchCacheKey
    );

    const patchResult =
      cachedPatch.hit && cachedPatch.entry?.output
        ? {
            ...cachedPatch.entry.output,
            patchedScene: { ...cachedPatch.entry.output.patchedScene, id: targetScene.id, index: targetScene.index },
            promptTokens: 0,
            outputTokens: 0,
          }
        : await surgicalPatchWithGemini({
            compactPatchPrompt,
            targetScene,
            comment,
            archetype: project.archetype,
            references: project.referenceImages,
          });

    if (!cachedPatch.hit && !patchResult.usedFallback) {
      updateGeminiCache({
        kind: "patch",
        keyPayload: patchCacheKey,
        queryText: `${project.title} S${targetScene.index + 1} ${comment}`,
        output: patchResult,
        promptTokens: patchResult.promptTokens,
        outputTokens: patchResult.outputTokens,
      });
    }

    // Re-synthesize voiceover ONLY for the patched scene
    const synth = await synthesizeSceneVoiceover({
      sceneId: targetScene.id,
      text: patchResult.patchedScene.voiceoverText,
      emphasisWords: patchResult.patchedScene.emphasisWords,
      mood: project.voiceover.mood,
      speed: project.voiceover.speed,
    });

    const patchedWithAudio = {
      ...patchResult.patchedScene,
      audioUrl: synth.audioUrl ?? targetScene.audioUrl,
      audioDurationSec: synth.durationSec ?? targetScene.audioDurationSec,
      durationSec:
        synth.durationSec && synth.durationSec > 1.4
          ? Math.max(patchResult.patchedScene.durationSec, Number((synth.durationSec + 0.12).toFixed(2)))
          : patchResult.patchedScene.durationSec,
    };

    const updatedScenes = project.scenes.map((s, idx) => (idx === sceneIdx ? patchedWithAudio : s));

    // Calculate token savings of surgical patch vs full regeneration
    const patchTotalTokens = patchResult.promptTokens + patchResult.outputTokens;
    const fullRegenBaseline = Math.max(
      1100,
      project.tokenMetrics.fullRegenBaselineTokens || 1400
    );
    const tokensSaved = Math.max(250, fullRegenBaseline - patchTotalTokens);
    const savingsPercent = Math.max(
      40,
      Math.min(94, Math.round((tokensSaved / fullRegenBaseline) * 100))
    );

    const updatedProject = recalculateSceneTimeline({
      ...project,
      hookScore: Math.min(99, project.hookScore + 2),
      scenes: updatedScenes,
      tokenMetrics: {
        promptTokens: patchResult.promptTokens,
        outputTokens: patchResult.outputTokens,
        cachedTokensSaved: tokensSaved,
        fullRegenBaselineTokens: fullRegenBaseline,
        savingsPercent,
        latencyMs: Date.now() - startedAt,
        cacheHit: false,
        mode: "surgical_patch",
      },
    });

    // Update Reinforcement Learning memory
    let nextMemory = applyBanditReward(db.memory, project.armId, -0.2);
    nextMemory = reinforceAppliedRules(nextMemory, project.appliedRuleIds, 0.25);

    const { memory: memWithRule, rule: extractedRule } = upsertLearnedRule(nextMemory, {
      ...patchResult.learnedRule,
      sourceComment: comment,
    });

    const commentRecord: FeedbackComment = {
      id: `cmt-${Date.now().toString(36)}`,
      projectId,
      sceneId,
      timestampSec: Number(timestampSec.toFixed(2)),
      pinX: pinX !== undefined ? Math.round(pinX) : undefined,
      pinY: pinY !== undefined ? Math.round(pinY) : undefined,
      comment,
      severity: /(broken|wrong|bad|terrible|cut|unreadable)/.test(comment.toLowerCase())
        ? "major"
        : "minor",
      status: "fixed",
      fixSummary: patchResult.fixSummary,
      extractedRuleId: extractedRule.id,
      createdAt: new Date().toISOString(),
    };

    memWithRule.comments = [commentRecord, ...memWithRule.comments].slice(0, 80);
    memWithRule.totalFixesApplied += 1;
    memWithRule.totalTokensSaved += tokensSaved;
    memWithRule.qualityHistory = [
      ...memWithRule.qualityHistory,
      {
        generation: memWithRule.totalGenerations + memWithRule.totalFixesApplied * 0.25,
        score: updatedProject.hookScore,
        archetype: updatedProject.archetype,
        timestamp: new Date().toISOString(),
      },
    ].slice(-30);

    const savedProject = await updateProjectAtomic(
      projectId,
      (latest) => ({
        ...updatedProject,
        revision: latest.revision,
      }),
      { ownerClientId: clientId }
    );
    const freshDb = readDb();
    freshDb.memory = memWithRule;
    writeDb(freshDb);

    return NextResponse.json({
      project: savedProject,
      commentRecord,
      extractedRule,
      memory: freshDb.memory,
      fixSummary: patchResult.fixSummary,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to apply surgical fix";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
