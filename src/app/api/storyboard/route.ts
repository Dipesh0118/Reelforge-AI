import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { generateStoryboardWithGemini } from "@/lib/gemini-client";
import { callAnalyzeScript, checkIntelligenceHealth } from "@/lib/intelligence-client";
import { classifyArchetype } from "@/lib/rl-engine";
import { deriveVisualAndPacingFromScript } from "@/lib/script-parser";
import { readDb } from "@/lib/storage";
import { buildCompactGenerationPrompt, selectTopKCompactRules } from "@/lib/token-optimizer";
import type { PlatformTarget, ReferenceImage } from "@/types/studio";

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      ideaOrScript?: string;
      scriptMode?: "auto_expand" | "keep_exact_script";
      instructions?: string;
      platform?: PlatformTarget;
      targetAudience?: string;
      referenceImages?: ReferenceImage[];
    };

    const ideaOrScript = (body.ideaOrScript || "").trim();
    if (!ideaOrScript) {
      return NextResponse.json({ error: "Please enter a script or idea first." }, { status: 400 });
    }

    const scriptMode = body.scriptMode || "auto_expand";
    const instructions = (body.instructions || "").trim();
    const platform = body.platform || "instagram_reels";
    const db = readDb();
    const archetype = classifyArchetype(ideaOrScript, instructions);
    const effectiveInstructions = instructions || deriveVisualAndPacingFromScript(ideaOrScript, archetype);
    const health = await checkIntelligenceHealth();

    if (health.reachable) {
      const titleLine = ideaOrScript.split("\n")[0]?.replace(/^[#*\s]+/, "").slice(0, 80) || "";
      const mlRes = await callAnalyzeScript({
        requestId: `sb_${crypto.randomBytes(4).toString("hex")}`,
        projectId: "storyboard_preview",
        title: titleLine,
        content: ideaOrScript,
        visualStyle: effectiveInstructions,
        hasReferenceImages: Boolean(body.referenceImages?.length),
      });
      return NextResponse.json({
        source: "ml_intelligence",
        title: mlRes.result.topic || titleLine || "Untitled Concept",
        estimatedDurationSec: mlRes.result.estimated_duration,
        archetype: mlRes.result.archetype || archetype,
        scenes: mlRes.result.scenes.map((sc, idx) => ({
          index: idx,
          sceneId: sc.scene_id,
          beatType: sc.scene_role,
          headlineText: sc.visual_plan.on_screen_text || sc.visual_plan.subject.toUpperCase(),
          voiceoverText: sc.narration,
          visualPrompt: sc.generation?.prompt || sc.visual_plan.action,
          visualType: sc.visual_plan.visual_type,
          searchKeywords: sc.generation?.search_keywords || sc.visual_plan.subject,
          durationSec: sc.visual_plan.duration_seconds,
          emotion: sc.emotion,
          soundEffects: sc.visual_plan.sound_effects?.[0] || "whoosh",
        })),
      });
    }

    // Fallback when FastAPI is offline
    const { selected: topRules, compactBlock } = selectTopKCompactRules(db.memory.rules, archetype);
    const compactPrompt = buildCompactGenerationPrompt({
      ideaOrScript,
      scriptMode,
      instructions: effectiveInstructions,
      platform,
      archetype,
      targetAudience: body.targetAudience || "Creators",
      armLabel: "Curiosity Arc",
      hookFormula: "Pattern interrupt",
      pacingLabel: "2.5s cuts",
      compactRules: compactBlock,
      references: body.referenceImages || [],
    });
    const plan = await generateStoryboardWithGemini({
      compactPrompt,
      ideaOrScript,
      scriptMode,
      archetype,
      defaultCaptionStyle: "bold_highlighter",
      references: body.referenceImages || [],
      learnedRules: topRules,
    });
    return NextResponse.json({
      source: plan.providerNote,
      title: plan.title,
      estimatedDurationSec: plan.scenes.reduce((a, b) => a + b.durationSec, 0),
      archetype,
      scenes: plan.scenes.map((sc, idx) => ({
        index: idx,
        sceneId: sc.id,
        beatType: sc.beatType,
        headlineText: sc.headlineText,
        voiceoverText: sc.voiceoverText,
        visualPrompt: sc.visualPrompt,
        visualType: sc.preferCanvasDiagram ? "ui_demonstration" : "photorealistic",
        searchKeywords: sc.searchKeywords || "",
        durationSec: sc.durationSec,
        emotion: "curiosity",
        soundEffects: sc.sfx || "whoosh",
      })),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to preview storyboard" },
      { status: 500 }
    );
  }
}
