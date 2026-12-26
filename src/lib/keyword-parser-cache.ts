import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import {
  executeGeminiWithKeyFailover,
  getGeminiApiKeys,
  updateGeminiCache,
} from "@/lib/gemini-cache";
import { extractSceneSubQueries, extractSmartSearchKeywords } from "@/lib/script-parser";
import {
  EXPLAINER_MOTIFS,
  type AnimationPreset,
  type CaptionStyle,
  type ExplainerMotif,
  type VideoScene,
  type VoiceMood,
} from "@/types/studio";

function getGeminiEndpoint(): string {
  return getEnvUrl("GEMINI_API_BASE_URL");
}
const KEYWORD_CACHE_FILE = path.join(process.cwd(), "data", "cache", "script-keywords.json");

const VALID_VOICE_MOODS = new Set<VoiceMood>(["energetic", "storyteller", "authoritative", "warm", "dramatic"]);
const VALID_CAPTION_STYLES = new Set<CaptionStyle>(["hormozi_pop", "neon_cyber", "minimal_editorial", "bold_highlighter"]);
const VALID_MOTIFS = new Set<string>(EXPLAINER_MOTIFS);
const VALID_ANIMATIONS = new Set<AnimationPreset>([
  "whip_zoom_punch",
  "ken_burns_zoom",
  "parallax_pan_left",
  "parallax_pan_right",
  "floating_3d_tilt",
  "glitch_pulse",
  "cinematic_push",
]);

interface CachedSceneKeywords {
  ts: number;
  searchKeywords: string;
  subQueries: string[];
  motif?: ExplainerMotif;
  subMotifs?: ExplainerMotif[];
  uiFlags?: boolean[];
  palette?: [string, string, string];
  animation?: AnimationPreset;
  voiceMood?: VoiceMood;
  captionStyle?: CaptionStyle;
  musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  model?: string;
}

export interface KeywordEnrichOptions {
  needsScriptMeta?: boolean;
  unknownPaletteIndices?: number[];
}

export interface KeywordEnrichResult {
  scenes: VideoScene[];
  voiceMood?: VoiceMood;
  captionStyle?: CaptionStyle;
  musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  cacheHits: number;
  cacheMisses: number;
  promptTokens: number;
  outputTokens: number;
  cachedTokensSaved: number;
  usedGemini: boolean;
}

function normalizeForHash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function computeSceneKeywordHash(title: string, scene: VideoScene): string {
  const payload = JSON.stringify({
    t: normalizeForHash(title),
    v: normalizeForHash(scene.voiceoverText),
    a: (scene.animationNotes || []).map(normalizeForHash),
    h: normalizeForHash(scene.headlineText),
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 20);
}

function readKeywordCache(): Record<string, CachedSceneKeywords> {
  try {
    if (!fs.existsSync(KEYWORD_CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(KEYWORD_CACHE_FILE, "utf8")) as Record<
      string,
      CachedSceneKeywords
    >;
  } catch {
    return {};
  }
}

function writeKeywordCache(cache: Record<string, CachedSceneKeywords>) {
  try {
    const dir = path.dirname(KEYWORD_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Keep cache bounded to 400 most recent scene entries
    const entries = Object.entries(cache).slice(-400);
    fs.writeFileSync(KEYWORD_CACHE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw.trim()) as Record<string, unknown>;
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function computeScriptMetaHash(title: string, scenes: VideoScene[]): string {
  const payload = JSON.stringify({
    t: normalizeForHash(title),
    h: scenes.map((s) => normalizeForHash(s.headlineText)).slice(0, 6),
  });
  return "script-" + crypto.createHash("sha256").update(payload).digest("hex").slice(0, 18);
}

function isValidHexPalette(val: unknown): val is [string, string, string] {
  return (
    Array.isArray(val) &&
    val.length === 3 &&
    val.every((c) => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c.trim()))
  );
}

function normalizeMotif(val: unknown): ExplainerMotif | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return VALID_MOTIFS.has(trimmed) ? (trimmed as ExplainerMotif) : undefined;
}

function buildPreSeededSceneImages(
  scene: VideoScene,
  subQueries: string[],
  subMotifs: ExplainerMotif[],
  uiFlags: boolean[]
): VideoScene["sceneImages"] {
  return subQueries.map((q, idx) => {
    const prev = scene.sceneImages?.[idx];
    return {
      url: prev?.url || "",
      keywords: q,
      source: prev?.source || "animated_explainer_canvas",
      motif: subMotifs[idx] || subMotifs[0] || scene.motif || "kinetic_explainer_stage",
      preferCanvasDiagram: Boolean(uiFlags[idx]),
      attribution: prev?.attribution,
    };
  });
}

/**
 * Cache-first, token-optimized Gemini script intelligence parser:
 * 1) Checks per-scene & script-meta SHA-256 disk cache first (0 LLM tokens on hit).
 * 2) Batches ONLY cache-missed scenes (keywords, beat queries, canvas motifs, UI flags, palettes, moods) into ONE compact Gemini JSON call.
 * 3) Falls back safely to domain-agnostic structural extraction ONLY if Gemini API is unavailable/quota-limited.
 */
export async function extractKeywordsWithGeminiCached(
  title: string,
  scenes: VideoScene[],
  forceFresh = false,
  options?: KeywordEnrichOptions
): Promise<KeywordEnrichResult> {
  if (scenes.length === 0) {
    return {
      scenes,
      cacheHits: 0,
      cacheMisses: 0,
      promptTokens: 0,
      outputTokens: 0,
      cachedTokensSaved: 0,
      usedGemini: false,
    };
  }

  const cache = readKeywordCache();
  const nextScenes = [...scenes];
  const missedSet = new Set<number>();
  const unknownPalSet = new Set<number>(options?.unknownPaletteIndices || []);
  let cacheHits = 0;

  let resolvedVoiceMood: VoiceMood | undefined;
  let resolvedCaptionStyle: CaptionStyle | undefined;
  let resolvedMusicMood: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none" | undefined;

  const metaHash = computeScriptMetaHash(title, scenes);
  const cachedMeta = !forceFresh ? cache[metaHash] : undefined;
  if (cachedMeta) {
    resolvedVoiceMood = cachedMeta.voiceMood;
    resolvedCaptionStyle = cachedMeta.captionStyle;
    resolvedMusicMood = cachedMeta.musicMood;
  }

  // Step 1: Prefer cached scene parses first (keywords, subQueries, motifs, UI flags, and palette when unknown)
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const hash = computeSceneKeywordHash(title, scene);
    const hit = !forceFresh ? cache[hash] : undefined;
    const needsPal = unknownPalSet.has(i) && !hit?.palette;
    const hasMotifs = Boolean(hit?.motif || (hit?.subMotifs && hit.subMotifs.length > 0));

    if (hit && Array.isArray(hit.subQueries) && hit.subQueries.length > 0 && hasMotifs && !needsPal) {
      cacheHits += 1;
      const cleanSubs = hit.subQueries.slice(0, 4);
      const subMotifs = cleanSubs.map(
        (_, j) => hit.subMotifs?.[j] || hit.motif || "kinetic_explainer_stage"
      );
      const uiFlags = cleanSubs.map((_, j) => Boolean(hit.uiFlags?.[j]));
      nextScenes[i] = {
        ...scene,
        searchKeywords: hit.searchKeywords || scene.searchKeywords,
        subQueries: cleanSubs,
        motif: hit.motif || subMotifs[0] || scene.motif,
        preferCanvasDiagram: uiFlags.some(Boolean),
        sceneImages: buildPreSeededSceneImages(scene, cleanSubs, subMotifs, uiFlags),
        palette: unknownPalSet.has(i) && hit.palette ? hit.palette : scene.palette,
        animation: hit.animation || scene.animation,
      };
    } else {
      missedSet.add(i);
    }
  }

  const needsScriptCall = Boolean(options?.needsScriptMeta && !cachedMeta);
  if (needsScriptCall && missedSet.size === 0 && scenes.length > 0) {
    missedSet.add(0);
  }

  const missedIndices = Array.from(missedSet).sort((a, b) => a - b);
  const estimatedTokensPerScene = 65;
  const cachedTokensSaved = cacheHits * estimatedTokensPerScene;

  if (missedIndices.length === 0) {
    return {
      scenes: nextScenes,
      voiceMood: resolvedVoiceMood,
      captionStyle: resolvedCaptionStyle,
      musicMood: resolvedMusicMood,
      cacheHits,
      cacheMisses: 0,
      promptTokens: 0,
      outputTokens: 0,
      cachedTokensSaved,
      usedGemini: false,
    };
  }

  // Step 2: Consult Gemini API ONLY for cache-missed scenes / unknown metadata (single compact batched call)
  const keys = getGeminiApiKeys();
  const model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";

  let promptTokens = 0;
  let outputTokens = 0;
  let usedGemini = false;

  if (keys.length > 0) {
    const compactScenes = missedIndices.map((idx) => {
      const s = scenes[idx];
      const vo = s.voiceoverText.slice(0, 260);
      const anim = (s.animationNotes || []).slice(0, 4).join("; ").slice(0, 220);
      return {
        i: idx,
        vo,
        ...(anim ? { an: anim } : {}),
        ...(unknownPalSet.has(idx) ? { needPal: 1 } : {}),
      };
    });

    const compactPrompt = JSON.stringify({
      t: title.slice(0, 80),
      ...(needsScriptCall ? { needMeta: 1 } : {}),
      scenes: compactScenes,
    });

    const systemInstruction =
      "Parse scenes into concrete visual search queries, animated canvas motifs, and emotion-matched styling (NEVER abstract words). " +
      "Split 'q' into 1-4 time-ordered 2-4 word concrete visual photo queries matching each spoken beat (include main topic noun like 'human brain' or 'human eye' when needed). " +
      `Set 'm' aligned to 'q' choosing ONLY from: ${EXPLAINER_MOTIFS.join("|")}. ` +
      "Set 'ui' aligned to 'q' (1 ONLY if beat depicts a specific phone UI screen/error diagram that photos cannot show, else 0 for real photo). " +
      "When needPal=1 provide vibrant bright studio/daylight or electric 3-hex palette p:[bg,mid,accent] (avoid muddy black backgrounds unless explicit horror). " +
      "When needMeta=1 provide vm (energetic|storyteller|authoritative|warm|dramatic), cs (hormozi_pop|neon_cyber|minimal_editorial|bold_highlighter), mm (suspense_electronic|upbeat_drive|warm_ambient). " +
      'Return ONLY compact JSON: {"vm"?:string,"cs"?:string,"mm"?:string,"s":[{"i":number,"k":"main visual words","q":["beat1"],"m":["motif1"],"ui":[0],"p"?:[hex,hex,hex],"an"?:string}]}.';

    try {
      const execRes = await executeGeminiWithKeyFailover({
        url: `${getGeminiEndpoint()}/${model}:generateContent`,
        model,
        source: "keyword-parser-cache",
        timeoutMs: 12000,
        body: {
          system_instruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts: [{ text: compactPrompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        },
      });

      if (execRes.ok) {
        const data = JSON.parse(execRes.rawText) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };

        const rawText = data.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text || "";
        const parsed = rawText ? extractJsonObject(rawText) : null;
        const items = Array.isArray(parsed?.s)
          ? (parsed.s as Array<{
            i?: number;
            k?: string;
            q?: string[];
            m?: string[] | string;
            ui?: Array<number | boolean>;
            p?: [string, string, string];
            an?: string;
          }>)
          : [];

        if (items.length > 0) {
          usedGemini = true;
          promptTokens = data.usageMetadata?.promptTokenCount || Math.ceil(compactPrompt.length / 4) + 125;
          outputTokens = data.usageMetadata?.candidatesTokenCount || Math.ceil(rawText.length / 4);

          if (typeof parsed?.vm === "string" && VALID_VOICE_MOODS.has(parsed.vm as VoiceMood)) {
            resolvedVoiceMood = parsed.vm as VoiceMood;
          }
          if (typeof parsed?.cs === "string" && VALID_CAPTION_STYLES.has(parsed.cs as CaptionStyle)) {
            resolvedCaptionStyle = parsed.cs as CaptionStyle;
          }
          if (
            typeof parsed?.mm === "string" &&
            ["suspense_electronic", "upbeat_drive", "warm_ambient", "none"].includes(parsed.mm)
          ) {
            resolvedMusicMood = parsed.mm as CachedSceneKeywords["musicMood"];
          }

          if (resolvedVoiceMood || resolvedCaptionStyle || resolvedMusicMood) {
            cache[metaHash] = {
              ts: Date.now(),
              searchKeywords: title,
              subQueries: [],
              voiceMood: resolvedVoiceMood,
              captionStyle: resolvedCaptionStyle,
              musicMood: resolvedMusicMood,
              model,
            };
          }

          const byIndex = new Map<number, (typeof items)[number]>();
          for (const item of items) {
            if (typeof item.i === "number") byIndex.set(item.i, item);
          }

          for (const idx of missedIndices) {
            const orig = nextScenes[idx];
            const gem = byIndex.get(idx);
            const cleanSubs = Array.isArray(gem?.q)
              ? gem.q
                .map((q) => String(q).trim().slice(0, 64))
                .filter((q) => q.length >= 2)
                .slice(0, 4)
              : [];
            const rawMotifs = Array.isArray(gem?.m)
              ? gem.m.map((mv) => normalizeMotif(mv) || "kinetic_explainer_stage")
              : normalizeMotif(gem?.m)
                ? [normalizeMotif(gem?.m)!]
                : [];
            const rawUiFlags = Array.isArray(gem?.ui) ? gem.ui.map((u) => Boolean(Number(u) || u === true)) : [];
            const cleanKw = gem?.k ? String(gem.k).trim().slice(0, 48) : "";
            const gemPalette = isValidHexPalette(gem?.p)
              ? ([gem.p[0].trim(), gem.p[1].trim(), gem.p[2].trim()] as [string, string, string])
              : undefined;
            const gemAnim =
              typeof gem?.an === "string" && VALID_ANIMATIONS.has(gem.an as AnimationPreset)
                ? (gem.an as AnimationPreset)
                : undefined;

            if (cleanSubs.length > 0 || cleanKw || rawMotifs.length > 0 || gemPalette) {
              const finalSubQueries =
                cleanSubs.length > 0
                  ? cleanSubs
                  : extractSceneSubQueries(orig.animationNotes || [], orig.voiceoverText, orig.headlineText, title);
              const sceneMotif: ExplainerMotif =
                rawMotifs[0] || orig.motif || "kinetic_explainer_stage";
              const finalSubMotifs = finalSubQueries.map(
                (_, j) => rawMotifs[j] || sceneMotif
              );
              const finalUiFlags = finalSubQueries.map((_, j) => Boolean(rawUiFlags[j]));
              const finalKw =
                cleanKw ||
                finalSubQueries[0] ||
                extractSmartSearchKeywords(orig.animationNotes || [], orig.voiceoverText, orig.headlineText, title);

              nextScenes[idx] = {
                ...orig,
                searchKeywords: finalKw,
                subQueries: finalSubQueries,
                motif: sceneMotif,
                preferCanvasDiagram: finalUiFlags.some(Boolean),
                sceneImages: buildPreSeededSceneImages(orig, finalSubQueries, finalSubMotifs, finalUiFlags),
                palette: unknownPalSet.has(idx) && gemPalette ? gemPalette : orig.palette,
                animation: gemAnim || orig.animation,
              };

              const hash = computeSceneKeywordHash(title, orig);
              cache[hash] = {
                ts: Date.now(),
                searchKeywords: finalKw,
                subQueries: finalSubQueries,
                motif: sceneMotif,
                subMotifs: finalSubMotifs,
                uiFlags: finalUiFlags,
                palette: gemPalette,
                animation: gemAnim,
                model,
              };
            }
          }
          writeKeywordCache(cache);
          updateGeminiCache({
            kind: "keywords",
            keyPayload: { title: normalizeForHash(title), missed: missedIndices.map((i) => normalizeForHash(scenes[i].voiceoverText)) },
            queryText: `${title} ${missedIndices.map((i) => scenes[i].headlineText).join(" ")}`,
            output: {
              voiceMood: resolvedVoiceMood,
              captionStyle: resolvedCaptionStyle,
              musicMood: resolvedMusicMood,
              scenes: missedIndices.map((i) => ({
                index: i,
                searchKeywords: nextScenes[i].searchKeywords,
                subQueries: nextScenes[i].subQueries,
                motif: nextScenes[i].motif,
                palette: nextScenes[i].palette,
              })),
            },
            model,
            promptTokens,
            outputTokens,
          });
        }
      }
    } catch {
      // Fall through to domain-agnostic local extractor if API times out or is unreachable
    }
  }

  // Step 3: Fill any remaining unresolved scenes deterministically (no caching of fallback as Gemini)
  for (const idx of missedIndices) {
    const cur = nextScenes[idx];
    if (!cur.subQueries || cur.subQueries.length === 0) {
      nextScenes[idx] = {
        ...cur,
        searchKeywords:
          cur.searchKeywords ||
          extractSmartSearchKeywords(cur.animationNotes || [], cur.voiceoverText, cur.headlineText, title),
        subQueries: extractSceneSubQueries(cur.animationNotes || [], cur.voiceoverText, cur.headlineText, title),
      };
    }
  }

  return {
    scenes: nextScenes,
    voiceMood: resolvedVoiceMood,
    captionStyle: resolvedCaptionStyle,
    musicMood: resolvedMusicMood,
    cacheHits,
    cacheMisses: missedIndices.length,
    promptTokens,
    outputTokens,
    cachedTokensSaved,
    usedGemini,
  };
}
