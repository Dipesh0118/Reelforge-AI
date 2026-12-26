import { NextRequest, NextResponse } from "next/server";
import { recordGenerationAudit } from "@/lib/audit";
import { requireAuth } from "@/lib/auth";
import { readDb, writeDb } from "@/lib/storage";
import {
  classifyArchetype,
  recalculateSceneTimeline,
  selectBestBanditArm,
} from "@/lib/rl-engine";
import { deriveVisualAndPacingFromScript } from "@/lib/script-parser";
import {
  computeGenerationHash,
  selectTopKCompactRules,
} from "@/lib/token-optimizer";
import { attachWebVisualsToScenesWithAudit } from "@/lib/visual-fetcher";
import { synthesizeProjectVoiceovers } from "@/lib/voiceover-engine";
import { executeOrchestratedGeneration } from "@/lib/video-orchestrator";
import type {
  CaptionStyle,
  PlatformTarget,
  ReferenceImage,
  VideoProject,
  VoiceMood,
} from "@/types/studio";

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  const startedAt = Date.now();
  try {
    const body = (await req.json()) as {
      ideaOrScript?: string;
      scriptMode?: "auto_expand" | "keep_exact_script";
      instructions?: string;
      platform?: PlatformTarget;
      targetAudience?: string;
      captionStyle?: CaptionStyle;
      captionPosition?: "lower_safe" | "center_punch";
      captionSize?: "medium" | "large";
      voiceMood?: VoiceMood;
      voiceSpeed?: number;
      referenceImages?: ReferenceImage[];
      forceFresh?: boolean;
    };

    const ideaOrScript = (body.ideaOrScript || "").trim();
    if (!ideaOrScript) {
      return NextResponse.json({ error: "Please enter an idea or script." }, { status: 400 });
    }

    const scriptMode = body.scriptMode || "auto_expand";
    const instructions = (body.instructions || "").trim();
    const platform: PlatformTarget = body.platform || "instagram_reels";
    const targetAudience = (body.targetAudience || "Creators & growth-minded viewers").trim();
    const captionPosition = body.captionPosition || "lower_safe";
    const captionSize = body.captionSize || "large";
    const referenceImages = Array.isArray(body.referenceImages) ? body.referenceImages.slice(0, 6) : [];
    const voiceSpeed = Math.max(0.88, Math.min(1.12, Number(body.voiceSpeed) || 1.0));

    const db = readDb();
    let archetype = classifyArchetype(ideaOrScript, instructions);
    let effectiveInstructions =
      instructions || deriveVisualAndPacingFromScript(ideaOrScript, archetype);
    let selectedArm = selectBestBanditArm(db.memory.arms, archetype);
    let voiceMood: VoiceMood = body.voiceMood || selectedArm.voiceMood;
    let captionStyle: CaptionStyle = body.captionStyle || selectedArm.captionStyle;

    const { selected: topRules, compactBlock, rawHistoryBaselineTokens } = selectTopKCompactRules(
      db.memory.rules,
      archetype
    );

    const cacheHash = computeGenerationHash({
      ideaOrScript,
      instructions: effectiveInstructions,
      platform,
      archetype,
      targetAudience,
      refNames: referenceImages.map((r) => `${r.name}:${r.role}`),
      topRuleIds: topRules.map((r) => `${r.id}:${r.updatedAt}`),
      armId: selectedArm.id,
    });

    const cached = !body.forceFresh ? db.cache[cacheHash] : undefined;

    if (!cached) {
      const orchestrated = await executeOrchestratedGeneration({
        ideaOrScript,
        scriptMode,
        instructions,
        platform,
        targetAudience,
        captionStyle: body.captionStyle,
        captionPosition,
        captionSize,
        voiceMood: body.voiceMood,
        voiceSpeed,
        referenceImages,
        forceFresh: body.forceFresh,
      });
      return NextResponse.json(orchestrated);
    }

    const clonedScenes = cached.projectSnapshot.scenes.map((s, i) => ({
      ...s,
      id: `scene-${Date.now().toString(36)}-${i}`,
    }));
    const [synth, visualRes] = await Promise.all([
      synthesizeProjectVoiceovers(clonedScenes, voiceMood, voiceSpeed),
      attachWebVisualsToScenesWithAudit(clonedScenes, true, cached.projectSnapshot.title),
    ]);
    const imageSources = visualRes.imageSources;
    const mergedScenes = synth.scenes.map((s, idx) => ({
      ...s,
      generatedImageUrl: visualRes.scenes[idx]?.generatedImageUrl || s.generatedImageUrl,
      sceneImages: visualRes.scenes[idx]?.sceneImages || s.sceneImages,
    }));
    const cachedTokensSaved = cached.projectSnapshot.tokenMetrics.fullRegenBaselineTokens || 1250;

    const projectDraft = recalculateSceneTimeline({
      ...cached.projectSnapshot,
      id: `proj-${Date.now().toString(36)}`,
      referenceImages,
      scenes: mergedScenes,
      voiceover: {
        mood: voiceMood,
        speed: voiceSpeed,
        pitch: 1.0,
        voiceName: synth.voiceName,
        provider: synth.provider,
      },
      tokenMetrics: {
        promptTokens: 0,
        outputTokens: 0,
        cachedTokensSaved,
        fullRegenBaselineTokens: cachedTokensSaved,
        savingsPercent: 100,
        latencyMs: Date.now() - startedAt,
        cacheHit: true,
        mode: "cache_hit",
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    db.projects = [projectDraft, ...db.projects].slice(0, 25);
    db.memory.totalGenerations += 1;
    db.memory.totalTokensSaved += cachedTokensSaved;
    db.memory.qualityHistory = [
      ...db.memory.qualityHistory,
      {
        generation: db.memory.totalGenerations,
        score: projectDraft.hookScore,
        archetype,
        timestamp: new Date().toISOString(),
      },
    ].slice(-30);

    writeDb(db);
    const auditRecord = recordGenerationAudit({
      project: projectDraft,
      providerNote: "Cache Hit (0 LLM tokens)",
      imageSources,
    });

    return NextResponse.json({
      project: projectDraft,
      memory: db.memory,
      selectedArm,
      appliedRules: topRules,
      providerNote: "Cache Hit (0 LLM tokens)",
      cacheHit: true,
      auditId: auditRecord.projectId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to generate video";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
