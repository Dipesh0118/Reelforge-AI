import crypto from "crypto";
import { loggedFetch } from "@/lib/api-logger";
import { readBrandProfile, readEnvBranding } from "@/lib/brand-profile";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { buildCanonicalTimeline } from "@/lib/timeline";
import { recordGenerationAudit } from "@/lib/audit";
import { listProjectAssets, readPublicVisualAsBase64, saveAssetRecord } from "@/lib/asset-store";
import { inferScriptMetaWithGeminiCached, updateGeminiCache } from "@/lib/gemini-cache";
import { generateStoryboardWithGemini } from "@/lib/gemini-client";
import {
  callAnalyzeScript,
  callEvaluateSceneAsset,
  callIngestReference,
  callMatchReferencesToScenes,
  checkIntelligenceHealth,
  resolveReferenceDataUrlForMl,
} from "@/lib/intelligence-client";
import { appendJobLog, getJobRecord, saveJobRecord } from "@/lib/job-manager";
import { extractKeywordsWithGeminiCached } from "@/lib/keyword-parser-cache";
import { buildEngineeredScenePrompt } from "@/lib/prompt-builder";
import {
  classifyArchetype,
  computeWordTimings,
  recalculateSceneTimeline,
  selectBestBanditArm,
} from "@/lib/rl-engine";
import { ARCHETYPE_PROFILES, deriveVisualAndPacingFromScript } from "@/lib/script-parser";
import { extractStructuredScriptAndReferences } from "@/lib/structured-script-extractor";
import { readDb, writeDb } from "@/lib/storage";
import { buildCompactGenerationPrompt, computeGenerationHash, selectTopKCompactRules } from "@/lib/token-optimizer";
import { attachWebVisualsToScenesWithAudit } from "@/lib/visual-fetcher";
import { enforceAndMeasureVisualDiversity } from "@/lib/visual-diversity";
import { resolveReferenceMappings, validateReferenceForScene } from "@/lib/reference-mapper";
import { synthesizeProjectVoiceovers } from "@/lib/voiceover-engine";
import type {
  AssetRecord,
  ExecutionLogEntry,
  GenerationJobRecord,
  SceneOperationDecision,
  ScriptAnalysisResult,
} from "@/types/intelligence";
import type {
  CaptionStyle,
  PlatformTarget,
  ReferenceImage,
  VideoProject,
  VideoScene,
  VoiceMood,
} from "@/types/studio";

export interface OrchestratedGenerateParams {
  ideaOrScript: string;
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
  jobId?: string;
  ownerClientId?: string;
  planOnly?: boolean;
  signal?: AbortSignal;
}

export interface OrchestratedGenerateOutput {
  project: VideoProject;
  memory: ReturnType<typeof readDb>["memory"];
  selectedArm: ReturnType<typeof selectBestBanditArm>;
  appliedRules: ReturnType<typeof selectTopKCompactRules>["selected"];
  providerNote: string;
  cacheHit: boolean;
  auditId: string;
}

const VALID_MOTIF_BY_VISUAL_TYPE: Record<string, VideoScene["motif"]> = {
  optical_illusion: "eye_optical_illusion",
  cinematic_3d: "kinetic_explainer_stage",
  scientific_visualization: "kinetic_explainer_stage",
  ui_demonstration: "laptop_offline_files",
  documentary: "city_offline_adapt",
  photorealistic: "kinetic_explainer_stage",
  infographic: "stock_bank_freeze",
  motion_typography: "kinetic_explainer_stage",
  metaphorical_animation: "kinetic_explainer_stage",
};

function mapMlEmotionToVoiceMood(emotion: string, fallback: VoiceMood): VoiceMood {
  switch (emotion) {
    case "suspense":
    case "fear":
      return "dramatic";
    case "curiosity":
    case "sadness":
      return "storyteller";
    case "calm":
    case "inspiration":
      return "warm";
    case "excitement":
    case "surprise":
    case "humor":
      return "energetic";
    default:
      return fallback;
  }
}

export function computeOrchestrationIdempotencyKey(params: OrchestratedGenerateParams): string {
  const bp = readBrandProfile();
  const payload = JSON.stringify({
    s: params.ideaOrScript.trim(),
    m: params.scriptMode || "auto_expand",
    i: (params.instructions || "").trim(),
    p: params.platform || "instagram_reels",
    v: params.voiceMood || "auto",
    c: params.captionStyle || "auto",
    sp: params.voiceSpeed || 1.0,
    r: (params.referenceImages || []).map((x) => {
      const contentHash = x.dataUrl
        ? crypto.createHash("sha256").update(x.dataUrl).digest("hex").slice(0, 12)
        : "empty";
      return `${x.name}:${x.role}:${contentHash}`;
    }),
    bp: `${bp.accountName}:${bp.endingStrategy || "branded_card"}:${bp.updatedAt}`,
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 20);
}

function extractDurationSecondsFromText(text: string): number {
  const minMatch = /\*\*duration:?\*\*\s*(\d+)\s*(?:min|minute)/i.exec(text) || /duration\s*:\s*(\d+)\s*(?:min|minute)/i.exec(text);
  if (minMatch) return Math.max(15, Math.min(180, Number(minMatch[1]) * 60));
  const secMatch = /\*\*duration:?\*\*\s*(\d+)\s*(?:s|sec|second)/i.exec(text) || /duration\s*:\s*(\d+)\s*(?:s|sec|second)/i.exec(text) || /\b(\d{2})\s*seconds?\b/i.exec(text);
  if (secMatch) return Math.max(12, Math.min(180, Number(secMatch[1])));
  return 60;
}
function logToJob(
  jobId: string | undefined,
  entry: Omit<ExecutionLogEntry, "timestamp">,
  patch?: Parameters<typeof appendJobLog>[2]
) {
  if (!jobId) return;
  appendJobLog(jobId, entry, patch);
}

function buildScenesFromMlPlan(
  analysis: ScriptAnalysisResult,
  archetype: VideoProject["archetype"],
  references: ReferenceImage[],
  refAssignments: Record<
    string,
    { ref_id: string; score: number; blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette" }
  > = {}
): VideoScene[] {
  const profile = ARCHETYPE_PROFILES[archetype] || ARCHETYPE_PROFILES.hook_story;
  const globalStyle = analysis.result.global_style.visual_style || "cinematic_explainer";
  const globalLighting = analysis.result.global_style.lighting || "bright_luminous_studio";
  const paletteTuple = analysis.result.global_style.color_palette;
  const defaultPalette: [string, string, string] =
    Array.isArray(paletteTuple) && paletteTuple.length >= 3
      ? [String(paletteTuple[0]), String(paletteTuple[1]), String(paletteTuple[2])]
      : ["#e0f2fe", "#38bdf8", "#0284c7"];

  let prevCamera: string | undefined;
  let cursor = 0;

  return analysis.result.scenes.map((dec: SceneOperationDecision, idx: number) => {
    const engineered = buildEngineeredScenePrompt({
      decision: dec,
      sceneIndex: idx,
      globalStyle,
      globalLighting,
      previousCamera: prevCamera,
      references,
    });
    prevCamera = engineered.cameraVariation;

    const dur = Math.max(2.2, Math.min(14.0, Number(dec.visual_plan.duration_seconds) || 4.0));
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + dur).toFixed(2));
    cursor = endSec;

    const mappedAnim: VideoScene["animation"] =
      dec.visual_plan.camera_motion.includes("zoom")
        ? "ken_burns_zoom"
        : dec.visual_plan.camera_motion.includes("pan")
          ? idx % 2 === 0
            ? "parallax_pan_right"
            : "parallax_pan_left"
          : "cinematic_push";

    const assignedMeta = refAssignments[String(idx)];
    const assignedByMl = assignedMeta?.ref_id;
    const refId = assignedByMl || (dec.op === "REUSE_REFERENCE" && references.length > 0 ? references[0].id : null);
    const blendMode: VideoScene["referenceBlendMode"] =
      assignedMeta?.blend_mode || (refId ? "hero_cutout" : "full_scene");

    const words = dec.narration.split(/\s+/).filter(Boolean);
    const emphasis = words.filter((w) => w.length > 4).slice(0, 3);
    const mappedMotif = VALID_MOTIF_BY_VISUAL_TYPE[dec.visual_plan.visual_type] || "kinetic_explainer_stage";
    const sfxRaw = dec.visual_plan.sound_effects?.[0] || "whoosh";
    const sfx: VideoScene["sfx"] =
      sfxRaw === "bass_drop" || sfxRaw === "pop" || sfxRaw === "sparkle" || sfxRaw === "riser" ? sfxRaw : "whoosh";

    return {
      id: `scene-${Date.now().toString(36)}-${idx}`,
      index: idx,
      beatType:
        dec.scene_role === "hook"
          ? "hook"
          : dec.scene_role === "cta"
            ? "cta"
            : dec.scene_role === "reveal" || dec.scene_role === "twist"
              ? "reveal"
              : dec.scene_role === "proof"
                ? "proof"
                : "build",
      durationSec: dur,
      startSec,
      endSec,
      voiceoverText: dec.narration, // Narration strictly preserved verbatim
      emphasisWords: emphasis,
      headlineText: (dec.visual_plan.on_screen_text || dec.visual_plan.subject.toUpperCase()).slice(0, 62),
      subLabel: `0${idx + 1} • ${dec.scene_role.toUpperCase()}`,
      calloutTag: dec.op,
      endScreenText:
        idx === analysis.result.scenes.length - 1
          ? dec.visual_plan.on_screen_text || profile.defaultEndScreen
          : undefined,
      animationNotes:
        Array.isArray(dec.generation.sub_queries) && dec.generation.sub_queries.length > 0
          ? dec.generation.sub_queries
          : [engineered.generationPrompt],
      visualPrompt: dec.generation.prompt || engineered.generationPrompt,
      searchKeywords: dec.generation.search_keywords || engineered.searchKeywords,
      subQueries:
        Array.isArray(dec.generation.sub_queries) && dec.generation.sub_queries.length > 0
          ? dec.generation.sub_queries
          : engineered.subQueries,
      motif: mappedMotif,
      preferCanvasDiagram: dec.visual_plan.visual_type === "ui_demonstration",
      referenceImageId: refId,
      referenceBlendMode: blendMode,
      generatedImageUrl: null,
      visualStrategy:
        (dec.visual_plan.visual_strategy as VideoScene["visualStrategy"]) ||
        (dec.visual_plan.visual_type === "ui_demonstration"
          ? "ui_demo"
          : dec.visual_plan.visual_type === "diagram_animation"
            ? "diagram"
            : dec.visual_plan.visual_type === "motion_graphic"
              ? "canvas_animation"
              : "stock_photo"),
      palette: defaultPalette,
      animation: mappedAnim,
      motionIntensity: idx === 0 ? 1.25 : 1.05,
      transitionIn: idx === 0 ? "hard_cut" : "whip_cut",
      sfx,
      particleOverlay: "light_leak",
      wordTimings: computeWordTimings(dec.narration, startSec, dur, emphasis),
      voiceDirection: dec.voice_direction,
      semanticBeat: dec.semantic_beat
        ? {
            narrativePurpose: dec.semantic_beat.narrative_purpose,
            coreConcept: dec.semantic_beat.core_concept,
            visualMetaphor: dec.semantic_beat.visual_metaphor,
            transitionIntent: dec.semantic_beat.transition_intent,
            estimatedSpeechSec: dec.semantic_beat.estimated_speech_sec,
            emotionalIntent: dec.semantic_beat.emotional_intent,
            informationDensity: dec.semantic_beat.information_density,
          }
        : undefined,
      mlDecision: dec,
      approvalStatus: "pending",
      regenerationCount: 0,
      repairHistory: [],
    };
  });
}

/**
 * Central Video Orchestrator:
 * Separates ML decision-making (FastAPI) from Next.js generation/execution (Stock, Gemini, Canvas, Edge TTS),
 * runs asset evaluation + bounded regeneration loop, and persists full execution history.
 */
export async function executeOrchestratedGeneration(
  params: OrchestratedGenerateParams
): Promise<OrchestratedGenerateOutput> {
  const startedAt = Date.now();
  const jobId = params.jobId;
  const projectId = `proj-${Date.now().toString(36)}`;
  const requestId = `req_${crypto.randomBytes(4).toString("hex")}`;
  const ideaOrScript = params.ideaOrScript.trim();
  const scriptMode = params.scriptMode || "auto_expand";
  const instructions = (params.instructions || "").trim();
  const platform: PlatformTarget = params.platform || "instagram_reels";
  const targetAudience = (params.targetAudience || "Creators & growth-minded viewers").trim();
  const captionPosition = params.captionPosition || "lower_safe";
  const captionSize = params.captionSize || "large";
  const structured = extractStructuredScriptAndReferences(ideaOrScript);
  const referenceImages = Array.isArray(params.referenceImages) ? params.referenceImages.slice(0, 16) : [];
  const voiceSpeed = Math.max(0.88, Math.min(1.12, Number(params.voiceSpeed) || 1.0));

  const db = readDb();
  let archetype = classifyArchetype(structured.cleanScriptForMl, instructions);
  let effectiveInstructions = instructions || deriveVisualAndPacingFromScript(structured.cleanScriptForMl, archetype);
  let selectedArm = selectBestBanditArm(db.memory.arms, archetype);
  let voiceMood: VoiceMood = params.voiceMood || selectedArm.voiceMood;
  let captionStyle: CaptionStyle = params.captionStyle || selectedArm.captionStyle;

  // Auto-ingest inline "Image URL:" or "REFERENCE IMAGES WITH EXACT TIMESTAMPS" entries
  const sceneTimedRefs = new Map<number, Array<{ ref: ReferenceImage; startSec: number; endSec: number }>>();
  if (structured.timedReferences.length > 0) {
    const urlToIngested = new Map<string, ReferenceImage>();
    for (const spec of structured.timedReferences) {
      let refObj = urlToIngested.get(spec.url);
      if (!refObj && referenceImages.length < 16) {
        const refId = `ref_sc${spec.sceneNum}_im${spec.imageIndex}_${Date.now().toString(36)}`;
        try {
          const ing = await callIngestReference({
            refId,
            sourceType: "URL",
            sourceUrl: spec.url,
          });
          if (ing.processingStatus === "READY" && ing.normalizedAssetUrl) {
            refObj = {
              id: refId,
              name: `Scene ${spec.sceneNum} Image ${spec.imageIndex}`,
              mimeType: "image/jpeg",
              role: "subject",
              dataUrl: ing.normalizedAssetUrl,
              normalizedAssetUrl: ing.normalizedAssetUrl,
              processingStatus: "READY",
              contentHash: ing.contentHash,
              mapping: {
                mode: spec.endSec > spec.startSec ? "BOTH" : "SCENE",
                sceneIds: [`scene_${spec.sceneNum}`],
                ...(spec.endSec > spec.startSec ? { startTimeSec: spec.startSec, endTimeSec: spec.endSec } : {}),
              },
            };
            referenceImages.push(refObj);
            urlToIngested.set(spec.url, refObj);
          }
        } catch {
          // non-fatal; standard pipeline continues
        }
      } else if (refObj) {
        refObj.mapping = {
          mode: "SCENE",
          sceneIds: Array.from(new Set([...(refObj.mapping?.sceneIds || []), `scene_${spec.sceneNum}`])),
        };
      }
      if (refObj) {
        const list = sceneTimedRefs.get(spec.sceneNum) || [];
        list.push({ ref: refObj, startSec: spec.startSec, endSec: spec.endSec });
        sceneTimedRefs.set(spec.sceneNum, list);
      }
    }
  }
  const { selected: topRules, compactBlock, rawHistoryBaselineTokens } = selectTopKCompactRules(
    db.memory.rules,
    archetype
  );

  const executionLogs: ExecutionLogEntry[] = [];
  const pushExecLog = (entry: Omit<ExecutionLogEntry, "timestamp">, jobPatch?: Parameters<typeof appendJobLog>[2]) => {
    const full = { ...entry, timestamp: new Date().toISOString() };
    executionLogs.push(full);
    logToJob(jobId, entry, jobPatch);
  };

  // Check if interrupted/cancelled
  if (jobId && getJobRecord(jobId)?.status === "CANCELLED") {
    throw new Error("Job was cancelled.");
  }

  // Stage 1: ANALYZE_SCRIPT via ML Intelligence Service (with graceful explicit fallback)
  pushExecLog(
    { stage: "ANALYZING", operation: "ANALYZE_SCRIPT", message: "Contacting AI Video Intelligence Engine for script analysis." },
    { status: "ANALYZING", progressPercent: 12, currentStep: "Analyzing script with ML Intelligence Engine", projectId }
  );

  const health = await checkIntelligenceHealth();
  let mlAnalysis: ScriptAnalysisResult | null = null;
  let mlFallbackUsed = false;
  let mlFallbackReason: string | undefined;
  let modelVersion = health.activeModelVersion || "untrained-heuristic";

  let scriptForMl = structured.cleanScriptForMl;
  const wordCount = scriptForMl.split(/\s+/).filter(Boolean).length;
  const hasExplicitScenes = /(?:^|\n)\s*(?:#+\s*)?scene\s*\d+/i.test(scriptForMl);
  let targetDurationSec: number | undefined = structured.durationSec || extractDurationSecondsFromText(scriptForMl);

  // If user pasted a short topic/title in auto_expand mode, expand into a full timed script with Gemini first
  if (scriptMode === "auto_expand" && !hasExplicitScenes && wordCount < 35 && health.reachable) {
    try {
      const compactExpandPrompt = buildCompactGenerationPrompt({
        ideaOrScript,
        scriptMode,
        instructions: effectiveInstructions,
        platform,
        archetype,
        targetAudience,
        armLabel: selectedArm.name,
        hookFormula: selectedArm.hookFormula,
        pacingLabel: selectedArm.pacingLabel,
        compactRules: compactBlock,
        references: referenceImages,
      });
      const expandedPlan = await generateStoryboardWithGemini({
        compactPrompt: compactExpandPrompt,
        ideaOrScript,
        scriptMode,
        archetype,
        defaultCaptionStyle: captionStyle,
        references: referenceImages,
        learnedRules: topRules,
      });
      if (expandedPlan.scenes.length >= 2) {
        targetDurationSec = expandedPlan.targetDurationSec || targetDurationSec;
        scriptForMl = [
          `# ${expandedPlan.title}`,
          `**Duration:** ${Math.round(expandedPlan.scenes.reduce((a, b) => a + b.durationSec, 0))} seconds`,
          ...expandedPlan.scenes.map(
            (sc, i) =>
              `## SCENE ${i + 1} — ${sc.beatType.toUpperCase()}\n**Voiceover:** "${sc.voiceoverText}"\n**Animation:** ${sc.visualPrompt}\n**On-screen text:** ${sc.headlineText}`
          ),
        ].join("\n\n");
      }
    } catch {
      // proceed with raw ideaOrScript into ML engine
    }
  }

  if (health.reachable) {
    try {
      const titleLine = scriptForMl.split("\n")[0]?.replace(/^[#*\s]+/, "").slice(0, 80) || "";
      mlAnalysis = await callAnalyzeScript({
        requestId,
        projectId,
        title: titleLine,
        content: scriptForMl,
        durationSeconds: targetDurationSec,
        visualStyle: instructions || "cinematic_explainer",
        voiceStyle: params.voiceMood || "auto",
        hasReferenceImages: referenceImages.length > 0,
        jobId,
        signal: params.signal,
      });
      modelVersion = mlAnalysis.model_version || modelVersion;
      pushExecLog(
        {
          stage: "PLANNING",
          operation: "ANALYZE_SCRIPT",
          modelVersion,
          message: `ML Engine returned ${mlAnalysis.result.scenes.length} scene operation decision(s).`,
        },
        { status: "PLANNING", progressPercent: 28, currentStep: `Planned ${mlAnalysis.result.scenes.length} scene operations`, modelVersion }
      );
    } catch (err) {
      mlFallbackUsed = true;
      mlFallbackReason = err instanceof Error ? err.message : "ML script analysis failed";
      pushExecLog(
        { stage: "PLANNING", message: `ML Engine error (${mlFallbackReason}); falling back cleanly to manual planner.` },
        { status: "PLANNING", progressPercent: 25, currentStep: "Using local fallback planner (ML service error)", usedFallback: true, fallbackReason: mlFallbackReason }
      );
    }
  } else {
    mlFallbackUsed = true;
    mlFallbackReason = health.error || "ML service unreachable";
    pushExecLog(
      { stage: "PLANNING", message: `ML Engine offline (${mlFallbackReason}); using explicit manual fallback.` },
      { status: "PLANNING", progressPercent: 25, currentStep: "Using local fallback planner (ML service offline)", usedFallback: true, fallbackReason: mlFallbackReason }
    );
  }

  let planTitle = structured.title || mlAnalysis?.result.topic || "AI Short Concept";
  let scenes: VideoScene[];
  let promptTokens = 0;
  let outputTokens = 0;
  let providerNote = mlAnalysis ? `ML Intelligence Engine (${modelVersion})` : `Manual Fallback (${mlFallbackReason})`;
  let musicMood: VideoProject["musicMood"] = "suspense_electronic";
  let editingRules: string[] | undefined;

  if (mlAnalysis) {
    // ML decision is final: consult M11 archetype + M10 OpenCLIP reference-to-scene matching
    const validArchetypes = new Set<VideoProject["archetype"]>([
      "hook_story",
      "fast_listicle",
      "visual_explainer",
      "product_showcase",
      "myth_buster",
      "cinematic_quote",
    ]);
    if (mlAnalysis.result.archetype && validArchetypes.has(mlAnalysis.result.archetype as VideoProject["archetype"])) {
      archetype = mlAnalysis.result.archetype as VideoProject["archetype"];
      selectedArm = selectBestBanditArm(db.memory.arms, archetype);
    }
    if (!params.voiceMood && mlAnalysis.result.scenes.length > 0) {
      const moodCounts = new Map<string, number>();
      for (const sc of mlAnalysis.result.scenes) {
        const m = String(sc.voice_direction?.mood || sc.emotion || "").toLowerCase();
        if (m) moodCounts.set(m, (moodCounts.get(m) || 0) + 1);
      }
      const dominant = Array.from(moodCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
      const mlMoodMap: Record<string, VoiceMood> = {
        suspenseful: "dramatic",
        suspense: "dramatic",
        fear: "dramatic",
        curious: "storyteller",
        curiosity: "storyteller",
        surprise: "storyteller",
        excited: "energetic",
        excitement: "energetic",
        calm: "warm",
        inspiration: "warm",
        serious: "authoritative",
        trust: "authoritative",
      };
      if (mlMoodMap[dominant]) {
        voiceMood = mlMoodMap[dominant];
      }
    }

    let refAssignments: Record<
      string,
      { ref_id: string; score: number; blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette" }
    > = {};
    if (referenceImages.length > 0) {
      try {
        const refRes = await callMatchReferencesToScenes({
          references: referenceImages,
          scenes: mlAnalysis.result.scenes.map((s, idx) => ({
            scene_id: s.scene_id,
            scene_index: idx,
            narration: s.narration,
            visual_intent: s.generation?.prompt || s.visual_plan.action,
          })),
        });
        refAssignments = refRes.scene_assignments || {};
        pushExecLog({
          stage: "PLANNING",
          operation: "REUSE_REFERENCE",
          message: `ML matched ${referenceImages.length} uploaded reference image(s) to scenes [${Object.keys(refAssignments).map((k) => `#${Number(k) + 1}`).join(", ") || "none"}].`,
        });
      } catch {
        // fallback cleanly
      }
    }

    const rawMlScenes = buildScenesFromMlPlan(mlAnalysis, archetype, referenceImages, refAssignments);
    const kwEnriched = await extractKeywordsWithGeminiCached(planTitle, rawMlScenes, Boolean(params.forceFresh), {
      needsScriptMeta: !params.voiceMood || !params.captionStyle,
    });
    scenes = rawMlScenes.map((mlSc, idx) => {
      const enriched = kwEnriched.scenes[idx];
      return {
        ...mlSc,
        searchKeywords: enriched?.searchKeywords || mlSc.searchKeywords,
        subQueries: enriched?.subQueries && enriched.subQueries.length > 0 ? enriched.subQueries : mlSc.subQueries,
      };
    });

    // Pick ONE best uniform voice tone for the full video by consulting dominant ML emotion across scenes
    const emotionCounts = new Map<string, number>();
    for (const s of mlAnalysis.result.scenes) {
      const em = s.emotion || "curiosity";
      emotionCounts.set(em, (emotionCounts.get(em) || 0) + 1);
    }
    const dominantEmotion =
      Array.from(emotionCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ||
      mlAnalysis.result.scenes[0]?.emotion ||
      "curiosity";
    if (!params.voiceMood) {
      voiceMood = mapMlEmotionToVoiceMood(dominantEmotion, kwEnriched.voiceMood || voiceMood);
    }
    if (!params.captionStyle && kwEnriched.captionStyle) {
      captionStyle = kwEnriched.captionStyle;
    }
    if (kwEnriched.musicMood) musicMood = kwEnriched.musicMood;
    if (mlAnalysis.result.estimated_duration) {
      targetDurationSec = mlAnalysis.result.estimated_duration;
    }
    promptTokens = kwEnriched.promptTokens;
    outputTokens = kwEnriched.outputTokens;
  } else {
    const inferredMeta = await inferScriptMetaWithGeminiCached(ideaOrScript, instructions);
    archetype = inferredMeta.archetype;
    effectiveInstructions = inferredMeta.instructions;
    selectedArm = selectBestBanditArm(db.memory.arms, archetype);
    voiceMood = params.voiceMood || inferredMeta.voiceMood || selectedArm.voiceMood;
    captionStyle = params.captionStyle || inferredMeta.captionStyle || selectedArm.captionStyle;

    const compactPrompt = buildCompactGenerationPrompt({
      ideaOrScript,
      scriptMode,
      instructions: effectiveInstructions,
      platform,
      archetype,
      targetAudience,
      armLabel: selectedArm.name,
      hookFormula: selectedArm.hookFormula,
      pacingLabel: selectedArm.pacingLabel,
      compactRules: compactBlock,
      references: referenceImages,
    });

    const plan = await generateStoryboardWithGemini({
      compactPrompt,
      ideaOrScript,
      scriptMode,
      archetype,
      defaultCaptionStyle: captionStyle,
      references: referenceImages,
      learnedRules: topRules,
    });
    planTitle = plan.title;
    targetDurationSec = plan.targetDurationSec;
    voiceMood = params.voiceMood || plan.voiceMood || voiceMood;
    captionStyle = params.captionStyle || plan.captionStyle;
    musicMood = plan.musicMood || musicMood;
    editingRules = plan.editingRules;
    promptTokens = plan.promptTokens + inferredMeta.promptTokens;
    outputTokens = plan.outputTokens + inferredMeta.outputTokens;
    providerNote = `${plan.providerNote} [ML Fallback]`;
    scenes = plan.scenes;
  }

  if (jobId && getJobRecord(jobId)?.status === "CANCELLED") {
    throw new Error("Job was cancelled.");
  }

  // Optional Reference Visuals Validation & Mapping (no-op when referenceImages.length === 0)
  if (referenceImages.length > 0) {
    const resolved = resolveReferenceMappings(referenceImages, scenes);
    for (const conflict of resolved.conflicts) {
      pushExecLog({ stage: "PLANNING", message: `Reference mapping conflict: ${conflict}` });
    }
    for (let idx = 0; idx < scenes.length; idx++) {
      const timedList = sceneTimedRefs.get(idx + 1) || [];
      if (timedList.length > 0) {
        const approvedTimed: Array<{ ref: ReferenceImage; url: string; startSec: number; endSec: number }> = [];
        for (const item of timedList) {
          const valRes = await validateReferenceForScene(item.ref, scenes[idx]);
          if (valRes.approved) {
            const url = item.ref.normalizedAssetUrl || item.ref.dataUrl;
            item.ref.processingStatus = "APPROVED";
            item.ref.validationResult = {
              accessible: true,
              validFormat: true,
              validDimensions: true,
              normalized: Boolean(item.ref.normalizedAssetUrl),
              relevant: true,
              evaluationApproved: true,
            };
            approvedTimed.push({ ref: item.ref, url, startSec: item.startSec, endSec: item.endSec });
          } else {
            if (item.ref.processingStatus !== "NOT_READABLE") item.ref.processingStatus = "REJECTED";
            item.ref.failureReason = valRes.reason;
          }
        }
        if (approvedTimed.length > 0) {
          scenes[idx] = {
            ...scenes[idx],
            referenceImageId: approvedTimed[0].ref.id,
            generatedImageUrl: approvedTimed[0].url,
            visualRankingStatus: "ml_approved",
            sceneImages: approvedTimed.map((a) => ({
              url: a.url,
              keywords: scenes[idx].searchKeywords || scenes[idx].headlineText || a.ref.name,
              source: "user_reference",
              rankingStatus: "ml_approved",
            })),
            subBeatAssets: approvedTimed.map((a, sIdx) => ({
              subIndex: sIdx,
              keywords: scenes[idx].searchKeywords || scenes[idx].headlineText || a.ref.name,
              url: a.url,
              source: "user_reference",
              evaluated: true,
              approved: true,
              startSec: a.startSec,
              endSec: a.endSec,
            })),
          };
          pushExecLog({
            stage: "GENERATING",
            sceneId: scenes[idx].id,
            operation: "REUSE_REFERENCE",
            message: `Mapped ${approvedTimed.length} timed reference image(s) to Scene #${idx + 1}.`,
          });
          continue;
        }
      }

      const mappedRefId = resolved.sceneToRefId.get(idx) || scenes[idx].referenceImageId;
      if (!mappedRefId) {
        scenes[idx] = { ...scenes[idx], referenceImageId: null };
        continue;
      }
      const refObj = referenceImages.find((r) => r.id === mappedRefId);
      if (!refObj) {
        scenes[idx] = { ...scenes[idx], referenceImageId: null };
        continue;
      }
      const valRes = await validateReferenceForScene(refObj, scenes[idx]);
      if (valRes.approved) {
        const refAssetUrl = refObj.normalizedAssetUrl || refObj.dataUrl;
        scenes[idx] = {
          ...scenes[idx],
          referenceImageId: refObj.id,
          generatedImageUrl: refAssetUrl,
          visualRankingStatus: "ml_approved",
        };
        refObj.processingStatus = "APPROVED";
        refObj.validationResult = {
          accessible: true,
          validFormat: true,
          validDimensions: true,
          normalized: Boolean(refObj.normalizedAssetUrl),
          relevant: true,
          evaluationApproved: true,
        };
        pushExecLog({
          stage: "GENERATING",
          sceneId: scenes[idx].id,
          operation: "REUSE_REFERENCE",
          message: `Reference '${refObj.name}' passed validation (APPROVED) for Scene #${idx + 1}.`,
        });
      } else {
        scenes[idx] = { ...scenes[idx], referenceImageId: null };
        if (refObj.processingStatus !== "NOT_READABLE") {
          refObj.processingStatus = "REJECTED";
        }
        refObj.failureReason = valRes.reason;
        pushExecLog({
          stage: "GENERATING",
          sceneId: scenes[idx].id,
          message: `Reference '${refObj.name}' ignored for Scene #${idx + 1} (${valRes.reason}); continuing with standard pipeline.`,
        });
      }
    }
  }

  // Stage 2: GENERATING — Execute visual providers + voice synthesis
  pushExecLog(
    { stage: "GENERATING", operation: "GENERATE_IMAGE", message: `Executing generation operations across ${scenes.length} scene(s).` },
    { status: "GENERATING", progressPercent: 48, currentStep: `Generating visuals & voiceovers for ${scenes.length} scenes` }
  );

  const [synth, visualRes] = await Promise.all([
    synthesizeProjectVoiceovers(scenes, voiceMood, voiceSpeed, jobId),
    attachWebVisualsToScenesWithAudit(scenes, true, planTitle, Boolean(params.forceFresh)),
  ]);
  const imageSources: Record<string, string> = { ...visualRes.imageSources };

  let mergedScenes: VideoScene[] = synth.scenes.map((s, idx) => ({
    ...s,
    generatedImageUrl: visualRes.scenes[idx]?.generatedImageUrl || s.generatedImageUrl,
    sceneImages: visualRes.scenes[idx]?.sceneImages || s.sceneImages,
  }));

  // Post-TTS re-resolution for TIMESTAMP/BOTH references using actual synthesized audio timings
  if (referenceImages.length > 0) {
    const postTtsResolved = resolveReferenceMappings(referenceImages, mergedScenes);
    for (let idx = 0; idx < mergedScenes.length; idx++) {
      const sc = mergedScenes[idx];
      if (!sc.referenceImageId) continue;
      const refObj = referenceImages.find((r) => r.id === sc.referenceImageId);
      const mode = refObj?.mapping?.mode;
      if (refObj && (mode === "TIMESTAMP" || mode === "BOTH")) {
        const stillMatches = postTtsResolved.sceneToRefId.get(sc.index) === refObj.id;
        if (!stillMatches) {
          pushExecLog({
            stage: "GENERATING",
            sceneId: sc.id,
            message: `Post-TTS timing shift (${sc.startSec.toFixed(1)}s-${sc.endSec.toFixed(1)}s) invalidated ${mode} reference '${refObj.name}' for Scene #${idx + 1}; fetching standard visual.`,
          });
          const fallbackFetch = await attachWebVisualsToScenesWithAudit(
            [{ ...sc, referenceImageId: null, generatedImageUrl: null, sceneImages: [] }],
            true,
            planTitle,
            true
          );
          mergedScenes[idx] = { ...fallbackFetch.scenes[0], referenceImageId: null };
          if (fallbackFetch.imageSources[sc.id]) {
            imageSources[sc.id] = fallbackFetch.imageSources[sc.id];
          }
        }
      }
    }
  }

  // Stage 3: EVALUATING & REGENERATING Loop (when ML Engine is reachable)
  let anyAwaitingReview = false;
  if (!mlFallbackUsed && health.reachable) {
    pushExecLog(
      { stage: "EVALUATING", operation: "EVALUATE_SCENE", message: "Sending generated scene assets to ML Quality Gates for evaluation." },
      { status: "EVALUATING", progressPercent: 72, currentStep: "Evaluating generated assets against 5 quality gates" }
    );

    const maxAttempts = 2;
    const evaluatedScenes: VideoScene[] = [];

    for (let i = 0; i < mergedScenes.length; i++) {
      if (jobId && getJobRecord(jobId)?.status === "CANCELLED") {
        throw new Error("Job was cancelled.");
      }
      let sc = mergedScenes[i];
      let attempt = 1;
      let finalDecision: VideoScene["evaluationResult"] | undefined;
      let approvalStatus: VideoScene["approvalStatus"] = "evaluating";

      while (attempt <= maxAttempts) {
        const assetUri = sc.generatedImageUrl || "";
        const assetType: AssetRecord["assetType"] =
          sc.mlDecision?.op === "GENERATE_VIDEO" && !assetUri
            ? "canvas"
            : assetUri
              ? "image"
              : "canvas";
        const assetId = `asset_${projectId}_${i + 1}_a${attempt}`;
        const imgB64 = readPublicVisualAsBase64(assetUri);
        const refDataUrl = await resolveReferenceDataUrlForMl(referenceImages, sc.referenceImageId);

        const assetRec = saveAssetRecord({
          assetId,
          projectId,
          sceneId: sc.id,
          assetType,
          provider: imageSources[sc.id] || "animated_explainer_canvas",
          storageUri: assetUri || `canvas://${sc.motif || "kinetic_explainer_stage"}`,
          generationPrompt: sc.visualPrompt,
          modelVersion,
          approvalStatus: "pending",
          attemptNumber: attempt,
          createdAt: new Date().toISOString(),
        });

        try {
          const subAssets = (sc.sceneImages || [])
            .map((im, sbIdx) => ({
              sub_index: sbIdx,
              keywords: im.keywords || sc.searchKeywords || sc.headlineText,
              storage_uri: im.url || "",
              image_base64: im.url ? readPublicVisualAsBase64(im.url) : undefined,
            }))
            .filter((sa) => Boolean(sa.image_base64 || sa.storage_uri));

          const derivedActions = [
            sc.mlDecision?.visual_plan?.action,
            ...(sc.mlDecision?.validation?.criteria || []).filter((c) =>
              /(ing|action|motion|zoom|orbit|transition|typing|scanning|falling|orbiting|moving)/i.test(c)
            ),
          ]
            .map((a) => (a || "").replace(/_/g, " ").trim())
            .filter(Boolean);

          const evalRes = await callEvaluateSceneAsset({
            requestId: `${requestId}_ev_${i}_${attempt}`,
            projectId,
            sceneId: sc.id,
            narration: sc.voiceoverText,
            visualIntent: sc.mlDecision?.visual_plan?.action || sc.visualPrompt,
            assetId,
            assetType,
            storageUri: assetUri,
            imageBase64: imgB64,
            referenceImageUri: refDataUrl,
            description: [
              sc.headlineText,
              sc.mlDecision?.visual_plan?.subject?.replace(/_/g, " "),
              sc.mlDecision?.visual_plan?.secondary_subject?.replace(/_/g, " "),
              sc.searchKeywords,
              (sc.sceneImages || []).map((im) => im.keywords).join(" "),
            ]
              .filter(Boolean)
              .join(" ")
              .trim(),
            durationSeconds: sc.durationSec,
            motionPreset: sc.animation,
            motionIntensity: sc.motionIntensity,
            onScreenText: sc.headlineText,
            wordTimings: sc.wordTimings,
            subAssets,
            requiredSubjects: sc.mlDecision?.validation?.criteria?.filter((c) => !c.includes("vertical") && !c.includes("caption")) || [],
            requiredActions: Array.from(new Set(derivedActions)),
            containsFactualClaim: sc.mlDecision?.validation?.contains_factual_claim,
            previousScene: i > 0 ? { visual_type: evaluatedScenes[i - 1]?.mlDecision?.visual_plan?.visual_type || "photorealistic" } : undefined,
            attemptNumber: attempt,
            maxAttempts,
            jobId,
            signal: params.signal,
          });

          finalDecision = evalRes.decision;
          saveAssetRecord({
            ...assetRec,
            evaluation: finalDecision,
            approvalStatus:
              finalDecision.op === "APPROVE_SCENE"
                ? "approved"
                : finalDecision.op === "HUMAN_REVIEW"
                  ? "awaiting_review"
                  : "regenerated",
          });

          const claimCv = sc.mlDecision?.validation?.claim_verification;
          const claimBlocksAutoApprove = Boolean(
            claimCv &&
              claimCv.requires_human_review &&
              ["CONTRADICTED", "INSUFFICIENT_EVIDENCE", "PARTIALLY_SUPPORTED", "UNVERIFIED"].includes(claimCv.status)
          );
          const visualBlocksAutoApprove =
            sc.visualRankingStatus === "not_evaluated" ||
            sc.visualRankingStatus === "rejected" ||
            sc.visualRankingStatus === "failed";

          if (finalDecision.op === "APPROVE_SCENE" && !claimBlocksAutoApprove && !visualBlocksAutoApprove) {
            approvalStatus = "approved";
            pushExecLog({
              stage: "EVALUATING",
              sceneId: sc.id,
              operation: "APPROVE_SCENE",
              modelVersion,
              message: `Scene #${i + 1} passed all hard quality gates (conf=${finalDecision.confidence}).`,
            });
            break;
          }

          if (finalDecision.op === "APPROVE_SCENE" && (claimBlocksAutoApprove || visualBlocksAutoApprove)) {
            approvalStatus = "awaiting_review";
            anyAwaitingReview = true;
            pushExecLog({
              stage: "EVALUATING",
              sceneId: sc.id,
              operation: "HUMAN_REVIEW",
              modelVersion,
              message: visualBlocksAutoApprove
                ? `Scene #${i + 1} held for human review: visual status is ${sc.visualRankingStatus} (never auto-approved).`
                : `Scene #${i + 1} held for human review: claim status ${claimCv?.status} (${claimCv?.reasoning || "evidence required"}).`,
            });
            break;
          }

          if (finalDecision.op === "REPAIR_ASSET") {
            sc = {
              ...sc,
              imageFitMode: "contain_ambient",
              animation: sc.animation === "glitch_pulse" ? "ken_burns_zoom" : sc.animation,
              motionIntensity: Math.min(1.1, sc.motionIntensity),
              repairHistory: [
                ...(sc.repairHistory || []),
                {
                  attempt,
                  op: finalDecision.op,
                  reason: finalDecision.reason,
                  instructions: finalDecision.repair_instructions,
                  timestamp: new Date().toISOString(),
                },
              ],
            };
            approvalStatus = finalDecision.requires_human_review ? "awaiting_review" : "approved";
            if (approvalStatus === "awaiting_review") anyAwaitingReview = true;
            pushExecLog({
              stage: "EVALUATING",
              sceneId: sc.id,
              operation: "REPAIR_ASSET",
              failedChecks: finalDecision.failed_checks.map((f) => f.code),
              message: `Applied targeted repair on Scene #${i + 1}: ${finalDecision.repair_instructions.join("; ")}`,
            });
            break;
          }

          if (finalDecision.op === "REGENERATE" && attempt < maxAttempts) {
            const repairHints = (finalDecision.repair_instructions || []).filter(Boolean);
            const failedCodes = finalDecision.failed_checks.map((f) => f.code);
            const rejectedUrls = new Set(
              [sc.generatedImageUrl, ...(sc.sceneImages || []).map((im) => im.url)].filter(Boolean) as string[]
            );
            pushExecLog(
              {
                stage: "REGENERATING",
                sceneId: sc.id,
                operation: "REGENERATE",
                regenerationCount: attempt,
                failedChecks: failedCodes,
                message: `Regenerating Scene #${i + 1} (attempt ${attempt + 1}/${maxAttempts}): ${finalDecision.reason} | Repair: ${repairHints.join("; ") || "refine visual match"}`,
              },
              { status: "REGENERATING", progressPercent: 80, currentStep: `Regenerating Scene #${i + 1}` }
            );
            const repairedKeywords = [
              sc.searchKeywords || "",
              ...repairHints.slice(0, 2).map((h) => h.replace(/[^a-zA-Z0-9\s]/g, " ").trim()),
            ]
              .join(" ")
              .trim()
              .slice(0, 90);
            const sceneForRegen: VideoScene = {
              ...sc,
              referenceImageId: null,
              searchKeywords: repairedKeywords || sc.searchKeywords,
              visualPrompt: `${sc.visualPrompt} | Repair directives (${finalDecision.reason}): ${repairHints.join("; ")}`.slice(0, 340),
              generatedImageUrl: null,
              sceneImages: [],
            };
            const refreshed = await attachWebVisualsToScenesWithAudit([sceneForRegen], true, planTitle, true);
            const nextSc = refreshed.scenes[0];
            if (nextSc.generatedImageUrl && rejectedUrls.has(nextSc.generatedImageUrl) && (nextSc.sceneImages?.length || 0) > 1) {
              const alt = nextSc.sceneImages?.find((im) => !rejectedUrls.has(im.url));
              if (alt) nextSc.generatedImageUrl = alt.url;
            }
            if (refreshed.imageSources[sc.id]) imageSources[sc.id] = refreshed.imageSources[sc.id];
            sc = {
              ...nextSc,
              regenerationCount: (sc.regenerationCount || 0) + 1,
              repairHistory: [
                ...(sc.repairHistory || []),
                {
                  attempt,
                  op: "REGENERATE",
                  reason: finalDecision.reason,
                  instructions: finalDecision.repair_instructions,
                  timestamp: new Date().toISOString(),
                },
              ],
            };
            attempt += 1;
            continue;
          }

          // Exhausted attempts or explicit HUMAN_REVIEW
          approvalStatus = "awaiting_review";
          anyAwaitingReview = true;
          pushExecLog({
            stage: "EVALUATING",
            sceneId: sc.id,
            operation: "HUMAN_REVIEW",
            failedChecks: finalDecision.failed_checks.map((f) => f.code),
            message: `Scene #${i + 1} flagged for human review: ${finalDecision.reason}`,
          });
          break;
        } catch (err) {
          // Strict approval invariant: evaluation failure/timeout MUST NOT auto-approve
          approvalStatus = "awaiting_review";
          anyAwaitingReview = true;
          pushExecLog({
            stage: "EVALUATING",
            sceneId: sc.id,
            message: `Scene #${i + 1} ML evaluation failed/skipped (${err instanceof Error ? err.message : "timeout"}); flagged for review.`,
          });
          break;
        }
      }

      const sceneAssets = listProjectAssets(projectId).filter((a) => a.sceneId === sc.id);
      evaluatedScenes.push({
        ...sc,
        approvalStatus,
        evaluationResult: finalDecision,
        assetRecord: sceneAssets[0],
      });
    }
    mergedScenes = evaluatedScenes;
  }

  // Finalize ReferenceImage statuses: USED only when actually present in final mergedScenes; otherwise IGNORED
  if (referenceImages.length > 0) {
    for (const ref of referenceImages) {
      ref.finalSceneIds = [];
    }
    for (let idx = 0; idx < mergedScenes.length; idx++) {
      const sc = mergedScenes[idx];
      if (!sc.referenceImageId) continue;
      const refObj = referenceImages.find((r) => r.id === sc.referenceImageId);
      const refAssetUrl = refObj ? refObj.normalizedAssetUrl || refObj.dataUrl : null;
      const isInvalidStatus =
        !refObj ||
        ["NOT_READABLE", "REJECTED", "FAILED", "IGNORED"].includes(refObj.processingStatus || "");
      if (isInvalidStatus || !refAssetUrl || sc.generatedImageUrl !== refAssetUrl) {
        mergedScenes[idx] = { ...sc, referenceImageId: null };
        continue;
      }
      refObj.finalSceneIds = Array.from(new Set([...(refObj.finalSceneIds || []), sc.id]));
      refObj.processingStatus = "USED";
    }
    for (const ref of referenceImages) {
      if (ref.processingStatus === "APPROVED" && (!ref.finalSceneIds || ref.finalSceneIds.length === 0)) {
        ref.processingStatus = "IGNORED";
        if (!ref.failureReason) {
          ref.failureReason =
            "Reference was approved but not used in the final timeline (timing shift or replaced during evaluation).";
        }
      }
    }
  }

  const totalUsed = promptTokens + outputTokens;
  const fullRegenBaselineTokens = rawHistoryBaselineTokens + outputTokens + 280;
  const cachedTokensSaved = Math.max(120, fullRegenBaselineTokens - totalUsed);
  const savingsPercent =
    totalUsed === 0
      ? 100
      : Math.max(18, Math.min(92, Math.round((cachedTokensSaved / Math.max(1, fullRegenBaselineTokens)) * 100)));

  const brandProfile = readBrandProfile();
  const envBrandingNow = readEnvBranding();
  const outroReserve = brandProfile.endingStrategy === "narrative_payoff" ? 0 : envBrandingNow.outroDurationSec;
  if (targetDurationSec && targetDurationSec > 0) {
    const contentBudget = Math.max(4.0, targetDurationSec - outroReserve - 0.15);
    const rawContentDur = mergedScenes.reduce((acc, s) => acc + Math.max(1.5, s.durationSec), 0);
    if (rawContentDur > contentBudget) {
      const scale = contentBudget / rawContentDur;
      mergedScenes = mergedScenes.map((sc) => {
        const audioFloor = sc.audioDurationSec ? sc.audioDurationSec + 0.12 : 1.6;
        return {
          ...sc,
          durationSec: Math.max(audioFloor, Number((sc.durationSec * scale).toFixed(2))),
        };
      });
    }
  }
  const diversityPass = enforceAndMeasureVisualDiversity(mergedScenes);
  mergedScenes = diversityPass.scenes;
  if (diversityPass.report.warnings.length > 0) {
    pushExecLog({
      stage: "EVALUATING",
      message: `Visual Diversity Controller (score=${diversityPass.report.diversityScore}/100): ${diversityPass.report.warnings.join(" | ")}`,
    });
  }

  const projectDraftBase = recalculateSceneTimeline({
    id: projectId,
    title: planTitle,
    ideaOrScript,
    scriptMode,
    instructions: effectiveInstructions,
    platform,
    archetype,
    targetAudience,
    captionStyle,
    captionPosition,
    captionSize,
    hookScore: 91,
    targetDurationSec,
    totalDurationSec: 0,
    voiceover: {
      mood: voiceMood,
      speed: voiceSpeed,
      pitch: 1.0,
      voiceName: synth.voiceName,
      provider: synth.provider,
    },
    musicMood,
    editingRules,
    scenes: mergedScenes,
    referenceImages,
    appliedRuleIds: topRules.map((r) => r.id),
    armId: selectedArm.id,
    ownerClientId: params.ownerClientId,
    brandProfile,
    envBranding: readEnvBranding(),
    tokenMetrics: {
      promptTokens,
      outputTokens,
      cachedTokensSaved,
      fullRegenBaselineTokens,
      savingsPercent,
      latencyMs: Date.now() - startedAt,
      cacheHit: false,
      mode: "full_generate",
    },
    exportedCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    intelligenceMeta: {
      modelVersion,
      usedFallback: mlFallbackUsed,
      fallbackReason: mlFallbackReason,
      requestId,
      approvedForRender:
        !mlFallbackUsed &&
        !anyAwaitingReview &&
        mergedScenes.every((s) => s.approvalStatus === "approved"),
      jobId,
      warnings: [
        ...(mlAnalysis?.warnings || []),
        ...(mlFallbackUsed ? [`ML Intelligence fallback active: ${mlFallbackReason || "service unavailable"}`] : []),
      ],
    },
    executionHistory: executionLogs,
  });
  const durationWarnings: string[] = [];
  if (targetDurationSec && projectDraftBase.totalDurationSec > 0) {
    const diffRatio = Math.abs(projectDraftBase.totalDurationSec - targetDurationSec) / targetDurationSec;
    if (diffRatio > 0.2 && targetDurationSec >= 35) {
      durationWarnings.push(
        `DURATION_CONTRACT_MISMATCH: Generated audio duration (${projectDraftBase.totalDurationSec.toFixed(1)}s) differs by >20% from requested duration (${targetDurationSec}s).`
      );
    }
  }

  const projectDraft: VideoProject = {
    ...projectDraftBase,
    intelligenceMeta: projectDraftBase.intelligenceMeta
      ? {
          ...projectDraftBase.intelligenceMeta,
          warnings: [...(projectDraftBase.intelligenceMeta.warnings || []), ...durationWarnings],
        }
      : undefined,
    canonicalTimeline: buildCanonicalTimeline(projectDraftBase, brandProfile),
  };

  if (jobId && getJobRecord(jobId)?.status === "CANCELLED") {
    throw new Error("Job was cancelled.");
  }

  const latestDb = readDb();
  latestDb.projects = [projectDraft, ...latestDb.projects].slice(0, 25);
  latestDb.memory.totalGenerations += 1;
  latestDb.memory.totalTokensSaved += cachedTokensSaved;
  latestDb.memory.qualityHistory = [
    ...latestDb.memory.qualityHistory,
    {
      generation: latestDb.memory.totalGenerations,
      score: projectDraft.hookScore,
      archetype,
      timestamp: new Date().toISOString(),
    },
  ].slice(-30);

  const hash = computeGenerationHash({
    ideaOrScript,
    instructions: effectiveInstructions,
    platform,
    archetype,
    targetAudience,
    refNames: referenceImages.map((r) => {
      const contentHash = r.dataUrl
        ? crypto.createHash("sha256").update(r.dataUrl).digest("hex").slice(0, 12)
        : "empty";
      return `${r.name}:${r.role}:${contentHash}`;
    }),
    topRuleIds: topRules.map((r) => `${r.id}:${r.updatedAt}`),
    armId: selectedArm.id,
  });
  const { id: _id, createdAt: _c, updatedAt: _u, referenceImages: _refs, ...snapshot } = projectDraft;
  latestDb.cache[hash] = {
    hash,
    projectSnapshot: snapshot,
    createdAt: new Date().toISOString(),
  };

  writeDb(latestDb);
  const auditRecord = recordGenerationAudit({
    project: projectDraft,
    providerNote,
    imageSources,
  });

  const needsManualReview = anyAwaitingReview || mlFallbackUsed;
  pushExecLog(
    {
      stage: needsManualReview ? "AWAITING_REVIEW" : "COMPLETED",
      operation: needsManualReview ? "HUMAN_REVIEW" : "RENDER_VIDEO",
      modelVersion,
      durationMs: Date.now() - startedAt,
      message: mlFallbackUsed
        ? "ML offline fallback used — scenes were not ML-evaluated and require manual creator review before export."
        : anyAwaitingReview
          ? "Storyboard ready; one or more scenes flagged for human review before final export."
          : "All scenes approved and ready for 9:16 final rendering.",
    },
    {
      status: needsManualReview ? "AWAITING_REVIEW" : "COMPLETED",
      progressPercent: 100,
      currentStep: mlFallbackUsed
        ? "ML Offline Fallback — Awaiting Creator Review"
        : anyAwaitingReview
          ? "Awaiting Human Review on flagged scene(s)"
          : "Approved & Ready to Export",
      projectId: projectDraft.id,
      modelVersion,
      usedFallback: mlFallbackUsed,
      fallbackReason: mlFallbackReason,
    }
  );

  if (jobId) {
    const existing = getJobRecord(jobId);
    if (existing) {
      saveJobRecord({
        ...existing,
        warnings: projectDraft.intelligenceMeta?.warnings || existing.warnings,
      });
    }
  }

  updateGeminiCache({
    kind: "generate",
    keyPayload: hash,
    queryText: `${projectDraft.title} ${ideaOrScript.slice(0, 140)}`,
    output: { title: projectDraft.title, modelVersion, scenes: projectDraft.scenes.length },
    promptTokens,
    outputTokens,
  });

  return {
    project: projectDraft,
    memory: latestDb.memory,
    selectedArm,
    appliedRules: topRules,
    providerNote,
    cacheHit: false,
    auditId: auditRecord.projectId,
  };
}
