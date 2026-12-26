import type {
  AnimationPreset,
  CaptionStyle,
  LearnedRule,
  ReferenceImage,
  SfxCue,
  TransitionType,
  VideoArchetype,
  VideoScene,
  VoiceMood,
} from "@/types/studio";
import { computeWordTimings } from "./rl-engine";

export interface ArchetypeDefaults {
  voiceMood: VoiceMood;
  captionStyle: CaptionStyle;
  musicMood: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  hookAnimation: AnimationPreset;
  buildAnimations: AnimationPreset[];
  revealAnimation: AnimationPreset;
  ctaAnimation: AnimationPreset;
  palettes: Array<[string, string, string]>;
  defaultCtaHeadline: string;
  defaultEndScreen: string;
}

/**
 * Deterministic style profiles per script archetype — never random.
 * Missing fields in user scripts are filled using the best fit for the script type.
 */
export const ARCHETYPE_PROFILES: Record<VideoArchetype, ArchetypeDefaults> = {
  hook_story: {
    voiceMood: "dramatic",
    captionStyle: "bold_highlighter",
    musicMood: "suspense_electronic",
    hookAnimation: "whip_zoom_punch",
    buildAnimations: ["ken_burns_zoom", "parallax_pan_right", "glitch_pulse", "parallax_pan_left"],
    revealAnimation: "cinematic_push",
    ctaAnimation: "floating_3d_tilt",
    palettes: [
      ["#e0f2fe", "#38bdf8", "#0284c7"],
      ["#eef2ff", "#6366f1", "#f59e0b"],
      ["#ecfeff", "#06b6d4", "#7c3aed"],
      ["#fef3c7", "#f59e0b", "#ea580c"],
    ],
    defaultCtaHeadline: "WHAT WOULD YOU DO?",
    defaultEndScreen: "LIKE & FOLLOW FOR MORE",
  },
  visual_explainer: {
    voiceMood: "energetic",
    captionStyle: "neon_cyber",
    musicMood: "upbeat_drive",
    hookAnimation: "whip_zoom_punch",
    buildAnimations: ["parallax_pan_right", "floating_3d_tilt", "ken_burns_zoom"],
    revealAnimation: "cinematic_push",
    ctaAnimation: "cinematic_push",
    palettes: [
      ["#dbeafe", "#2563eb", "#06b6d4"],
      ["#ede9fe", "#7c3aed", "#38bdf8"],
      ["#cffafe", "#0891b2", "#10b981"],
    ],
    defaultCtaHeadline: "SAVE THIS BREAKDOWN",
    defaultEndScreen: "FOLLOW FOR MORE EXPLAINERS",
  },
  myth_buster: {
    voiceMood: "authoritative",
    captionStyle: "bold_highlighter",
    musicMood: "suspense_electronic",
    hookAnimation: "glitch_pulse",
    buildAnimations: ["whip_zoom_punch", "parallax_pan_left", "ken_burns_zoom"],
    revealAnimation: "whip_zoom_punch",
    ctaAnimation: "cinematic_push",
    palettes: [
      ["#fef2f2", "#f87171", "#dc2626"],
      ["#eef2ff", "#6366f1", "#f43f5e"],
    ],
    defaultCtaHeadline: "STOP DOING THIS",
    defaultEndScreen: "SAVE & FOLLOW FOR MORE",
  },
  fast_listicle: {
    voiceMood: "energetic",
    captionStyle: "hormozi_pop",
    musicMood: "upbeat_drive",
    hookAnimation: "whip_zoom_punch",
    buildAnimations: ["whip_zoom_punch", "parallax_pan_right", "parallax_pan_left"],
    revealAnimation: "whip_zoom_punch",
    ctaAnimation: "floating_3d_tilt",
    palettes: [
      ["#f3e8ff", "#8b5cf6", "#f59e0b"],
      ["#fff7ed", "#fb923c", "#0ea5e9"],
    ],
    defaultCtaHeadline: "WHICH ONE WAS #1?",
    defaultEndScreen: "SAVE THIS LIST NOW",
  },
  product_showcase: {
    voiceMood: "warm",
    captionStyle: "hormozi_pop",
    musicMood: "upbeat_drive",
    hookAnimation: "cinematic_push",
    buildAnimations: ["floating_3d_tilt", "ken_burns_zoom", "parallax_pan_right"],
    revealAnimation: "cinematic_push",
    ctaAnimation: "floating_3d_tilt",
    palettes: [
      ["#fdf4ff", "#a855f7", "#ec4899"],
      ["#f0f9ff", "#38bdf8", "#f59e0b"],
    ],
    defaultCtaHeadline: "LINK IN BIO TO TRY",
    defaultEndScreen: "TAP SAVE BEFORE IT SELLS OUT",
  },
  cinematic_quote: {
    voiceMood: "storyteller",
    captionStyle: "minimal_editorial",
    musicMood: "warm_ambient",
    hookAnimation: "cinematic_push",
    buildAnimations: ["ken_burns_zoom", "floating_3d_tilt"],
    revealAnimation: "cinematic_push",
    ctaAnimation: "ken_burns_zoom",
    palettes: [
      ["#f8fafc", "#cbd5e1", "#0ea5e9"],
      ["#fefce8", "#fde047", "#7c3aed"],
    ],
    defaultCtaHeadline: "READ THAT AGAIN",
    defaultEndScreen: "SHARE WITH SOMEONE WHO NEEDS THIS",
  },
};

export interface ParsedStructuredScript {
  title: string;
  targetDurationSec?: number;
  voiceMood: VoiceMood;
  captionStyle: CaptionStyle;
  captionSize?: "medium" | "large";
  musicMood: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  hasExplicitVoice: boolean;
  hasExplicitMusic: boolean;
  unknownPaletteIndices: number[];
  editingRules: string[];
  globalHighlightWords: string[];
  scenes: VideoScene[];
  gapsFilled: string[];
}

export interface LearnedBehaviorFlags {
  wantsSmoothNoBounce: boolean;
  wantsPunchy: boolean;
  wantsContainAmbient: boolean;
  wantsHideOverlays: boolean;
  wantsMediumCaptions: boolean;
  preferredCaptionStyle?: CaptionStyle;
}

export function extractLearnedBehaviorFlags(learnedRules: LearnedRule[] = []): LearnedBehaviorFlags {
  const active = [...learnedRules]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 10)
    .map((r) => r.ruleText.toLowerCase())
    .join(" | ");

  const wantsSmoothNoBounce = /(avoid screen bouncing|smooth ken_burns_zoom|cinematic_push|no bounce|avoid bouncing)/.test(active);
  const wantsPunchy = !wantsSmoothNoBounce && /(punchier|faster|speed|whip_zoom_punch)/.test(active);
  // Default to true edge-to-edge full-bleed 9:16; only use contain_ambient if explicitly requested without a full-bleed override
  const wantsFullBleed = /(full-bleed|edge-to-edge|no background color|cover)/.test(active);
  const wantsContainAmbient = !wantsFullBleed && /(uncropped wide photo)/.test(active);
  const wantsHideOverlays = /(corner badges|hideoverlays|logos|watermarks)/.test(active);
  const wantsMediumCaptions = /(wrap long captions|never clip|2 lines inside safe)/.test(active);

  let preferredCaptionStyle: CaptionStyle | undefined;
  if (/(bright white|avoid dark spoken caption)/.test(active)) preferredCaptionStyle = "hormozi_pop";
  else if (/(neon cyber|neon_cyber)/.test(active)) preferredCaptionStyle = "neon_cyber";

  return {
    wantsSmoothNoBounce,
    wantsPunchy,
    wantsContainAmbient,
    wantsHideOverlays,
    wantsMediumCaptions,
    preferredCaptionStyle,
  };
}

/**
 * Generates a clean, complete 3-5 word headline from a sentence without ending
 * awkwardly on a trailing preposition/article ("WITH", "THE", "OF", "TO").
 */
export function buildCleanHeadlineFromSentence(sentence: string): string {
  const cleaned = sentence
    .replace(/^(?:wait|stop scrolling|imagine|number\s+\w+|here is|look at|once you see)\s*[:—,-]?\s*/i, "")
    .replace(/[?!.,]+$/, "")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= 4) return words.join(" ").toUpperCase();

  let picked = words.slice(0, 4);
  const trailingStop = new Set(["with", "the", "a", "an", "to", "of", "in", "on", "for", "and", "or", "at", "by"]);
  while (picked.length > 2 && trailingStop.has(picked[picked.length - 1].toLowerCase())) {
    picked = picked.slice(0, -1);
  }
  return picked.join(" ").toUpperCase();
}

/**
 * Extracts explicit total duration caps from scripts (e.g. "Duration: 60 seconds", "1 minute", "45s").
 */
export function extractTargetDurationSec(rawText: string): number | undefined {
  const durLine = /\*\*Duration:?\*\*\s*([^\n]+)/i.exec(rawText)?.[1] || rawText.slice(0, 400);
  const minMatch = /(\d+(?:\.\d+)?)\s*(?:min|minute|minutes)\b/i.exec(durLine);
  if (minMatch) {
    return Math.round(Number(minMatch[1]) * 60);
  }
  const secMatch = /(\d+)\s*(?:sec|secs|second|seconds|s)\b/i.exec(durLine);
  if (secMatch) {
    const val = Number(secMatch[1]);
    if (val >= 10 && val <= 180) return val;
  }
  // Check if final scene end time is specified (e.g. 0:52-1:00 -> 60s)
  const times = Array.from(rawText.matchAll(/\b(\d+):(\d{2})\b/g));
  if (times.length >= 2) {
    const last = times[times.length - 1];
    const total = Number(last[1]) * 60 + Number(last[2]);
    if (total >= 15 && total <= 180) return total;
  }
  return undefined;
}

export function isStructuredScript(raw: string): boolean {
  const sceneMatches = raw.match(/(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:SCENE\s+\d+|FINAL\s+SCENE)/gi);
  const fieldMatches = raw.match(/\*{0,2}(?:Voiceover|Visual(?:s|\s+direction)?|Animation(?:\s+direction)?|On-screen text|Time|Sound(?:\s+effects)?)\b[^*:\n]*:?\*{0,2}/gi);
  return (sceneMatches?.length || 0) >= 2 || (fieldMatches?.length || 0) >= 3;
}

function parseTimeRangeSec(timeStr: string | undefined): number | null {
  if (!timeStr) return null;
  const colonMatch = /(\d+):(\d{2})\s*[–\-to]+\s*(\d+):(\d{2})/i.exec(timeStr);
  if (colonMatch) {
    const start = Number(colonMatch[1]) * 60 + Number(colonMatch[2]);
    const end = Number(colonMatch[3]) * 60 + Number(colonMatch[4]);
    const diff = end - start;
    return diff >= 1.8 && diff <= 24 ? Number(diff.toFixed(2)) : null;
  }
  const bareSecMatch = /(?:\(|^|\s)(\d+)\s*[–\-to]+\s*(\d+)\s*(?:s|sec|secs|seconds)\b/i.exec(timeStr);
  if (bareSecMatch) {
    const start = Number(bareSecMatch[1]);
    const end = Number(bareSecMatch[2]);
    const diff = end - start;
    return diff >= 1.8 && diff <= 24 ? Number(diff.toFixed(2)) : null;
  }
  return null;
}

function inferVoiceMoodFromMeta(voiceText: string, fallback: VoiceMood): VoiceMood {
  const lower = voiceText.toLowerCase();
  if (/(dramatic|suspense|dark|serious|intense)/.test(lower)) return "dramatic";
  if (/(curious|story|calm|thoughtful|narrat)/.test(lower)) return "storyteller";
  if (/(authorit|expert|confident|news|pro)/.test(lower)) return "authoritative";
  if (/(warm|friendly|gentle|hopeful)/.test(lower)) return "warm";
  if (/(energ|fast|hype|excited|punch)/.test(lower)) return "energetic";
  return fallback;
}

function inferMusicFromMeta(
  musicText: string,
  fallback: ArchetypeDefaults["musicMood"]
): ArchetypeDefaults["musicMood"] {
  const lower = musicText.toLowerCase();
  if (!lower) return fallback;
  if (/(none|no music|silent)/.test(lower)) return "none";
  if (/(suspense|electronic|dark|tension|cinematic)/.test(lower)) return "suspense_electronic";
  if (/(warm|hopeful|piano|ambient|soft)/.test(lower)) return "warm_ambient";
  if (/(upbeat|fast|drive|energetic|phonk|trap)/.test(lower)) return "upbeat_drive";
  return fallback;
}

function mapSfxFromText(sfxText: string, beatType: VideoScene["beatType"]): SfxCue {
  const lower = sfxText.toLowerCase();
  if (/(bass|impact|hit|drop|boom)/.test(lower)) return "bass_drop";
  if (/(glitch|alarm|beep|error|tick)/.test(lower)) return "pop";
  if (/(riser|rising|tension|heartbeat|building|ticking)/.test(lower)) return "riser";
  if (/(reveal|hopeful|sparkle|chime)/.test(lower)) return "sparkle";
  if (/(whoosh|swish|transition)/.test(lower)) return "whoosh";
  if (beatType === "hook") return "bass_drop";
  if (beatType === "reveal") return "sparkle";
  if (beatType === "cta") return "bass_drop";
  return "whoosh";
}

function mapAnimationFromNotes(
  notes: string[],
  sfxText: string,
  beatType: VideoScene["beatType"],
  index: number,
  profile: ArchetypeDefaults
): { animation: AnimationPreset; transitionIn: TransitionType; particleOverlay: VideoScene["particleOverlay"] } {
  const joined = `${notes.join(" ")} ${sfxText}`.toLowerCase();

  let animation: AnimationPreset =
    beatType === "hook"
      ? profile.hookAnimation
      : beatType === "reveal"
        ? profile.revealAnimation
        : beatType === "cta"
          ? profile.ctaAnimation
          : profile.buildAnimations[index % profile.buildAnimations.length];

  if (/(glitch|freeze|error|blank|fail)/.test(joined)) animation = "glitch_pulse";
  else if (/(zoom in|zooms into|close-up|closeup)/.test(joined)) animation = "whip_zoom_punch";
  else if (/(zoom out|earth|skyline|city|wide)/.test(joined)) animation = "cinematic_push";
  else if (/(map|conveyor|corridor|street|pan|orbit)/.test(joined)) {
    animation = index % 2 === 0 ? "parallax_pan_right" : "parallax_pan_left";
  }

  let transitionIn: TransitionType = index === 0 ? "hard_cut" : "whip_cut";
  if (/(black screen|flash|reveal|twist|drop)/.test(joined)) transitionIn = "flash_fade";
  else if (/(zoom|satellite|earth)/.test(joined)) transitionIn = "zoom_through";

  let particleOverlay: VideoScene["particleOverlay"] = "film_grain";
  if (/(glitch|digital|stock|cyber|internet|error|network)/.test(joined)) particleOverlay = "grid_pulse";
  else if (/(city|glow|light|hopeful|illuminated|sun)/.test(joined)) particleOverlay = "light_leak";
  else if (/(alarm|shock|impact|fire|chaos|freeze)/.test(joined)) particleOverlay = "sparks";

  return { animation, transitionIn, particleOverlay };
}

const KEYWORD_STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "into", "about", "what",
  "when", "where", "they", "them", "just", "over", "suddenly", "shows", "showing",
  "entire", "becomes", "still", "gradually", "remains", "waking", "grabbing", "their",
  "being", "exchanged", "moves", "moving", "through", "surrounded", "repeatedly",
  "refreshes", "staring", "unfolding", "holding", "opening", "turns", "stuck",
  "close", "closeup", "someone", "loses", "losing", "its", "animated", "animation",
  "giant", "small", "busy", "local", "every", "much", "harder", "could", "would",
  "only", "after", "before", "one", "two", "three", "displays", "display",
  "you", "your", "without", "looking", "days", "seven", "day", "week", "very",
  "far", "less", "more", "most", "even", "here", "there", "then", "than",
  "beat", "camera", "rapidly", "slowly", "briefly", "realistic", "cinematic",
  "pulls", "away", "push", "pushes", "aerial", "view", "continues", "continue",
  "following", "transitioning", "switch", "switches", "begin", "begins", "hang",
  "usual", "tiny", "distant", "almost", "path", "minute", "minutes", "second", "seconds",
  "appears", "visible", "complete", "small", "show", "scene", "reveal",
]);

/**
 * Extracts concrete visual nouns from Animation bullets + Title context
 * so both AI generation and web search match the Title AND the Scene.
 */
export function extractSmartSearchKeywords(
  animationNotes: string[],
  voiceover: string,
  headline: string,
  videoTitle = ""
): string {
  const sceneSource = animationNotes.length > 0 ? animationNotes.slice(0, 2).join(" ") : `${headline} ${voiceover}`;
  const sceneTokens = sceneSource
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !KEYWORD_STOP.has(w));

  const titleTokens = videoTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !KEYWORD_STOP.has(w) && !["forever", "shut", "down", "ways", "stop"].includes(w));

  const picked: string[] = [];
  for (const t of sceneTokens) {
    if (!picked.includes(t)) picked.push(t);
    if (picked.length >= 3) break;
  }
  for (const tt of titleTokens) {
    if (picked.length >= 2) break;
    if (!picked.includes(tt)) picked.push(tt);
  }
  return picked.join(" ") || "futuristic technology city";
}

/**
 * Extracts up to 3 distinct visual queries per scene from animation bullets
 * or multi-sentence voiceovers so long scenes show multiple relevant images every 3-4s.
 */
export function extractSceneSubQueries(
  animationNotes: string[],
  voiceover: string,
  headline: string,
  videoTitle = ""
): string[] {
  const titleTokens = videoTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !KEYWORD_STOP.has(w) && !["forever", "shut", "down", "ways", "stop"].includes(w));
  const titleAnchor = titleTokens[0] || "";

  const voiceoverSentences = voiceover
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);

  let candidates: string[];
  if (voiceoverSentences.length > animationNotes.length && voiceoverSentences.length >= 3) {
    // Domain-agnostic fallback alignment by shared word roots (no hardcoded script topics)
    const usedAnimIndices = new Set<number>();
    candidates = voiceoverSentences.map((vs, idx) => {
      const vsRoots = vs
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 3 && !KEYWORD_STOP.has(w))
        .map((w) => w.slice(0, 4));

      let matchedIdx = -1;
      let bestOverlap = 0;
      animationNotes.forEach((an, ai) => {
        if (usedAnimIndices.has(ai)) return;
        const anLower = an.toLowerCase();
        const overlap = vsRoots.filter((r) => anLower.includes(r)).length;
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          matchedIdx = ai;
        }
      });

      if (matchedIdx >= 0 && bestOverlap >= 1) {
        usedAnimIndices.add(matchedIdx);
        return `${animationNotes[matchedIdx]} ${vs}`;
      }
      if (animationNotes[idx] && voiceoverSentences.length === animationNotes.length) {
        return `${animationNotes[idx]} ${vs}`;
      }
      return vs;
    });
  } else {
    candidates =
      animationNotes.length >= 2
        ? animationNotes
        : animationNotes.length === 1
          ? [animationNotes[0], ...voiceoverSentences.slice(0, 1)]
          : voiceoverSentences;
  }

  const queries: string[] = [];
  for (const item of candidates) {
    const tokens = item
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !KEYWORD_STOP.has(w));
    const picked: string[] = [];
    for (const t of tokens) {
      if (!picked.includes(t)) picked.push(t);
      if (picked.length >= 3) break;
    }
    if (titleAnchor && !picked.includes(titleAnchor) && picked.length < 2) {
      picked.push(titleAnchor);
    }
    const q = picked.join(" ").trim();
    if (q && !queries.includes(q)) {
      queries.push(q);
    }
    if (queries.length >= 5) break;
  }

  if (queries.length === 0) {
    queries.push(extractSmartSearchKeywords(animationNotes, voiceover, headline, videoTitle));
  }
  return queries;
}

/**
 * Returns emergency offline voice tone fallback only when Gemini is unavailable.
 * Semantic voice selection lives in inferScriptMetaWithGeminiCached / keyword-parser-cache.
 */
export function inferVoiceToneFromContext(
  _rawText: string,
  archetype: VideoArchetype
): VoiceMood {
  return (ARCHETYPE_PROFILES[archetype] || ARCHETYPE_PROFILES.hook_story).voiceMood;
}

function extractHighlightWords(
  voiceover: string,
  globalHighlights: string[],
  headline: string
): string[] {
  const voWords = new Set(
    voiceover
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter(Boolean)
  );

  const matched = new Set<string>();
  for (const gh of globalHighlights) {
    for (const part of gh.toLowerCase().split(/\s+/)) {
      if (voWords.has(part)) matched.add(part);
    }
  }

  for (const hw of headline.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/)) {
    if (hw.length > 3 && voWords.has(hw)) matched.add(hw);
  }

  // Fallback high-impact words inside the spoken voiceover
  if (matched.size < 2) {
    const power = voiceover
      .replace(/[^a-zA-Z0-9\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 4)
      .slice(0, 3);
    power.forEach((w) => matched.add(w));
  }

  return Array.from(matched).slice(0, 4);
}

function selectPaletteForScene(
  _notes: string[],
  _voiceover: string,
  index: number,
  profile: ArchetypeDefaults
): { palette: [string, string, string]; isUnknown: boolean } {
  // Always mark palette as unknown so Cache-First Gemini Parser assigns context-tailored hex palettes
  return { palette: profile.palettes[index % profile.palettes.length], isUnknown: true };
}

function inferBeatType(title: string, index: number, total: number): VideoScene["beatType"] {
  const lower = title.toLowerCase();
  if (index === 0 || /hook/.test(lower)) return "hook";
  if (index === total - 1 || /final|cta|ending/.test(lower)) {
    return /twist|reveal/.test(lower) && index < total - 1 ? "reveal" : "cta";
  }
  if (/twist|reveal|secret|shock/.test(lower)) return "reveal";
  if (/proof|hospital|supply|adapt|example|aftermath/.test(lower)) return "proof";
  return "build";
}

function cleanMarkdownEscapes(text: string): string {
  return text
    .replace(/\\([.*_~`!#+\-()[\]{}>|\\])/g, "$1")
    .replace(/\\/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripMarkdownLinksAndCitations(raw: string): string {
  return raw
    .replace(/^\s*\[[^\]]+\]\(https?:\/\/[^)]+\)\s*$/gim, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n");
}

function cleanVoiceoverDelivery(text: string): string {
  const strippedDirectives = text
    .replace(/\s*\*{0,2}(?:Visual(?:s|\s+direction)?|Animation(?:\s+direction)?|On-screen text|End\s+with\s+text|Production\s+Instructions?)\*{0,2}\s*:[\s\S]*$/i, "")
    .trim();
  return cleanMarkdownEscapes(strippedDirectives)
    .replace(/^\([^)]{1,45}\)\s*:?\s*/g, "")
    .replace(/^["“]+|["”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractField(block: string, labelPattern: string): string {
  const re = new RegExp(
    `(?:^|\\n)\\s*(?:\\*\\*)?${labelPattern}(?:\\s*\\([^)]*\\))?:?(?:\\*\\*)?\\s*:?\\s*([\\s\\S]*?)(?=\\n\\s*(?:\\*{0,2}(?:Time|Voiceover|Visual(?:s|\\s+direction)?|Animation(?:\\s+direction)?|On-screen text|End(?:\\s+with)?\\s*text|Sound(?:\\s+effects)?|End screen|Thumbnail|Caption|Production\\s+(?:Instructions?|Notes?))\\b\\s*:?|RETENTION TRIGGER:|#{1,3}\\s|---)|$)`,
    "i"
  );
  const m = re.exec(block);
  return m ? m[1].trim() : "";
}

function extractInlineEndWithText(block: string): string {
  const inlineMatch = /End\s+with\s+text\s*:?\*{0,2}\s*\n*\s*["“*]*([^"\n*”]+)["”*]*/i.exec(block);
  if (!inlineMatch) return "";
  return cleanMarkdownEscapes(inlineMatch[1].replace(/[*"]/g, "")).trim();
}

export function inferCaptionStyleFromScriptContext(
  _rawText: string,
  archetype: VideoArchetype,
  learnedRules: LearnedRule[] = []
): CaptionStyle {
  const flags = extractLearnedBehaviorFlags(learnedRules);
  if (flags.preferredCaptionStyle) return flags.preferredCaptionStyle;
  return (ARCHETYPE_PROFILES[archetype] || ARCHETYPE_PROFILES.hook_story).captionStyle;
}

/**
 * Extracts explicit **Style:** / **Voice:** / **Music:** metadata headers if authored directly in the script;
 * otherwise marks confident:false so Gemini infers bespoke visual & pacing instructions dynamically.
 */
export function deriveVisualAndPacingWithConfidence(
  rawText: string,
  archetype: VideoArchetype
): { instructions: string; confident: boolean } {
  const styleMeta = /\*\*Style:?\*\*\s*([^\n]+)/i.exec(rawText)?.[1]?.trim();
  const musicMeta = /\*\*Music:?\*\*\s*([^\n]+)/i.exec(rawText)?.[1]?.trim();
  const voiceMeta = /\*\*Voice:?\*\*\s*([^\n]+)/i.exec(rawText)?.[1]?.trim();
  if (styleMeta || musicMeta || voiceMeta) {
    return {
      instructions: [styleMeta, voiceMeta, musicMeta].filter(Boolean).join(" • "),
      confident: true,
    };
  }

  return {
    instructions:
      archetype === "fast_listicle"
        ? "Punchy numbered beats, crisp vertical visuals every 2-3s, energetic flow"
        : "Context-matched vertical 9:16 visuals, smooth camera motion, clear explainer pacing",
    confident: false,
  };
}

export function deriveVisualAndPacingFromScript(
  rawText: string,
  archetype: VideoArchetype
): string {
  return deriveVisualAndPacingWithConfidence(rawText, archetype).instructions;
}

export function parseStructuredScript(
  rawText: string,
  archetype: VideoArchetype,
  references: ReferenceImage[],
  learnedRules: LearnedRule[] = []
): ParsedStructuredScript {
  const profile = ARCHETYPE_PROFILES[archetype] || ARCHETYPE_PROFILES.hook_story;
  const gapsFilled: string[] = [];

  // Derive feedback preferences from learned RL memory (used for gaps & styling without overriding explicit script text)
  const flags = extractLearnedBehaviorFlags(learnedRules);

  // Clean pasted Markdown image/citation links so URLs never pollute title or voiceover
  const cleanedRaw = stripMarkdownLinksAndCitations(rawText);

  // Title: # Heading or **Thumbnail text:** or Cover text heading
  const h1Match = /(?:^|\n)#\s+([^\n]+)/.exec(cleanedRaw);
  const thumbMatch = /\*\*Thumbnail text:?\*\*\s*([^\n]+)/i.exec(cleanedRaw);
  const title = cleanMarkdownEscapes(
    (h1Match?.[1] || thumbMatch?.[1] || "AI Cinematic Short")
      .replace(/[*#]/g, "")
      .replace(/^(?:instagram reel|youtube shorts?|tiktok|reel)\s+script\s*:\s*/i, "")
  );
  const targetDurationSec = extractTargetDurationSec(cleanedRaw);

  const voiceMeta = /\*\*(?:Voice|Tone):?\*\*\s*([^\n]+)/i.exec(cleanedRaw)?.[1] || "";
  const musicMeta = /\*\*Music:?\*\*\s*([^\n]+)/i.exec(cleanedRaw)?.[1] || "";
  const styleMeta = /\*\*Style:?\*\*\s*([^\n]+)/i.exec(cleanedRaw)?.[1] || "";

  const contextVoiceFallback = inferVoiceToneFromContext(cleanedRaw, archetype);
  const voiceMood = inferVoiceMoodFromMeta(voiceMeta, contextVoiceFallback);
  if (!voiceMeta) gapsFilled.push(`Selected "${voiceMood}" voice matched to script context`);

  const musicMood = inferMusicFromMeta(musicMeta, profile.musicMood);
  if (!musicMeta) gapsFilled.push(`Selected "${musicMood}" background audio bed`);

  const captionStyle: CaptionStyle = inferCaptionStyleFromScriptContext(
    cleanedRaw,
    archetype,
    learnedRules
  );

  // Editing rules + highlight words + Production Instructions
  const rulesSection =
    /(?:#{1,3}\s*(?:\*{1,2})?(?:EDITING RULES|Important editing rules|Production\s+Instructions?)[^\n]*\n+|\*\*(?:Important editing rules|Production\s+Instructions?):?\*\*\n+)([\s\S]*?)(?=(?:\n\s*#{1,3}\s|\n\s*\*\*Production note|\s*$))/i.exec(
      cleanedRaw
    )?.[1] || "";
  const editingRules = rulesSection
    .split("\n")
    .filter((l) => !/highlight(?:\s+important)?\s+words/i.test(l))
    .map((l) => cleanMarkdownEscapes(l.replace(/^\d+\.\s*|\-\s*/, "")))
    .filter((l) => l.length > 5);

  const highlightMatch = /\*{0,2}Highlight(?:\s+important)?\s+words(?:\s+like)?[^:]*:\*{0,2}\s*([^\n.]+)/i.exec(cleanedRaw);
  const globalHighlightWords = highlightMatch
    ? cleanMarkdownEscapes(highlightMatch[1])
        .replace(/[*"]/g, "")
        .split(/,\s*|\s+and\s+/i)
        .map((w) => w.trim())
        .filter(Boolean)
    : [];

  // Scene blocks: support ## SCENE 1, ### Scene 1 (0-7 sec), **SCENE 1**, FINAL SCENE, and stop cleanly before Production Instructions / closing sections
  const sceneRegex =
    /(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:SCENE\s+\d+|FINAL\s+SCENE)[^\n]*\n([\s\S]*?)(?=(?:\n\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:SCENE\s+\d+|FINAL\s+SCENE)|\n\s*#{1,3}\s*(?:\*{0,2})(?:EDITING RULES|Important editing rules|Production\s+Instructions?|Production\s+notes?|Voiceover delivery|Editing and animation|Instagram publishing)|\n\s*\*\*(?:Production note|Production Instructions?)|$))/gi;
  const sceneHeaders = Array.from(
    cleanedRaw.matchAll(/(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?((?:SCENE\s+\d+|FINAL\s+SCENE)[^\n]*)/gi)
  ).map((m) => m[1].replace(/[*#]/g, "").trim());

  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = sceneRegex.exec(cleanedRaw)) !== null) {
    blocks.push(match[1]);
  }

  // Fallback if regex didn't match scene headers cleanly
  if (blocks.length === 0) {
    blocks.push(cleanedRaw);
  }

  let cursor = 0;
  const unknownPaletteIndices: number[] = [];
  const scenes: VideoScene[] = blocks.slice(0, 12).map((block, idx) => {
    const header = sceneHeaders[idx] || `SCENE ${idx + 1}`;
    const beatType = inferBeatType(header, idx, blocks.length);

    const timeRaw = extractField(block, "Time") || header || block.split("\n").slice(0, 3).join(" ");
    const parsedDur = parseTimeRangeSec(timeRaw);
    const extractedVo = extractField(block, "Voiceover");
    const voRaw = cleanVoiceoverDelivery(extractedVo);

    const voiceoverText =
      voRaw ||
      cleanVoiceoverDelivery(
        block
          .replace(/\*\*[^*]+\*\*/g, "")
          .split("\n")
          .filter((l) => l.trim().length > 8 && !/^\d+\s*[–\-]\s*\d+\s*sec/i.test(l.trim()))[0] || ""
      ) ||
      `Look at what happens in step ${idx + 1}.`;

    const wordCount = voiceoverText.split(/\s+/).filter(Boolean).length;
    const estimatedDur = Math.max(2.6, Math.min(12.0, Number((wordCount / 2.45 + 0.5).toFixed(2))));
    const durationSec = parsedDur ?? estimatedDur;
    if (!parsedDur) gapsFilled.push(`Estimated Scene #${idx + 1} duration (${durationSec}s) from speech length`);

    const rawVisualField = [
      extractField(block, "Visual(?:s|\\s+direction)?"),
      extractField(block, "Animation(?:\\s+direction)?"),
    ]
      .filter(Boolean)
      .join("\n")
      .replace(/\s*End\s+with\s+text\s*:[\s\S]*$/i, "")
      .trim();

    const animationNotes = rawVisualField
      .split(/\n|(?<=[.!?])\s+/)
      .map((l) => cleanMarkdownEscapes(l.replace(/^[-*•]\s*(?:beat\s*\d+\s*:\s*)?/i, "")))
      .filter((l) => l.length > 3 && !/^bold text appears:?$/i.test(l) && !/^end\s+with\s+text/i.test(l));

    const inlineEndText = extractInlineEndWithText(block);
    const boldTextLineMatch = /Bold text appears:?\s*\*?\*?([^\n]+)/i.exec(block);
    const onScreenRaw = cleanMarkdownEscapes(
      (extractField(block, "On-screen text") || inlineEndText || boldTextLineMatch?.[1] || "").replace(/["*]/g, "")
    );
    const headlineText = (
      onScreenRaw ||
      (beatType === "cta"
        ? profile.defaultCtaHeadline
        : buildCleanHeadlineFromSentence(voiceoverText))
    ).slice(0, 62);

    if (!onScreenRaw) gapsFilled.push(`Generated Scene #${idx + 1} headline ("${headlineText}")`);

    const sfxRaw = extractField(block, "Sound(?:\\s+effects)?");
    const endScreenRaw = cleanMarkdownEscapes((extractField(block, "End screen") || inlineEndText).replace(/[*"]/g, ""));
    const endScreenText =
      endScreenRaw || (idx === blocks.length - 1 ? profile.defaultEndScreen : undefined);

    const { animation: baseAnim, transitionIn, particleOverlay } = mapAnimationFromNotes(
      animationNotes,
      sfxRaw,
      beatType,
      idx,
      profile
    );
    const animation: AnimationPreset = flags.wantsSmoothNoBounce
      ? idx % 2 === 0
        ? "ken_burns_zoom"
        : "cinematic_push"
      : animationNotes.length === 0 && flags.wantsPunchy
        ? "whip_zoom_punch"
        : baseAnim;
    const sfx = mapSfxFromText(sfxRaw, beatType);
    const paletteRes = selectPaletteForScene(animationNotes, voiceoverText, idx, profile);
    const palette = paletteRes.palette;
    if (paletteRes.isUnknown) {
      unknownPaletteIndices.push(idx);
    }
    const emphasisWords = extractHighlightWords(voiceoverText, globalHighlightWords, headlineText);
    const searchKeywords = extractSmartSearchKeywords(animationNotes, voiceoverText, headlineText, title);
    const subQueries = extractSceneSubQueries(animationNotes, voiceoverText, headlineText, title);

    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + durationSec).toFixed(2));
    cursor = endSec;

    const refId =
      references.length > 0 && idx % 2 === 0
        ? references[(idx / 2) % references.length]?.id || null
        : null;

    const shortLabel = header.includes("—")
      ? header.split("—")[1].trim().slice(0, 26)
      : `SCENE 0${idx + 1}`;

    return {
      id: `scene-${Date.now().toString(36)}-${idx}`,
      index: idx,
      beatType,
      durationSec,
      startSec,
      endSec,
      voiceoverText,
      emphasisWords,
      headlineText,
      subLabel: `0${idx + 1} • ${shortLabel.toUpperCase()}`,
      calloutTag: animationNotes[0]?.split(" ").slice(0, 3).join(" ").toUpperCase() || shortLabel,
      hideOverlays: flags.wantsHideOverlays,
      endScreenText,
      animationNotes: animationNotes.slice(0, 5),
      visualPrompt: `${styleMeta ? styleMeta + ": " : ""}${title} — ${animationNotes.join("; ") || voiceoverText}`,
      searchKeywords,
      subQueries,
      referenceImageId: refId,
      referenceBlendMode: refId ? "hero_cutout" : "full_scene",
      imageFitMode: flags.wantsContainAmbient ? "contain_ambient" : undefined,
      generatedImageUrl: null,
      palette,
      animation,
      motionIntensity: flags.wantsSmoothNoBounce
        ? 1.0
        : beatType === "hook" || animation === "glitch_pulse" || flags.wantsPunchy
          ? 1.5
          : 1.25,
      transitionIn,
      sfx,
      particleOverlay,
      wordTimings: computeWordTimings(voiceoverText, startSec, durationSec, emphasisWords),
    };
  });

  // If script lacks a strong ending CTA and last scene wasn't marked CTA, add endScreenText cleanly
  if (scenes.length > 0 && !scenes[scenes.length - 1].endScreenText) {
    scenes[scenes.length - 1].endScreenText = profile.defaultEndScreen;
    gapsFilled.push(`Added "${profile.defaultEndScreen}" end-screen CTA for engagement`);
  }

  return {
    title,
    targetDurationSec,
    voiceMood,
    captionStyle,
    captionSize: flags.wantsMediumCaptions ? "medium" : "large",
    musicMood,
    hasExplicitVoice: Boolean(voiceMeta.trim()),
    hasExplicitMusic: Boolean(musicMeta.trim()),
    unknownPaletteIndices,
    editingRules,
    globalHighlightWords,
    scenes,
    gapsFilled,
  };
}
