import crypto from "crypto";
import type { LearnedRule, ReferenceImage, VideoArchetype, VideoScene } from "@/types/studio";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

export function computeGenerationHash(input: {
  ideaOrScript: string;
  instructions: string;
  platform: string;
  archetype: VideoArchetype;
  targetAudience: string;
  refNames: string[];
  topRuleIds: string[];
  armId: string;
}): string {
  const normalized = JSON.stringify({
    i: input.ideaOrScript.trim().toLowerCase(),
    inst: input.instructions.trim().toLowerCase(),
    p: input.platform,
    a: input.archetype,
    t: input.targetAudience.trim().toLowerCase(),
    r: input.refNames.sort(),
    rl: input.topRuleIds.sort(),
    arm: input.armId,
  });
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 20);
}

/**
 * Selects only the Top-K highest-weight learned rules for the target archetype + global.
 * Compresses rule memory into ultra-compact prompt lines to avoid context bloat.
 */
export function selectTopKCompactRules(
  rules: LearnedRule[],
  archetype: VideoArchetype,
  maxPrefer = 6,
  maxAvoid = 6
): { selected: LearnedRule[]; compactBlock: string; rawHistoryBaselineTokens: number } {
  const relevant = rules
    .filter((r) => r.archetype === archetype || r.archetype === "global")
    .sort((a, b) => {
      const archBonusA = a.archetype === archetype ? 1.25 : 1.0;
      const archBonusB = b.archetype === archetype ? 1.25 : 1.0;
      return b.weight * archBonusB - a.weight * archBonusA;
    });

  const prefers = relevant.filter((r) => r.kind === "prefer").slice(0, maxPrefer);
  const avoids = relevant.filter((r) => r.kind === "avoid_mistake").slice(0, maxAvoid);
  const selected = [...prefers, ...avoids];

  const preferLines = prefers.map((r) => `+ ${r.ruleText}`).join("\n");
  const avoidLines = avoids.map((r) => `- AVOID: ${r.ruleText}`).join("\n");

  const compactBlock = [
    prefers.length ? `PREFER:\n${preferLines}` : "",
    avoids.length ? `MISTAKES TO AVOID:\n${avoidLines}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  // Baseline comparison: what sending all raw comments + unpruned rules would cost
  const rawHistoryBaselineTokens = Math.max(
    estimateTokens(compactBlock) + 420,
    rules.length * 48 + 300
  );

  return { selected, compactBlock, rawHistoryBaselineTokens };
}

export function buildCompactGenerationPrompt(params: {
  ideaOrScript: string;
  scriptMode?: "auto_expand" | "keep_exact_script";
  instructions: string;
  platform: string;
  archetype: VideoArchetype;
  targetAudience: string;
  armLabel: string;
  hookFormula: string;
  pacingLabel: string;
  compactRules: string;
  references: ReferenceImage[];
}): string {
  const refBlock =
    params.references.length > 0
      ? `REFS(${params.references.length}): ` +
      params.references
        .map((r, i) => `[${i}:${r.id}|role=${r.role}|${r.name}${r.caption ? `|${r.caption}` : ""}]`)
        .join(" ")
      : "REFS: none";

  const scriptInstruction =
    params.scriptMode === "keep_exact_script"
      ? "SCRIPT_MODE: KEEP USER'S EXACT SCRIPT VERBATIM split across scenes as voiceoverText (do not rewrite words)."
      : "SCRIPT_MODE: Transform idea into a punchy, high-retention spoken voiceover script (Scene 1 MUST hook in <=2.6s).";

  return [
    `TASK: Create high-retention vertical ${params.platform} video plan (4-6 scenes, 16-32s total).`,
    `TYPE:${params.archetype} | AUDIENCE:${params.targetAudience || "general"} | STYLE:${params.armLabel} (${params.hookFormula}, ${params.pacingLabel})`,
    scriptInstruction,
    `IDEA/SCRIPT:\n${params.ideaOrScript.trim()}`,
    params.instructions.trim() ? `USER_INSTR:${params.instructions.trim()}` : "",
    refBlock,
    params.compactRules ? `LEARNED_POLICY:\n${params.compactRules}` : "",
    `RULES: Every scene needs engaging spoken voiceover, 1-3 emphasisWords, short kinetic headlineText (<=5 words), dynamic animation preset, visualPrompt, and referenceImageId if matching a ref.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Surgical patch prompt: sends ONLY the target scene + 1-line neighbor context + frame pin region,
 * saving ~75% tokens compared to regenerating the entire project.
 */
export function buildSurgicalPatchPrompt(params: {
  targetScene: VideoScene;
  prevVoiceover?: string;
  nextVoiceover?: string;
  comment: string;
  timestampSec?: number;
  pinX?: number;
  pinY?: number;
  references: ReferenceImage[];
  compactRules: string;
}): string {
  const refList =
    params.references.length > 0
      ? params.references.map((r) => `${r.id}(${r.role}:${r.name})`).join(", ")
      : "none";

  const regionHint =
    typeof params.pinY === "number"
      ? params.pinY < 26
        ? "TOP_HEADLINE_ZONE"
        : params.pinY > 64
          ? "LOWER_CAPTION_ZONE"
          : "CENTER_VISUAL_SUBJECT_ZONE"
      : "FULL_FRAME";

  return [
    `SURGICAL_PATCH: Fix ONLY scene #${params.targetScene.index + 1} (${params.targetScene.beatType}) at t=${(params.timestampSec ?? params.targetScene.startSec).toFixed(1)}s (${regionHint}${typeof params.pinX === "number" && typeof params.pinY === "number" ? ` x=${Math.round(params.pinX)}% y=${Math.round(params.pinY)}%` : ""}).`,
    `COMMENT: "${params.comment}"`,
    `CURRENT_SCENE: ${JSON.stringify({
      durationSec: params.targetScene.durationSec,
      voiceoverText: params.targetScene.voiceoverText,
      headlineText: params.targetScene.headlineText,
      visualPrompt: params.targetScene.visualPrompt,
      animation: params.targetScene.animation,
      motionIntensity: params.targetScene.motionIntensity,
      transitionIn: params.targetScene.transitionIn,
      sfx: params.targetScene.sfx,
      referenceImageId: params.targetScene.referenceImageId,
      referenceBlendMode: params.targetScene.referenceBlendMode,
      particleOverlay: params.targetScene.particleOverlay,
    })}`,
    params.prevVoiceover ? `PREV_VO: "${params.prevVoiceover}"` : "",
    params.nextVoiceover ? `NEXT_VO: "${params.nextVoiceover}"` : "",
    `AVAILABLE_REFS: ${refList}`,
    params.compactRules ? `POLICY:\n${params.compactRules}` : "",
    `Return JSON with: { "patchedScene": { ...updated scene fields... }, "fixSummary": "1 short sentence", "learnedRule": { "category": "hook|animation|voiceover|captions|visuals|pacing", "kind": "prefer|avoid_mistake", "ruleText": "<=16 words reusable rule" } }`,
  ]
    .filter(Boolean)
    .join("\n");
}
