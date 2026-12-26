import {
  EXPLAINER_MOTIFS,
  type AnimationPreset,
  type CaptionStyle,
  type ExplainerMotif,
  type LearnedRule,
  type ReferenceImage,
  type SfxCue,
  type TransitionType,
  type VideoArchetype,
  type VideoScene,
  type VoiceMood,
} from "@/types/studio";
import { computeWordTimings } from "./rl-engine";
import { getEnvUrl, getEnvVar } from "./env-loader";
import {
  executeGeminiWithKeyFailover,
  getCachedGeminiOutput,
  getGeminiApiKeys,
  isGeminiInCooldown,
  updateGeminiCache,
} from "./gemini-cache";
import { extractKeywordsWithGeminiCached } from "./keyword-parser-cache";
import { selfHealParsedPlan } from "./script-self-heal";
import {
  ARCHETYPE_PROFILES,
  buildCleanHeadlineFromSentence,
  extractLearnedBehaviorFlags,
  extractSceneSubQueries,
  extractTargetDurationSec,
  inferCaptionStyleFromScriptContext,
  inferVoiceToneFromContext,
  isStructuredScript,
  parseStructuredScript,
} from "./script-parser";
import { estimateTokens } from "./token-optimizer";

function getGeminiEndpoint(): string {
  return getEnvUrl("GEMINI_API_BASE_URL");
}

interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: { mimeType: string; data: string };
      }>;
    };
  }>;
  usageMetadata?: GeminiUsage;
  error?: { message?: string; code?: number };
}

function getApiKey(): string {
  return getGeminiApiKeys()[0]?.key || "";
}

function getModelName(): string {
  return getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";
}

function stripDataUrlPrefix(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], base64: match[2] };
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON from Gemini response");
  }
}

export interface GeneratedPlanResult {
  title: string;
  targetDurationSec?: number;
  hookScore: number;
  captionStyle: CaptionStyle;
  captionSize?: "medium" | "large";
  voiceMood?: "energetic" | "storyteller" | "authoritative" | "warm" | "dramatic";
  musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  editingRules?: string[];
  scenes: VideoScene[];
  promptTokens: number;
  outputTokens: number;
  usedFallback: boolean;
  providerNote: string;
}

export async function generateStoryboardWithGemini(params: {
  compactPrompt: string;
  ideaOrScript: string;
  scriptMode?: "auto_expand" | "keep_exact_script";
  archetype: VideoArchetype;
  defaultCaptionStyle: CaptionStyle;
  references: ReferenceImage[];
  learnedRules?: LearnedRule[];
}): Promise<GeneratedPlanResult> {
  const learnedRules = params.learnedRules || [];

  // 1. Structured Script Path (preserves SCENE 1..N, uses cache-first Gemini keyword parser for visual sub-beats)
  if (isStructuredScript(params.ideaOrScript)) {
    const parsed = parseStructuredScript(
      params.ideaOrScript,
      params.archetype,
      params.references,
      learnedRules
    );
    const kwRes = await extractKeywordsWithGeminiCached(parsed.title, parsed.scenes, false, {
      needsScriptMeta: !parsed.hasExplicitVoice || !parsed.hasExplicitMusic,
      unknownPaletteIndices: parsed.unknownPaletteIndices,
    });
    const healed = await selfHealParsedPlan({
      rawScript: params.ideaOrScript,
      title: parsed.title,
      archetype: params.archetype,
      scenes: kwRes.scenes,
      targetDurationSec: parsed.targetDurationSec,
      references: params.references,
    });
    const kwNote = kwRes.usedGemini
      ? ` + Gemini Script Parser (${kwRes.cacheHits} cached, ${kwRes.cacheMisses} parsed)`
      : kwRes.cacheHits > 0
        ? ` + Script Cache Hit (${kwRes.cacheHits} scenes, 0 tok)`
        : "";
    const healTag = healed.note ? ` • ${healed.note}` : "";
    return {
      title: healed.title,
      targetDurationSec: parsed.targetDurationSec,
      hookScore: 93,
      captionStyle: kwRes.captionStyle || parsed.captionStyle,
      captionSize: parsed.captionSize,
      voiceMood: parsed.hasExplicitVoice ? parsed.voiceMood : kwRes.voiceMood || parsed.voiceMood,
      musicMood: parsed.hasExplicitMusic ? parsed.musicMood : kwRes.musicMood || parsed.musicMood,
      editingRules: parsed.editingRules,
      scenes: healed.scenes,
      promptTokens: kwRes.promptTokens + healed.promptTokens,
      outputTokens: kwRes.outputTokens + healed.outputTokens,
      usedFallback: false,
      providerNote: `Structured Script Engine (${healed.scenes.length} scenes, ${parsed.gapsFilled.length} gaps auto-filled${kwNote}${healTag})`,
    };
  }

  const apiKey = getApiKey();
  const model = getModelName();
  const genCacheKey = {
    prompt: params.ideaOrScript.slice(0, 700),
    arch: params.archetype,
    mode: params.scriptMode || "auto_expand",
    refs: params.references.map((r) => `${r.name}:${r.role}`),
  };

  const cachedPlan = getCachedGeminiOutput<GeneratedPlanResult>("generate", genCacheKey);
  if (cachedPlan.hit && cachedPlan.entry?.output && cachedPlan.entry.output.scenes?.length > 0) {
    return {
      ...cachedPlan.entry.output,
      promptTokens: 0,
      outputTokens: 0,
      usedFallback: false,
      providerNote: `Gemini Cache Hit (0 LLM tokens)`,
    };
  }

  if (!apiKey || isGeminiInCooldown(apiKey, model)) {
    const reason = !apiKey ? "No GEMINI_API_KEY configured" : "Gemini 429 cooldown";
    const baseFallback = buildDeterministicFallbackPlan(params, `${reason}; used local planner.`);
    const healed = await selfHealParsedPlan({
      rawScript: params.ideaOrScript,
      title: baseFallback.title,
      archetype: params.archetype,
      scenes: baseFallback.scenes,
      targetDurationSec: baseFallback.targetDurationSec,
      references: params.references,
    });
    return {
      ...baseFallback,
      title: healed.title,
      scenes: healed.scenes,
      providerNote: healed.note ? `${baseFallback.providerNote} • ${healed.note}` : baseFallback.providerNote,
    };
  }

  const parts: Array<Record<string, unknown>> = [{ text: params.compactPrompt }];

  // Attach up to 3 reference images directly so Gemini understands visual style & subjects
  for (const ref of params.references.slice(0, 3)) {
    const parsed = stripDataUrlPrefix(ref.dataUrl);
    if (parsed) {
      parts.push({
        inline_data: {
          mime_type: parsed.mimeType,
          data: parsed.base64,
        },
      });
    }
  }

  const systemInstruction =
    "You are an elite viral Reels/Shorts Director & Explainer Storyteller. Write voiceovers like a charismatic creator explaining something exciting face-to-face (conversational, natural pauses, curiosity questions — NEVER stiff textbook reading). " +
    "DIRECTOR STANDARD: 1) Every scene needs a complete 2-4 word punchy headlineText (NEVER end on 'WITH','THE','TO'). 2) searchKeywords MUST be 2-3 concrete visual photo subjects (person/object/place, e.g. 'tired founder desk laptop', 'sunny balcony morning', 'espresso pouring cup' — NEVER abstract concepts). 3) Final scene MUST include endScreenText CTA. " +
    "Output ONLY valid JSON matching this schema: " +
    '{ "title": string, "hookScore": number(70-99), "voiceMood": "energetic"|"storyteller"|"authoritative"|"warm"|"dramatic", "musicMood": "suspense_electronic"|"upbeat_drive"|"warm_ambient"|"none", "captionStyle": "hormozi_pop"|"neon_cyber"|"minimal_editorial"|"bold_highlighter", ' +
    '"scenes": [{ "beatType": "hook"|"build"|"reveal"|"proof"|"cta", "durationSec": number(2.2-6.0), ' +
    '"voiceoverText": string, "emphasisWords": string[], "headlineText": string, "subLabel": string, "endScreenText": string|null, "calloutTag": string(2-3 words max), "searchKeywords": string(2-3 concrete photo subjects), "subQueries": string[](1-4 time-ordered concrete 2-4 word visual search phrases matching each sentence), ' +
    `"motif": "${EXPLAINER_MOTIFS.join("|")}", "subMotifs": string[], "uiFlags": boolean[], ` +
    '"visualPrompt": string, "referenceImageId": string|null, "referenceBlendMode": "hero_cutout"|"full_scene"|"pip_card"|"style_palette", ' +
    '"palette": [hex1, hex2, hex3], "animation": "ken_burns_zoom"|"cinematic_push"|"parallax_pan_left"|"parallax_pan_right"|"whip_zoom_punch"|"floating_3d_tilt"|"glitch_pulse", ' +
    '"motionIntensity": number(0.8-1.4), "transitionIn": "whip_cut"|"flash_fade"|"zoom_through"|"slide_up"|"hard_cut", ' +
    '"sfx": "whoosh"|"pop"|"bass_drop"|"sparkle"|"riser"|"none", "particleOverlay": "none"|"sparks"|"film_grain"|"light_leak"|"grid_pulse" }] }';

  try {
    const execRes = await executeGeminiWithKeyFailover({
      url: `${getGeminiEndpoint()}/${model}:generateContent`,
      model,
      source: "generateStoryboardWithGemini",
      timeoutMs: 25000,
      body: {
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.75,
          responseMimeType: "application/json",
        },
      },
    });

    const data = execRes.rawText ? (JSON.parse(execRes.rawText) as GeminiResponse) : {};
    if (!execRes.ok || data.error) {
      throw new Error(data.error?.message || `HTTP ${execRes.status}`);
    }

    const rawText = data.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text;
    if (!rawText) {
      throw new Error("Gemini returned empty text");
    }

    const parsed = extractJsonObject(rawText) as {
      title?: string;
      hookScore?: number;
      voiceMood?: VoiceMood;
      musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
      captionStyle?: CaptionStyle;
      scenes?: Array<
        Partial<VideoScene> & {
          subMotifs?: ExplainerMotif[];
          uiFlags?: Array<boolean | number>;
        }
      >;
    };

    const rawScenes = Array.isArray(parsed.scenes) && parsed.scenes.length > 0 ? parsed.scenes : [];
    if (rawScenes.length === 0) {
      throw new Error("Gemini returned 0 scenes");
    }

    const validMotifs = new Set<string>(EXPLAINER_MOTIFS);
    let cursor = 0;
    const validRefIds = new Set(params.references.map((r) => r.id));
    const scenes: VideoScene[] = rawScenes.slice(0, 12).map((s, idx) => {
      const durationSec = Math.max(2.2, Math.min(11.0, Number(s.durationSec) || 3.4));
      const startSec = Number(cursor.toFixed(2));
      const endSec = Number((cursor + durationSec).toFixed(2));
      cursor = endSec;
      const vo = String(s.voiceoverText || "Watch what happens next.").trim();
      const emphasisWords = Array.isArray(s.emphasisWords)
        ? s.emphasisWords.map(String).slice(0, 4)
        : vo.split(" ").slice(0, 2);
      const refId =
        s.referenceImageId && validRefIds.has(s.referenceImageId)
          ? s.referenceImageId
          : params.references[idx % Math.max(1, params.references.length)]?.id || null;

      const subQueries =
        Array.isArray(s.subQueries) && s.subQueries.length > 0
          ? s.subQueries.map((q) => String(q).trim().slice(0, 64)).slice(0, 4)
          : extractSceneSubQueries([], vo, String(s.headlineText || ""), String(parsed.title || ""));
      const sceneMotif: ExplainerMotif =
        typeof s.motif === "string" && validMotifs.has(s.motif)
          ? (s.motif as ExplainerMotif)
          : "kinetic_explainer_stage";
      const uiFlags = Array.isArray(s.uiFlags) ? s.uiFlags.map((u) => Boolean(Number(u) || u === true)) : [];
      const subMotifs = subQueries.map((_, j) => {
        const cand = s.subMotifs?.[j];
        return cand && validMotifs.has(cand) ? cand : sceneMotif;
      });

      return {
        id: `scene-${Date.now().toString(36)}-${idx}`,
        index: idx,
        beatType: (s.beatType as VideoScene["beatType"]) || (idx === 0 ? "hook" : idx === rawScenes.length - 1 ? "cta" : "build"),
        durationSec,
        startSec,
        endSec,
        voiceoverText: vo,
        emphasisWords,
        headlineText: String(s.headlineText || "DON'T SCROLL").slice(0, 48),
        subLabel: s.subLabel ? String(s.subLabel).slice(0, 36) : undefined,
        calloutTag: s.calloutTag ? String(s.calloutTag).slice(0, 24) : undefined,
        searchKeywords: s.searchKeywords ? String(s.searchKeywords).slice(0, 48) : undefined,
        subQueries,
        motif: sceneMotif,
        preferCanvasDiagram: uiFlags.some(Boolean),
        sceneImages: subQueries.map((q, j) => ({
          url: "",
          keywords: q,
          source: "animated_explainer_canvas",
          motif: subMotifs[j] || sceneMotif,
          preferCanvasDiagram: Boolean(uiFlags[j]),
        })),
        visualPrompt: String(s.visualPrompt || "Cinematic vertical frame with dynamic rim light"),
        referenceImageId: refId,
        referenceBlendMode: s.referenceBlendMode || (refId ? "hero_cutout" : "full_scene"),
        generatedImageUrl: null,
        palette:
          Array.isArray(s.palette) && s.palette.length === 3
            ? [String(s.palette[0]), String(s.palette[1]), String(s.palette[2])]
            : ["#0f172a", "#7c3aed", "#22d3ee"],
        animation: (s.animation as AnimationPreset) || (idx === 0 ? "whip_zoom_punch" : "ken_burns_zoom"),
        motionIntensity: Math.max(0.7, Math.min(1.9, Number(s.motionIntensity) || 1.25)),
        transitionIn: (s.transitionIn as TransitionType) || (idx === 0 ? "hard_cut" : "whip_cut"),
        sfx: (s.sfx as SfxCue) || (idx === 0 ? "bass_drop" : "whoosh"),
        particleOverlay: s.particleOverlay || (idx === 0 ? "sparks" : "light_leak"),
        wordTimings: computeWordTimings(vo, startSec, durationSec, emphasisWords),
      };
    });

    const promptTokens = data.usageMetadata?.promptTokenCount || estimateTokens(params.compactPrompt);
    const outputTokens = data.usageMetadata?.candidatesTokenCount || estimateTokens(rawText);
    const planTitle = String(parsed.title || "Viral Short Concept").slice(0, 80);
    const targetDurationSec = extractTargetDurationSec(params.ideaOrScript);

    const healed = await selfHealParsedPlan({
      rawScript: params.ideaOrScript,
      title: planTitle,
      archetype: params.archetype,
      scenes,
      targetDurationSec,
      references: params.references,
    });

    const planResult: GeneratedPlanResult = {
      title: healed.title,
      targetDurationSec,
      hookScore: Math.max(72, Math.min(99, Number(parsed.hookScore) || 88)),
      voiceMood: parsed.voiceMood,
      musicMood: parsed.musicMood,
      captionStyle: parsed.captionStyle || params.defaultCaptionStyle,
      scenes: healed.scenes,
      promptTokens: promptTokens + healed.promptTokens,
      outputTokens: outputTokens + healed.outputTokens,
      usedFallback: false,
      providerNote: healed.note ? `Gemini (${model}) • ${healed.note}` : `Gemini (${model})`,
    };

    updateGeminiCache({
      kind: "generate",
      keyPayload: genCacheKey,
      queryText: params.ideaOrScript.slice(0, 160),
      output: planResult,
      model,
      promptTokens: planResult.promptTokens,
      outputTokens: planResult.outputTokens,
    });

    return planResult;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    const baseFallback = buildDeterministicFallbackPlan(params, `Gemini fallback (${msg})`);
    const healed = await selfHealParsedPlan({
      rawScript: params.ideaOrScript,
      title: baseFallback.title,
      archetype: params.archetype,
      scenes: baseFallback.scenes,
      targetDurationSec: baseFallback.targetDurationSec,
      references: params.references,
    });
    return {
      ...baseFallback,
      title: healed.title,
      scenes: healed.scenes,
      promptTokens: baseFallback.promptTokens + healed.promptTokens,
      outputTokens: baseFallback.outputTokens + healed.outputTokens,
      providerNote: healed.note ? `${baseFallback.providerNote} • ${healed.note}` : baseFallback.providerNote,
    };
  }
}

export async function surgicalPatchWithGemini(params: {
  compactPatchPrompt: string;
  targetScene: VideoScene;
  comment: string;
  archetype: VideoArchetype;
  references: ReferenceImage[];
}): Promise<{
  patchedScene: VideoScene;
  fixSummary: string;
  learnedRule: {
    archetype: VideoArchetype | "global";
    category: LearnedRule["category"];
    kind: LearnedRule["kind"];
    ruleText: string;
  };
  promptTokens: number;
  outputTokens: number;
  usedFallback: boolean;
}> {
  const apiKey = getApiKey();
  const model = getModelName();

  if (!apiKey) {
    return buildDeterministicPatchFallback(params);
  }

  try {
    const execRes = await executeGeminiWithKeyFailover({
      url: `${getGeminiEndpoint()}/${model}:generateContent`,
      model,
      source: "patchSceneWithGemini",
      timeoutMs: 20000,
      body: {
        system_instruction: {
          parts: [
            {
              text: "You surgically patch ONE video scene based on a timestamped user review comment, and distill one compact <=16 word RL rule so the mistake never repeats. Respond ONLY with valid JSON.",
            },
          ],
        },
        contents: [{ role: "user", parts: [{ text: params.compactPatchPrompt }] }],
        generationConfig: {
          temperature: 0.45,
          responseMimeType: "application/json",
        },
      },
    });

    const data = execRes.rawText ? (JSON.parse(execRes.rawText) as GeminiResponse) : {};
    const rawText = data.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text;
    if (!execRes.ok || data.error || !rawText) {
      return buildDeterministicPatchFallback(params);
    }

    const parsed = extractJsonObject(rawText) as {
      patchedScene?: Partial<VideoScene>;
      fixSummary?: string;
      learnedRule?: {
        category?: LearnedRule["category"];
        kind?: LearnedRule["kind"];
        ruleText?: string;
      };
    };

    const ps = parsed.patchedScene || {};
    const validRefIds = new Set(params.references.map((r) => r.id));
    const nextRefId =
      ps.referenceImageId === null
        ? null
        : ps.referenceImageId && validRefIds.has(ps.referenceImageId)
          ? ps.referenceImageId
          : params.targetScene.referenceImageId;

    const merged: VideoScene = {
      ...params.targetScene,
      durationSec: Math.max(2.0, Math.min(7.0, Number(ps.durationSec) || params.targetScene.durationSec)),
      voiceoverText: ps.voiceoverText ? String(ps.voiceoverText) : params.targetScene.voiceoverText,
      headlineText: ps.headlineText ? String(ps.headlineText).slice(0, 48) : params.targetScene.headlineText,
      visualPrompt: ps.visualPrompt ? String(ps.visualPrompt) : params.targetScene.visualPrompt,
      animation: (ps.animation as AnimationPreset) || params.targetScene.animation,
      motionIntensity: Math.max(0.7, Math.min(2.0, Number(ps.motionIntensity) || params.targetScene.motionIntensity)),
      transitionIn: (ps.transitionIn as TransitionType) || params.targetScene.transitionIn,
      sfx: (ps.sfx as SfxCue) || params.targetScene.sfx,
      referenceImageId: nextRefId,
      referenceBlendMode: ps.referenceBlendMode || params.targetScene.referenceBlendMode,
      particleOverlay: ps.particleOverlay || params.targetScene.particleOverlay,
    };

    const promptTokens = data.usageMetadata?.promptTokenCount || estimateTokens(params.compactPatchPrompt);
    const outputTokens = data.usageMetadata?.candidatesTokenCount || estimateTokens(rawText);

    return {
      patchedScene: merged,
      fixSummary: parsed.fixSummary || `Patched scene #${params.targetScene.index + 1} per your note.`,
      learnedRule: {
        archetype: params.archetype,
        category: parsed.learnedRule?.category || "visuals",
        kind: parsed.learnedRule?.kind || "avoid_mistake",
        ruleText: parsed.learnedRule?.ruleText || `Apply correction: ${params.comment.slice(0, 80)}`,
      },
      promptTokens,
      outputTokens,
      usedFallback: false,
    };
  } catch {
    return buildDeterministicPatchFallback(params);
  }
}

function buildDeterministicPatchFallback(params: {
  compactPatchPrompt: string;
  targetScene: VideoScene;
  comment: string;
  archetype: VideoArchetype;
  references: ReferenceImage[];
}) {
  const lower = params.comment.toLowerCase();
  const patched: VideoScene = { ...params.targetScene };

  if (/(faster|speed|slow|boring|energy|punch)/.test(lower)) {
    patched.animation = "whip_zoom_punch";
    patched.motionIntensity = 1.65;
    patched.durationSec = Math.max(2.2, Number((patched.durationSec * 0.85).toFixed(2)));
    patched.sfx = "whoosh";
    patched.particleOverlay = "sparks";
  }
  if (/(glitch|cyber|neon|tech)/.test(lower)) {
    patched.animation = "glitch_pulse";
    patched.palette = ["#090a1a", "#06b6d4", "#a855f7"];
    patched.particleOverlay = "grid_pulse";
  }
  if (/(headline|title|hook|text|bigger|punchier)/.test(lower)) {
    const words = patched.voiceoverText.split(/\s+/).filter(Boolean).slice(0, 4);
    patched.headlineText = words.join(" ").toUpperCase() || patched.headlineText;
    patched.sfx = "bass_drop";
  }
  if (/(ref|reference|image|photo|product|face)/.test(lower) && params.references.length > 0) {
    const numMatch = /\b([1-9])\b/.exec(lower);
    const idx = numMatch ? Math.min(params.references.length - 1, Number(numMatch[1]) - 1) : 0;
    patched.referenceImageId = params.references[idx].id;
    patched.referenceBlendMode = "hero_cutout";
  }
  if (/(short|shorter|trim|rush)/.test(lower)) {
    const words = patched.voiceoverText.split(/\s+/);
    if (words.length > 10) {
      patched.voiceoverText = words.slice(0, Math.max(7, Math.ceil(words.length * 0.72))).join(" ");
    }
    patched.durationSec = Math.max(2.2, Number((patched.durationSec - 0.5).toFixed(2)));
  }

  return {
    patchedScene: patched,
    fixSummary: `Applied local surgical patch to scene #${params.targetScene.index + 1} (${patched.animation}, ${patched.durationSec}s).`,
    learnedRule: {
      archetype: params.archetype,
      category: (/(anim|slow|fast|punch)/.test(lower) ? "animation" : "visuals") as LearnedRule["category"],
      kind: "avoid_mistake" as const,
      ruleText: `Avoid issue noted: ${params.comment.replace(/\s+/g, " ").trim().slice(0, 95)}`,
    },
    promptTokens: estimateTokens(params.compactPatchPrompt),
    outputTokens: 110,
    usedFallback: true,
  };
}

function buildDeterministicFallbackPlan(
  params: {
    compactPrompt: string;
    ideaOrScript: string;
    scriptMode?: "auto_expand" | "keep_exact_script";
    archetype: VideoArchetype;
    defaultCaptionStyle: CaptionStyle;
    references: ReferenceImage[];
    learnedRules?: LearnedRule[];
  },
  providerNote: string
): GeneratedPlanResult {
  const profile = ARCHETYPE_PROFILES[params.archetype] || ARCHETYPE_PROFILES.hook_story;
  const flags = extractLearnedBehaviorFlags(params.learnedRules || []);
  const autoCaptionStyle = inferCaptionStyleFromScriptContext(
    params.ideaOrScript,
    params.archetype,
    params.learnedRules || []
  );

  const cleanSentences = params.ideaOrScript
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 3);

  const baseTitle = cleanSentences[0]?.replace(/^[#*-\s]+/, "").slice(0, 64) || "High-Retention Short";
  const topicClean = baseTitle.replace(/[?!.]+$/, "").trim();
  const isTitleOnly = cleanSentences.length <= 2 && params.ideaOrScript.trim().split(/\s+/).length <= 18;

  let beats: string[];
  if (params.scriptMode === "keep_exact_script" && cleanSentences.length >= 1) {
    // High priority: keep user's exact script text verbatim across scenes
    beats = cleanSentences.slice(0, 12);
  } else if (isTitleOnly) {
    // Title-to-Full-Script expansion matched to the detected script archetype
    if (params.archetype === "fast_listicle") {
      beats = [
        `Stop scrolling! Here is the real breakdown behind ${topicClean}.`,
        `Number one: start with the sharpest contrast in the very first two seconds so nobody swipes away.`,
        `Number two: break complex ideas into clear visual steps that show the change instead of just telling.`,
        `Number three: keep every beat moving fast with bold emphasis on key words.`,
        `Put all three together on ${topicClean} and watch how fast results multiply. Save this so you don't forget!`,
      ];
    } else if (params.archetype === "myth_buster") {
      beats = [
        `Wait—stop believing the biggest myth about ${topicClean}.`,
        `Most people assume the obvious answer is true, and that single mistake slows everything down.`,
        `Look at what actually happens when you strip away the hype and test it step by step.`,
        `Once you see the real mechanism behind ${topicClean}, everything clicks immediately.`,
        `Did you already know this, or did it surprise you? Drop your answer in the comments!`,
      ];
    } else if (params.archetype === "visual_explainer") {
      beats = [
        `Ever wondered how ${topicClean} actually works? Let's break it down in 20 seconds.`,
        `At the core, it starts with one simple trigger that sets the whole chain reaction in motion.`,
        `As momentum builds, every stage amplifies the next—turning a tiny shift into a massive result.`,
        `And here is the part almost everyone misses when looking at ${topicClean}.`,
        `Save this explainer for later and follow for the next deep dive!`,
      ];
    } else {
      beats = [
        `Imagine waking up tomorrow to ${topicClean}. Not for an hour—permanently.`,
        `Within the first few minutes, the everyday habits people rely on completely change.`,
        `Soon the ripple effects hit work, communication, and how decisions get made every day.`,
        `Wait—here is the twist nobody expects about ${topicClean}: human adaptability kicks in fast.`,
        `The real question is, how long would you last? Comment below right now!`,
      ];
    }
  } else if (cleanSentences.length >= 4) {
    beats = cleanSentences.slice(0, 8).map((line, i) => {
      if (i === 0 && !/^(wait|stop|did you|why|here|most|watch|imagine)/i.test(line)) {
        return `Wait—did you know this? ${line}`;
      }
      if (i === 1 && !/^(think|imagine|here|look|first)/i.test(line)) {
        return `Here is how it actually works: ${line}`;
      }
      return line;
    });
  } else {
    beats = [
      `Wait, hold on! Most people miss the real truth about ${topicClean}.`,
      `Here is what actually happens: ${cleanSentences[0] || topicClean}`,
      cleanSentences[1] || `Look closely at how ${topicClean} transforms everything step by step.`,
      `And that is why ${topicClean} changes the game faster than most expect.`,
      profile.defaultEndScreen,
    ];
  }

  const callouts = ["01 • HOOK", "HOW IT WORKS", "KEY SHIFT", "REAL PROOF", "THE TWIST", "YOUR TAKE"];
  const topicKeywords = topicClean
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3)
    .slice(0, 2)
    .join(" ");

  let cursor = 0;
  const scenes: VideoScene[] = beats.map((line, idx) => {
    const wordCount = line.split(/\s+/).filter(Boolean).length;
    const durationSec = Math.max(2.6, Math.min(8.5, Number((wordCount / 2.6 + 0.5).toFixed(2))));
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + durationSec).toFixed(2));
    cursor = endSec;
    const words = line.split(/\s+/);
    const emphasisWords = words.filter((w) => w.length > 4).slice(0, 3);
    const refId =
      params.references.length > 0 && idx % 2 === 0
        ? params.references[(idx / 2) % params.references.length]?.id || null
        : null;

    const beatType: VideoScene["beatType"] =
      idx === 0
        ? "hook"
        : idx === beats.length - 1
          ? "cta"
          : idx === Math.floor(beats.length / 2)
            ? "reveal"
            : "build";

    const sceneAnim: AnimationPreset = flags.wantsSmoothNoBounce
      ? idx % 2 === 0
        ? "ken_burns_zoom"
        : "cinematic_push"
      : flags.wantsPunchy
        ? "whip_zoom_punch"
        : beatType === "hook"
          ? profile.hookAnimation
          : beatType === "reveal"
            ? profile.revealAnimation
            : beatType === "cta"
              ? profile.ctaAnimation
              : profile.buildAnimations[idx % profile.buildAnimations.length];

    const sceneKwWords = words
      .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ""))
      .filter((w) => w.length > 4)
      .slice(0, 2)
      .join(" ");

    return {
      id: `scene-${Date.now().toString(36)}-${idx}`,
      index: idx,
      beatType,
      durationSec,
      startSec,
      endSec,
      voiceoverText: line,
      emphasisWords,
      headlineText:
        beatType === "cta"
          ? profile.defaultCtaHeadline
          : buildCleanHeadlineFromSentence(line),
      subLabel: idx === 0 ? "01 • HOOK" : `0${idx + 1} • ${beatType.toUpperCase()}`,
      calloutTag: callouts[idx % callouts.length],
      hideOverlays: flags.wantsHideOverlays,
      endScreenText: idx === beats.length - 1 ? profile.defaultEndScreen : undefined,
      searchKeywords: `${topicKeywords} ${sceneKwWords}`.trim() || "cinematic technology",
      subQueries: extractSceneSubQueries([], line, topicClean, baseTitle),
      visualPrompt: `Dynamic visual for: ${line}`,
      referenceImageId: refId,
      referenceBlendMode: refId ? (idx % 2 === 0 ? "hero_cutout" : "pip_card") : "full_scene",
      imageFitMode: flags.wantsContainAmbient ? "contain_ambient" : undefined,
      generatedImageUrl: null,
      palette: profile.palettes[idx % profile.palettes.length],
      animation: sceneAnim,
      motionIntensity: flags.wantsSmoothNoBounce ? 1.0 : idx === 0 || flags.wantsPunchy ? 1.5 : 1.25,
      transitionIn: idx === 0 ? "hard_cut" : idx % 2 === 0 ? "whip_cut" : "zoom_through",
      sfx: idx === 0 ? "bass_drop" : beatType === "reveal" ? "sparkle" : "whoosh",
      particleOverlay: idx === 0 ? "sparks" : idx % 2 === 0 ? "light_leak" : "film_grain",
      wordTimings: computeWordTimings(line, startSec, durationSec, emphasisWords),
    };
  });

  const contextVoiceMood = inferVoiceToneFromContext(params.ideaOrScript, params.archetype);

  return {
    title: baseTitle,
    targetDurationSec: extractTargetDurationSec(params.ideaOrScript),
    hookScore: 89,
    captionStyle: autoCaptionStyle,
    captionSize: flags.wantsMediumCaptions ? "medium" : "large",
    voiceMood: contextVoiceMood,
    musicMood: profile.musicMood,
    scenes,
    promptTokens: estimateTokens(params.compactPrompt),
    outputTokens: 320,
    usedFallback: true,
    providerNote,
  };
}
