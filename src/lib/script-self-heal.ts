import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import {
  executeGeminiWithKeyFailover,
  getCachedGeminiOutput,
  getGeminiApiKeys,
  updateGeminiCache,
} from "@/lib/gemini-cache";
import { computeWordTimings } from "@/lib/rl-engine";
import {
  ARCHETYPE_PROFILES,
  buildCleanHeadlineFromSentence,
  extractSceneSubQueries,
  extractSmartSearchKeywords,
} from "@/lib/script-parser";
import type {
  AnimationPreset,
  ReferenceImage,
  SfxCue,
  TransitionType,
  VideoArchetype,
  VideoScene,
} from "@/types/studio";

export type ScriptAnomalyCode =
  | "SINGLE_COLLAPSED_SCENE"
  | "OVERSIZED_SCENE"
  | "STAGE_OR_URL_LEAK"
  | "LOW_QUALITY_KEYWORDS"
  | "DURATION_MISMATCH";

export interface SelfHealResult {
  title: string;
  scenes: VideoScene[];
  anomaliesDetected: ScriptAnomalyCode[];
  healedBy: "none" | "runtime_sanitized" | "gemini_cache" | "gemini_api";
  promptTokens: number;
  outputTokens: number;
  note?: string;
}

const NOISE_WORDS = new Set([
  "beat", "camera", "voiceover", "animation", "sound", "effects", "screen", "text",
  "rapidly", "slowly", "briefly", "realistic", "cinematic", "scene", "part", "section",
]);

function sanitizeSpokenLine(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\\([.*_~`!#+\-()[\]{}>|\\])/g, "$1")
    .replace(/\\/g, "")
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, "$1")
    .replace(/^\s*(?:\*{0,2}(?:voiceover|narration|script|spoken)\b[^:]*:?\*{0,2}\s*)/i, "")
    .replace(/^\s*\([^)]{1,48}\)\s*:?\s*/g, "")
    .replace(/^\s*\[[^\]]{1,48}\]\s*:?\s*/g, "")
    .replace(/^["“]+|["”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeQueryString(q: string, fallback: string): string {
  const words = q
    .toLowerCase()
    .replace(/beat\s*\d+\s*:?/gi, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !NOISE_WORDS.has(w));
  const unique: string[] = [];
  for (const w of words) {
    if (!unique.includes(w)) unique.push(w);
    if (unique.length >= 4) break;
  }
  return unique.length >= 2 ? unique.join(" ") : fallback;
}

/**
 * Inspects parsed storyboard output for structural, linguistic, or timing anomalies.
 */
export function detectScriptAnomalies(
  rawScript: string,
  scenes: VideoScene[],
  targetDurationSec?: number
): ScriptAnomalyCode[] {
  const anomalies = new Set<ScriptAnomalyCode>();
  const rawWords = rawScript.trim().split(/\s+/).filter(Boolean).length;
  const genericBeatMarkers =
    rawScript.match(
      /(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:scene|part|segment|hook|intro|outro|act|clip|step|finale|final\s+scene|ending)\b/gi
    )?.length || 0;

  if (scenes.length <= 1 && (rawWords > 55 || genericBeatMarkers >= 2)) {
    anomalies.add("SINGLE_COLLAPSED_SCENE");
  }

  for (const s of scenes) {
    const wc = s.voiceoverText.split(/\s+/).filter(Boolean).length;
    if (wc > 52) anomalies.add("OVERSIZED_SCENE");

    if (
      /https?:\/\/|\*\*|##|^\s*\([^)]+\)\s*:|look at what happens in step \d+/i.test(
        s.voiceoverText
      ) ||
      s.voiceoverText.trim().length < 6
    ) {
      anomalies.add("STAGE_OR_URL_LEAK");
    }

    const kw = (s.searchKeywords || "").toLowerCase();
    if (!kw || /\b(beat|voiceover|camera)\b/.test(kw) || !s.subQueries || s.subQueries.length === 0) {
      anomalies.add("LOW_QUALITY_KEYWORDS");
    }
  }

  if (targetDurationSec && targetDurationSec >= 15 && scenes.length > 0) {
    const total = scenes.reduce((acc, s) => acc + s.durationSec, 0);
    if (Math.abs(total - targetDurationSec) / targetDurationSec > 0.45) {
      anomalies.add("DURATION_MISMATCH");
    }
  }

  return Array.from(anomalies);
}

/**
 * Splits collapsed/non-standard multi-part scripts (e.g. PART 1, HOOK, OUTRO, SEGMENT, timestamps)
 * when the primary markdown parser only extracted a single collapsed block.
 */
function deterministicSplitCollapsedRaw(
  rawScript: string,
  title: string,
  archetype: VideoArchetype,
  references: ReferenceImage[]
): VideoScene[] | null {
  const sectionPattern =
    /(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:(?:scene|part|segment|act|clip|step)\s*\d+|(?:the\s+)?(?:hook|intro|twist|climax|reveal|outro|ending|final\s+scene|conclusion))[^\n]*\n([\s\S]*?)(?=(?:\n\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:(?:scene|part|segment|act|clip|step)\s*\d+|(?:the\s+)?(?:hook|intro|twist|climax|reveal|outro|ending|final\s+scene|conclusion))|\n\s*#{1,3}\s*(?:\*{1,2})?(?:editing|voiceover delivery|production note)|$))/gi;

  const chunks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = sectionPattern.exec(rawScript)) !== null) {
    if (m[1]?.trim()) chunks.push(m[1].trim());
  }

  if (chunks.length < 2) {
    // Fallback: split clean spoken paragraphs/sentences into ~18-word beats
    const cleaned = sanitizeSpokenLine(rawScript.replace(/^(?:#[^\n]*\n|\*\*[^\n]*\n)+/gm, ""));
    const sentences = cleaned
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 8);
    if (sentences.length < 2) return null;

    const grouped: string[] = [];
    let buf = "";
    for (const s of sentences) {
      const next = buf ? `${buf} ${s}` : s;
      if (next.split(/\s+/).length >= 16 || buf.split(/[.!?]/).length >= 2) {
        grouped.push(next);
        buf = "";
      } else {
        buf = next;
      }
    }
    if (buf) grouped.push(buf);
    chunks.push(...grouped.slice(0, 10));
  }

  if (chunks.length < 2) return null;
  const profile = ARCHETYPE_PROFILES[archetype] || ARCHETYPE_PROFILES.hook_story;
  let cursor = 0;

  return chunks.slice(0, 10).map((chunk, idx) => {
    const cleanVo = sanitizeSpokenLine(chunk.split(/\*\*Animation/i)[0] || chunk);
    const vo = cleanVo.length >= 6 ? cleanVo : `Here is key point ${idx + 1}.`;
    const words = vo.split(/\s+/).filter(Boolean).length;
    const durationSec = Math.max(2.6, Math.min(10, Number((words / 2.4 + 0.5).toFixed(2))));
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + durationSec).toFixed(2));
    cursor = endSec;

    const headline = buildCleanHeadlineFromSentence(vo);
    const beatType: VideoScene["beatType"] =
      idx === 0 ? "hook" : idx === chunks.length - 1 ? "cta" : "build";
    const emphasisWords = vo
      .replace(/[^a-zA-Z0-9\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 4)
      .slice(0, 3);
    const refId = references.length > 0 && idx % 2 === 0 ? references[(idx / 2) % references.length]?.id : null;

    return {
      id: `scene-${Date.now().toString(36)}-h${idx}`,
      index: idx,
      beatType,
      durationSec,
      startSec,
      endSec,
      voiceoverText: vo,
      emphasisWords,
      headlineText: headline,
      searchKeywords: extractSmartSearchKeywords([], vo, headline, title),
      subQueries: extractSceneSubQueries([], vo, headline, title),
      visualPrompt: `${title} — ${vo}`,
      referenceImageId: refId,
      referenceBlendMode: refId ? "hero_cutout" : "full_scene",
      generatedImageUrl: null,
      palette: profile.palettes[idx % profile.palettes.length],
      animation:
        beatType === "hook"
          ? profile.hookAnimation
          : beatType === "cta"
            ? profile.ctaAnimation
            : profile.buildAnimations[idx % profile.buildAnimations.length],
      motionIntensity: beatType === "hook" ? 1.35 : 1.15,
      transitionIn: idx === 0 ? "hard_cut" : "whip_cut",
      sfx: (beatType === "hook" || beatType === "cta" ? "bass_drop" : "whoosh") as SfxCue,
      particleOverlay: idx === 0 ? "sparks" : "light_leak",
      wordTimings: computeWordTimings(vo, startSec, durationSec, emphasisWords),
      endScreenText: beatType === "cta" ? profile.defaultEndScreen : undefined,
    };
  });
}

function sanitizeScenesInPlace(title: string, scenes: VideoScene[]): VideoScene[] {
  let cursor = 0;
  return scenes.map((s, idx) => {
    const cleanVo = sanitizeSpokenLine(s.voiceoverText) || s.voiceoverText;
    const cleanHead = sanitizeSpokenLine(s.headlineText).toUpperCase().slice(0, 52) || buildCleanHeadlineFromSentence(cleanVo);
    const cleanAnimNotes = (s.animationNotes || []).map((n) => sanitizeSpokenLine(n.replace(/^beat\s*\d+\s*:\s*/i, ""))).filter((n) => n.length > 3);

    const fallbackKw = extractSmartSearchKeywords(cleanAnimNotes, cleanVo, cleanHead, title);
    const cleanKw = sanitizeQueryString(s.searchKeywords || fallbackKw, fallbackKw);
    const rawSubs =
      s.subQueries && s.subQueries.length > 0
        ? s.subQueries
        : extractSceneSubQueries(cleanAnimNotes, cleanVo, cleanHead, title);
    const cleanSubs = rawSubs
      .map((q) => sanitizeQueryString(q, cleanKw))
      .filter(Boolean)
      .slice(0, 5);

    const dur = Math.max(2.2, Math.min(20.0, Number(s.durationSec) || 3.5));
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + dur).toFixed(2));
    cursor = endSec;

    return {
      ...s,
      index: idx,
      durationSec: dur,
      startSec,
      endSec,
      voiceoverText: cleanVo,
      headlineText: cleanHead,
      animationNotes: cleanAnimNotes.length > 0 ? cleanAnimNotes : s.animationNotes,
      searchKeywords: cleanKw,
      subQueries: cleanSubs.length > 0 ? cleanSubs : [cleanKw],
      wordTimings: computeWordTimings(cleanVo, startSec, dur, s.emphasisWords || []),
    };
  });
}

/**
 * Runtime self-healing pipeline:
 * 1) Detects structural, text, keyword, or duration anomalies on ANY script output.
 * 2) Applies deterministic structural recovery + sanitization at 0 tokens.
 * 3) If anomalies remain unresolvable locally, checks unified cache -> calls Gemini repair API -> caches output.
 */
export async function selfHealParsedPlan(params: {
  rawScript: string;
  title: string;
  archetype: VideoArchetype;
  scenes: VideoScene[];
  targetDurationSec?: number;
  references: ReferenceImage[];
}): Promise<SelfHealResult> {
  const initialAnomalies = detectScriptAnomalies(
    params.rawScript,
    params.scenes,
    params.targetDurationSec
  );

  if (initialAnomalies.length === 0) {
    return {
      title: params.title,
      scenes: params.scenes,
      anomaliesDetected: [],
      healedBy: "none",
      promptTokens: 0,
      outputTokens: 0,
    };
  }

  // Layer 1: Deterministic runtime recovery
  let healedScenes = [...params.scenes];
  if (
    initialAnomalies.includes("SINGLE_COLLAPSED_SCENE") ||
    initialAnomalies.includes("OVERSIZED_SCENE")
  ) {
    const resplit = deterministicSplitCollapsedRaw(
      params.rawScript,
      params.title,
      params.archetype,
      params.references
    );
    if (resplit && resplit.length > healedScenes.length) {
      healedScenes = resplit;
    }
  }
  healedScenes = sanitizeScenesInPlace(params.title, healedScenes);

  const remainingAnomalies = detectScriptAnomalies(
    params.rawScript,
    healedScenes,
    params.targetDurationSec
  );

  // If deterministic self-healing resolved structural & text anomalies cleanly, return immediately at 0 LLM tokens
  if (
    remainingAnomalies.length === 0 ||
    (!remainingAnomalies.includes("SINGLE_COLLAPSED_SCENE") &&
      !remainingAnomalies.includes("OVERSIZED_SCENE") &&
      !remainingAnomalies.includes("STAGE_OR_URL_LEAK"))
  ) {
    return {
      title: params.title,
      scenes: healedScenes,
      anomaliesDetected: initialAnomalies,
      healedBy: "runtime_sanitized",
      promptTokens: 0,
      outputTokens: 0,
      note: `Self-healed (${initialAnomalies.join(", ")})`,
    };
  }

  // Layer 2: Unresolvable structure/leaks -> Cache-First Gemini Repair
  const cacheKey = {
    script: params.rawScript.slice(0, 1800).toLowerCase().replace(/\s+/g, " ").trim(),
    anomalies: remainingAnomalies,
  };
  const cached = getCachedGeminiOutput<{ title?: string; scenes?: Array<Partial<VideoScene>> }>(
    "script_heal",
    cacheKey
  );

  const buildFromRepaired = (
    repairedTitle: string | undefined,
    rawScenes: Array<Partial<VideoScene>>
  ): VideoScene[] => {
    const profile = ARCHETYPE_PROFILES[params.archetype] || ARCHETYPE_PROFILES.hook_story;
    let cursor = 0;
    return rawScenes.slice(0, 12).map((rs, idx) => {
      const vo = sanitizeSpokenLine(String(rs.voiceoverText || "")) || `Key insight ${idx + 1}.`;
      const dur = Math.max(2.2, Math.min(18, Number(rs.durationSec) || Math.max(2.8, vo.split(/\s+/).length / 2.4)));
      const startSec = Number(cursor.toFixed(2));
      const endSec = Number((cursor + dur).toFixed(2));
      cursor = endSec;
      const head = sanitizeSpokenLine(String(rs.headlineText || "")).toUpperCase().slice(0, 52) || buildCleanHeadlineFromSentence(vo);
      const kw = String(rs.searchKeywords || extractSmartSearchKeywords([], vo, head, repairedTitle || params.title));
      const subs =
        Array.isArray(rs.subQueries) && rs.subQueries.length > 0
          ? rs.subQueries.map(String).slice(0, 5)
          : extractSceneSubQueries([], vo, head, repairedTitle || params.title);
      const beatType = (rs.beatType as VideoScene["beatType"]) || (idx === 0 ? "hook" : idx === rawScenes.length - 1 ? "cta" : "build");
      const refId = params.references.length > 0 && idx % 2 === 0 ? params.references[(idx / 2) % params.references.length]?.id : null;

      return {
        id: `scene-${Date.now().toString(36)}-gh${idx}`,
        index: idx,
        beatType,
        durationSec: dur,
        startSec,
        endSec,
        voiceoverText: vo,
        emphasisWords: vo.replace(/[^a-zA-Z0-9\s]/g, "").split(/\s+/).filter((w) => w.length > 4).slice(0, 3),
        headlineText: head,
        searchKeywords: kw,
        subQueries: subs,
        animationNotes: Array.isArray(rs.animationNotes) ? rs.animationNotes.map(String).slice(0, 5) : undefined,
        visualPrompt: `${repairedTitle || params.title} — ${kw}`,
        referenceImageId: refId,
        referenceBlendMode: refId ? "hero_cutout" : "full_scene",
        generatedImageUrl: null,
        palette: profile.palettes[idx % profile.palettes.length],
        animation: ((rs.animation as AnimationPreset) || profile.hookAnimation),
        motionIntensity: 1.2,
        transitionIn: (idx === 0 ? "hard_cut" : "whip_cut") as TransitionType,
        sfx: (beatType === "hook" || beatType === "cta" ? "bass_drop" : "whoosh") as SfxCue,
        particleOverlay: "light_leak",
        wordTimings: computeWordTimings(vo, startSec, dur, []),
        endScreenText: rs.endScreenText ? String(rs.endScreenText) : beatType === "cta" ? profile.defaultEndScreen : undefined,
      };
    });
  };

  if (cached.hit && Array.isArray(cached.entry?.output?.scenes) && cached.entry.output.scenes.length > 0) {
    return {
      title: cached.entry.output.title || params.title,
      scenes: buildFromRepaired(cached.entry.output.title, cached.entry.output.scenes),
      anomaliesDetected: initialAnomalies,
      healedBy: "gemini_cache",
      promptTokens: 0,
      outputTokens: 0,
      note: `Self-healed from cache (${remainingAnomalies.join(", ")})`,
    };
  }

  const keys = getGeminiApiKeys();
  const model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";
  const endpoint = getEnvUrl("GEMINI_API_BASE_URL");

  if (keys.length > 0 && endpoint) {
    try {
      const execRes = await executeGeminiWithKeyFailover({
        url: `${endpoint}/${model}:generateContent`,
        model,
        source: "script-self-heal",
        timeoutMs: 12000,
        body: {
          system_instruction: {
            parts: [
              {
                text:
                  `Repair/parse this short-video script cleanly into 9:16 JSON scenes. Fixes needed: ${remainingAnomalies.join(",")}. ` +
                  "Preserve spoken script wording verbatim WITHOUT delivery labels, links, markdown, or stage notes in voiceoverText. " +
                  'Output JSON ONLY: {"title":string,"scenes":[{"beatType":"hook"|"build"|"reveal"|"proof"|"cta","durationSec":number,"voiceoverText":string,"headlineText":string,"searchKeywords":string,"subQueries":string[],"animationNotes":string[],"endScreenText"?:string}]}',
              },
            ],
          },
          contents: [{ role: "user", parts: [{ text: params.rawScript.slice(0, 2800) }] }],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
        },
      });

      if (execRes.ok) {
        const data = JSON.parse(execRes.rawText) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const parsed = rawText ? (JSON.parse(rawText) as { title?: string; scenes?: Array<Partial<VideoScene>> }) : null;

        if (Array.isArray(parsed?.scenes) && parsed.scenes.length > 0) {
          const pTok = data.usageMetadata?.promptTokenCount || 220;
          const oTok = data.usageMetadata?.candidatesTokenCount || 180;
          updateGeminiCache({
            kind: "script_heal",
            keyPayload: cacheKey,
            queryText: `${params.title} ${remainingAnomalies.join(" ")}`,
            output: parsed,
            model,
            promptTokens: pTok,
            outputTokens: oTok,
          });
          return {
            title: parsed.title || params.title,
            scenes: buildFromRepaired(parsed.title, parsed.scenes),
            anomaliesDetected: initialAnomalies,
            healedBy: "gemini_api",
            promptTokens: pTok,
            outputTokens: oTok,
            note: `Self-healed via Gemini (${remainingAnomalies.join(", ")})`,
          };
        }
      }
    } catch {
      // fall back to Layer 1 sanitized result cleanly
    }
  }

  return {
    title: params.title,
    scenes: healedScenes,
    anomaliesDetected: initialAnomalies,
    healedBy: "runtime_sanitized",
    promptTokens: 0,
    outputTokens: 0,
    note: `Self-healed locally (${initialAnomalies.join(", ")})`,
  };
}
