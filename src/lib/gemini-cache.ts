import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { classifyArchetypeWithConfidence } from "@/lib/rl-engine";
import { deriveVisualAndPacingWithConfidence } from "@/lib/script-parser";
import type { CaptionStyle, VideoArchetype, VoiceMood } from "@/types/studio";

function getGeminiEndpoint(): string {
  return getEnvUrl("GEMINI_API_BASE_URL");
}
const UNIFIED_CACHE_FILE = path.join(process.cwd(), "data", "cache", "gemini-unified-cache.json");
const KEY_USAGE_AUDIT_FILE = path.join(process.cwd(), "data", "cache", "gemini-key-usage.json");

export type GeminiCacheKind =
  | "generate"
  | "keywords"
  | "script_classify"
  | "script_heal"
  | "suggest_ideas"
  | "director_chat"
  | "patch"
  | "gemini_test";

export interface UnifiedCacheEntry<T = unknown> {
  hash: string;
  kind: GeminiCacheKind;
  queryText: string;
  tokens: string[];
  output: T;
  model?: string;
  promptTokens?: number;
  outputTokens?: number;
  hits: number;
  createdAt: string;
  updatedAt: string;
}

interface UnifiedCacheStore {
  version: number;
  entries: Record<string, UnifiedCacheEntry>;
}

let cachedMtime = -1;
let memoryMap = new Map<string, UnifiedCacheEntry>();

export interface Gemini429Diagnostic {
  timestamp: string;
  source: string;
  model: string;
  endpoint: string;
  httpStatus: number;
  retryAfter: string | null;
  geminiStatus: string | null;
  geminiMessage: string | null;
  quotaDetails: unknown;
  rpmUsedLast60s: number;
  maxRpm: number;
}

const geminiRequestTimestamps: number[] = [];
const gemini429Diagnostics: Gemini429Diagnostic[] = [];

export function getGeminiMaxRpm(): number {
  const raw = Number(getEnvVar("GEMINI_MAX_RPM") || "12");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 12;
}

function pruneRpmWindow(now = Date.now()): number[] {
  const cutoff = now - 60_000;
  while (geminiRequestTimestamps.length > 0 && geminiRequestTimestamps[0] < cutoff) {
    geminiRequestTimestamps.shift();
  }
  return geminiRequestTimestamps;
}

/**
 * Safe per-minute pacing check: allows up to GEMINI_MAX_RPM requests in a rolling 60s window.
 * Never blocks on prior 429 errors — only prevents our own app from bursting past X req/min.
 */
export function checkAndReserveGeminiRpmSlot(): {
  allowed: boolean;
  rpmUsed: number;
  maxRpm: number;
  waitMs: number;
} {
  const now = Date.now();
  const maxRpm = getGeminiMaxRpm();
  const window = pruneRpmWindow(now);
  if (window.length >= maxRpm) {
    const oldest = window[0] ?? now;
    const waitMs = Math.max(250, 60_000 - (now - oldest));
    return { allowed: false, rpmUsed: window.length, maxRpm, waitMs };
  }
  window.push(now);
  return { allowed: true, rpmUsed: window.length, maxRpm, waitMs: 0 };
}

/**
 * Legacy helper kept for compatibility: NEVER blocks on 429 errors.
 * Only checks if our safe rolling per-minute RPM budget is currently full.
 */
export function isGeminiInCooldown(_apiKey: string, _model: string): boolean {
  const maxRpm = getGeminiMaxRpm();
  const window = pruneRpmWindow(Date.now());
  return window.length >= maxRpm;
}

/**
 * Records deep diagnostics whenever original Gemini returns HTTP 429 (without blocking future calls).
 */
export function noteGeminiQuotaExceeded(
  _apiKey: string,
  model: string,
  info?: {
    source?: string;
    httpStatus?: number;
    retryAfter?: string | null;
    rawBody?: string;
    endpoint?: string;
  }
): void {
  const window = pruneRpmWindow(Date.now());
  const maxRpm = getGeminiMaxRpm();
  let geminiStatus: string | null = null;
  let geminiMessage: string | null = null;
  let quotaDetails: unknown = null;

  if (info?.rawBody) {
    try {
      const parsed = JSON.parse(info.rawBody) as {
        error?: { status?: string; message?: string; details?: unknown };
      };
      geminiStatus = parsed.error?.status || null;
      geminiMessage = parsed.error?.message || null;
      quotaDetails = parsed.error?.details || null;
    } catch {
      geminiMessage = info.rawBody.slice(0, 300);
    }
  }

  const diag: Gemini429Diagnostic = {
    timestamp: new Date().toISOString(),
    source: info?.source || "unknown",
    model,
    endpoint: info?.endpoint || getGeminiEndpoint(),
    httpStatus: info?.httpStatus || 429,
    retryAfter: info?.retryAfter ?? null,
    geminiStatus,
    geminiMessage,
    quotaDetails,
    rpmUsedLast60s: window.length,
    maxRpm,
  };
  gemini429Diagnostics.unshift(diag);
  if (gemini429Diagnostics.length > 20) gemini429Diagnostics.length = 20;

  console.warn("[GEMINI_429_DEBUG]", JSON.stringify(diag));
}

export function getGeminiDiagnostics(): {
  rpmUsedLast60s: number;
  maxRpm: number;
  recent429s: Gemini429Diagnostic[];
  keyUsageToday: ReturnType<typeof getGeminiKeyUsageAudit>;
} {
  const window = pruneRpmWindow(Date.now());
  return {
    rpmUsedLast60s: window.length,
    maxRpm: getGeminiMaxRpm(),
    recent429s: [...gemini429Diagnostics],
    keyUsageToday: getGeminiKeyUsageAudit(),
  };
}

export interface GeminiKeyEntry {
  slot: string;
  masked: string;
  key: string;
}

export interface GeminiKeyDailyStats {
  slot: string;
  masked: string;
  requestsToday: number;
  successToday: number;
  errors429Today: number;
  otherErrorsToday: number;
  lastStatus: number | null;
  lastError: string | null;
  lastUsedAt: string | null;
}

interface GeminiKeyUsageStore {
  date: string;
  keys: Record<string, GeminiKeyDailyStats>;
}

function getTodayDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function maskKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 6) return "***";
  return `...${trimmed.slice(-4)}`;
}

/**
 * Returns all configured Gemini API keys in priority order:
 * GEMINI_API_KEY -> GEMINI_API_KEY_2 -> GEMINI_API_KEY_3 -> ... -> GEMINI_API_KEY_20 (+ optional GEMINI_API_KEYS).
 */
export function getGeminiApiKeys(): GeminiKeyEntry[] {
  const candidates: Array<{ slot: string; key: string }> = [];
  const primary = (getEnvVar("GEMINI_API_KEY") || "").trim();
  if (primary) candidates.push({ slot: "key_1", key: primary });

  for (let i = 2; i <= 20; i++) {
    const k = (getEnvVar(`GEMINI_API_KEY_${i}`) || "").trim();
    if (k) candidates.push({ slot: `key_${i}`, key: k });
  }

  const extraList = (getEnvVar("GEMINI_API_KEYS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  extraList.forEach((k, idx) => {
    candidates.push({ slot: `key_extra_${idx + 1}`, key: k });
  });

  const seen = new Set<string>();
  const out: GeminiKeyEntry[] = [];
  for (const c of candidates) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    out.push({ slot: c.slot, masked: maskKey(c.key), key: c.key });
  }
  return out;
}

function loadKeyUsageStore(): GeminiKeyUsageStore {
  const today = getTodayDateKey();
  try {
    if (fs.existsSync(KEY_USAGE_AUDIT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(KEY_USAGE_AUDIT_FILE, "utf8")) as GeminiKeyUsageStore;
      if (parsed.date === today && parsed.keys) {
        return parsed;
      }
    }
  } catch {
    // start fresh for today
  }
  return { date: today, keys: {} };
}

function saveKeyUsageStore(store: GeminiKeyUsageStore): void {
  try {
    const dir = path.dirname(KEY_USAGE_AUDIT_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(KEY_USAGE_AUDIT_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

export function recordGeminiKeyAttempt(params: {
  slot: string;
  masked: string;
  status: number;
  errorMessage?: string | null;
}): void {
  const store = loadKeyUsageStore();
  const prev = store.keys[params.slot] || {
    slot: params.slot,
    masked: params.masked,
    requestsToday: 0,
    successToday: 0,
    errors429Today: 0,
    otherErrorsToday: 0,
    lastStatus: null,
    lastError: null,
    lastUsedAt: null,
  };
  const ok = params.status >= 200 && params.status < 300;
  store.keys[params.slot] = {
    ...prev,
    masked: params.masked,
    requestsToday: prev.requestsToday + 1,
    successToday: prev.successToday + (ok ? 1 : 0),
    errors429Today: prev.errors429Today + (params.status === 429 ? 1 : 0),
    otherErrorsToday: prev.otherErrorsToday + (!ok && params.status !== 429 ? 1 : 0),
    lastStatus: params.status,
    lastError: ok ? null : (params.errorMessage || `HTTP ${params.status}`).slice(0, 220),
    lastUsedAt: new Date().toISOString(),
  };
  saveKeyUsageStore(store);
}

export function getGeminiKeyUsageAudit(): {
  date: string;
  totalRequestsToday: number;
  totalSuccessToday: number;
  total429Today: number;
  keys: GeminiKeyDailyStats[];
} {
  const store = loadKeyUsageStore();
  const configured = getGeminiApiKeys();
  const bySlot = new Map<string, GeminiKeyDailyStats>();
  for (const k of configured) {
    bySlot.set(
      k.slot,
      store.keys[k.slot] || {
        slot: k.slot,
        masked: k.masked,
        requestsToday: 0,
        successToday: 0,
        errors429Today: 0,
        otherErrorsToday: 0,
        lastStatus: null,
        lastError: null,
        lastUsedAt: null,
      }
    );
  }
  for (const [slot, st] of Object.entries(store.keys)) {
    if (!bySlot.has(slot)) bySlot.set(slot, st);
  }
  const keys = Array.from(bySlot.values());
  return {
    date: store.date,
    totalRequestsToday: keys.reduce((a, b) => a + b.requestsToday, 0),
    totalSuccessToday: keys.reduce((a, b) => a + b.successToday, 0),
    total429Today: keys.reduce((a, b) => a + b.errors429Today, 0),
    keys,
  };
}

/**
 * Executes a Gemini POST request across all configured API keys in priority order (key_1 -> key_2 -> key_3 -> ...),
 * failing over automatically on 429/quota/auth/5xx errors and auditing every request per key.
 */
export async function executeGeminiWithKeyFailover(params: {
  url: string;
  body: unknown;
  model: string;
  source: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  status: number;
  rawText: string;
  usedKeySlot: string | null;
  usedKeyMasked: string | null;
  attempts: Array<{ slot: string; masked: string; status: number }>;
}> {
  const keys = getGeminiApiKeys();
  if (keys.length === 0 || !params.url) {
    return { ok: false, status: 0, rawText: "", usedKeySlot: null, usedKeyMasked: null, attempts: [] };
  }

  const attempts: Array<{ slot: string; masked: string; status: number }> = [];
  let lastStatus = 0;
  let lastRawText = "";
  let lastSlot: string | null = null;
  let lastMasked: string | null = null;

  for (const entry of keys) {
    const slot = checkAndReserveGeminiRpmSlot();
    if (!slot.allowed && slot.waitMs > 0 && slot.waitMs <= 3500) {
      await new Promise((r) => setTimeout(r, slot.waitMs));
    }

    try {
      const res = await fetch(params.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-goog-api-key": entry.key,
        },
        body: JSON.stringify(params.body),
        signal: AbortSignal.timeout(params.timeoutMs ?? 15000),
      });

      const rawText = await res.text();
      lastStatus = res.status;
      lastRawText = rawText;
      lastSlot = entry.slot;
      lastMasked = entry.masked;
      attempts.push({ slot: entry.slot, masked: entry.masked, status: res.status });

      let errMsg: string | null = null;
      if (!res.ok) {
        try {
          const parsed = JSON.parse(rawText) as { error?: { message?: string } };
          errMsg = parsed.error?.message || `HTTP ${res.status}`;
        } catch {
          errMsg = rawText.slice(0, 200) || `HTTP ${res.status}`;
        }
      }

      recordGeminiKeyAttempt({
        slot: entry.slot,
        masked: entry.masked,
        status: res.status,
        errorMessage: errMsg,
      });

      if (res.ok) {
        return {
          ok: true,
          status: res.status,
          rawText,
          usedKeySlot: entry.slot,
          usedKeyMasked: entry.masked,
          attempts,
        };
      }

      if (res.status === 429) {
        noteGeminiQuotaExceeded(entry.key, params.model, {
          source: `${params.source}[${entry.slot}]`,
          httpStatus: 429,
          retryAfter: res.headers.get("retry-after"),
          rawBody: rawText,
          endpoint: params.url,
        });
      }

      // Fail over to next key on quota/rate-limit/auth/transient server errors
      if (res.status === 429 || res.status === 401 || res.status === 403 || res.status >= 500) {
        continue;
      }
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      lastStatus = 504;
      lastRawText = msg;
      lastSlot = entry.slot;
      lastMasked = entry.masked;
      attempts.push({ slot: entry.slot, masked: entry.masked, status: 504 });
      recordGeminiKeyAttempt({
        slot: entry.slot,
        masked: entry.masked,
        status: 504,
        errorMessage: msg,
      });
      continue;
    }
  }

  return {
    ok: false,
    status: lastStatus,
    rawText: lastRawText,
    usedKeySlot: lastSlot,
    usedKeyMasked: lastMasked,
    attempts,
  };
}

function tokenizeText(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
  return Array.from(new Set(words)).slice(0, 40);
}

function loadStoreIntoMemory(): Map<string, UnifiedCacheEntry> {
  try {
    const stat = fs.statSync(UNIFIED_CACHE_FILE);
    if (stat.mtimeMs === cachedMtime) {
      return memoryMap;
    }
    const raw = JSON.parse(fs.readFileSync(UNIFIED_CACHE_FILE, "utf8")) as UnifiedCacheStore;
    const next = new Map<string, UnifiedCacheEntry>();
    for (const [k, v] of Object.entries(raw.entries || {})) {
      next.set(k, v);
    }
    cachedMtime = stat.mtimeMs;
    memoryMap = next;
    return memoryMap;
  } catch {
    return memoryMap;
  }
}

function persistMemoryToDisk() {
  try {
    const dir = path.dirname(UNIFIED_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Keep up to 600 newest/most-used entries
    const sorted = Array.from(memoryMap.values())
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, 600);
    const entriesObj: Record<string, UnifiedCacheEntry> = {};
    sorted.forEach((e) => {
      entriesObj[e.hash] = e;
    });
    fs.writeFileSync(
      UNIFIED_CACHE_FILE,
      JSON.stringify({ version: 1, entries: entriesObj }, null, 2),
      "utf8"
    );
    cachedMtime = fs.statSync(UNIFIED_CACHE_FILE).mtimeMs;
  } catch {
    // non-fatal
  }
}

export function computeUnifiedCacheHash(kind: GeminiCacheKind, keyPayload: unknown): string {
  const normalized =
    typeof keyPayload === "string"
      ? keyPayload.toLowerCase().replace(/\s+/g, " ").trim()
      : JSON.stringify(keyPayload);
  return crypto.createHash("sha256").update(`${kind}:${normalized}`).digest("hex").slice(0, 24);
}

/**
 * O(1) exact hash cache lookup from in-memory index backed by disk cache.
 */
export function getCachedGeminiOutput<T = unknown>(
  kind: GeminiCacheKind,
  keyPayload: unknown
): { hit: boolean; hash: string; entry?: UnifiedCacheEntry<T> } {
  const map = loadStoreIntoMemory();
  const hash = computeUnifiedCacheHash(kind, keyPayload);
  const existing = map.get(hash) as UnifiedCacheEntry<T> | undefined;
  if (!existing) {
    return { hit: false, hash };
  }
  existing.hits = (existing.hits || 0) + 1;
  existing.updatedAt = new Date().toISOString();
  return { hit: true, hash, entry: existing };
}

/**
 * Saves/updates Gemini output into unified cache so identical or matching future requests cost 0 LLM tokens.
 */
export function updateGeminiCache<T = unknown>(params: {
  kind: GeminiCacheKind;
  keyPayload: unknown;
  queryText: string;
  output: T;
  model?: string;
  promptTokens?: number;
  outputTokens?: number;
}): { hash: string; entry: UnifiedCacheEntry<T> } {
  const map = loadStoreIntoMemory();
  const hash = computeUnifiedCacheHash(params.kind, params.keyPayload);
  const now = new Date().toISOString();
  const prev = map.get(hash);

  const entry: UnifiedCacheEntry<T> = {
    hash,
    kind: params.kind,
    queryText: params.queryText.slice(0, 260),
    tokens: tokenizeText(params.queryText),
    output: params.output,
    model: params.model,
    promptTokens: params.promptTokens ?? prev?.promptTokens ?? 0,
    outputTokens: params.outputTokens ?? prev?.outputTokens ?? 0,
    hits: (prev?.hits || 0) + 1,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };

  map.set(hash, entry);
  persistMemoryToDisk();
  return { hash, entry };
}

/**
 * Fast tokenized search over cached Gemini outputs (filterable by kind & keyword query).
 */
export function searchGeminiCache(
  query = "",
  kind?: GeminiCacheKind,
  limit = 20
): { total: number; results: UnifiedCacheEntry[] } {
  const map = loadStoreIntoMemory();
  const all = Array.from(map.values()).filter((e) => !kind || e.kind === kind);
  const qTokens = tokenizeText(query);

  if (qTokens.length === 0) {
    const recent = [...all]
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, limit);
    return { total: all.length, results: recent };
  }

  const scored = all
    .map((entry) => {
      const hay = entry.queryText.toLowerCase();
      let score = 0;
      for (const qt of qTokens) {
        if (entry.tokens.includes(qt)) score += 3;
        else if (hay.includes(qt)) score += 1;
      }
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.entry.hits || 0) - (a.entry.hits || 0) ||
        new Date(b.entry.updatedAt).getTime() - new Date(a.entry.updatedAt).getTime()
    )
    .slice(0, limit)
    .map((x) => x.entry);

  return { total: all.length, results: scored };
}

export interface InferredScriptMeta {
  archetype: VideoArchetype;
  voiceMood: VoiceMood;
  captionStyle: CaptionStyle;
  musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  instructions: string;
  usedGemini: boolean;
  cacheHit: boolean;
  promptTokens: number;
  outputTokens: number;
}

/**
 * Resolves archetype, visual/pacing instructions, voice mood, music mood & caption style via:
 * 1) Unified disk cache lookup (0 LLM tokens on hit), OR
 * 2) Compact Gemini call on cache miss (writes result to cache immediately), OR
 * 3) Clean structural fallback ONLY if Gemini API is unreachable / quota-limited.
 */
export async function inferScriptMetaWithGeminiCached(
  ideaOrScript: string,
  userInstructions: string
): Promise<InferredScriptMeta> {
  const archRes = classifyArchetypeWithConfidence(ideaOrScript, userInstructions);
  const visRes = deriveVisualAndPacingWithConfidence(ideaOrScript, archRes.archetype);

  // 1. Check unified cache first (0 LLM tokens)
  const keyPayload = {
    text: ideaOrScript.slice(0, 600),
    inst: userInstructions.slice(0, 120),
  };
  const cached = getCachedGeminiOutput<{
    archetype: VideoArchetype;
    voiceMood: VoiceMood;
    captionStyle: CaptionStyle;
    musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
    instructions: string;
  }>("script_classify", keyPayload);

  if (cached.hit && cached.entry?.output) {
    return {
      archetype: cached.entry.output.archetype || archRes.archetype,
      voiceMood: cached.entry.output.voiceMood || "storyteller",
      captionStyle: cached.entry.output.captionStyle || "hormozi_pop",
      musicMood: cached.entry.output.musicMood,
      instructions:
        userInstructions.trim() || cached.entry.output.instructions || visRes.instructions,
      usedGemini: false,
      cacheHit: true,
      promptTokens: 0,
      outputTokens: 0,
    };
  }

  // 2. Call Gemini for dynamic semantic classification when not cached (with multi-key failover)
  const keys = getGeminiApiKeys();
  const model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";

  if (keys.length > 0) {
    try {
      const endpointUrl = `${getGeminiEndpoint()}/${model}:generateContent`;
      const execRes = await executeGeminiWithKeyFailover({
        url: endpointUrl,
        model,
        source: "inferScriptMetaWithGeminiCached",
        timeoutMs: 7000,
        body: {
          system_instruction: {
            parts: [
              {
                text:
                  'Classify short-video script semantically into JSON: {"archetype":"hook_story"|"fast_listicle"|"visual_explainer"|"product_showcase"|"myth_buster"|"cinematic_quote","voiceMood":"energetic"|"storyteller"|"authoritative"|"warm"|"dramatic","captionStyle":"hormozi_pop"|"neon_cyber"|"minimal_editorial"|"bold_highlighter","musicMood":"suspense_electronic"|"upbeat_drive"|"warm_ambient"|"none","instructions":"<=15 word 9:16 visual & pacing note"}. Respond ONLY with JSON.',
              },
            ],
          },
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: userInstructions.trim()
                    ? `${ideaOrScript.slice(0, 550)}\nUSER_INST:${userInstructions.slice(0, 120)}`
                    : ideaOrScript.slice(0, 620),
                },
              ],
            },
          ],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
        },
      });

      if (execRes.ok) {
        const data = JSON.parse(execRes.rawText) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const parsed = raw
          ? (JSON.parse(raw) as Partial<{
              archetype: VideoArchetype;
              voiceMood: VoiceMood;
              captionStyle: CaptionStyle;
              musicMood: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
              instructions: string;
            }>)
          : null;

        if (parsed?.archetype) {
          const out = {
            archetype: parsed.archetype,
            voiceMood: parsed.voiceMood || "storyteller",
            captionStyle: parsed.captionStyle || "hormozi_pop",
            musicMood: parsed.musicMood,
            instructions: String(parsed.instructions || visRes.instructions).slice(0, 120),
          };
          const pTok = data.usageMetadata?.promptTokenCount || 95;
          const oTok = data.usageMetadata?.candidatesTokenCount || 45;

          updateGeminiCache({
            kind: "script_classify",
            keyPayload,
            queryText: ideaOrScript.slice(0, 160),
            output: out,
            model,
            promptTokens: pTok,
            outputTokens: oTok,
          });

          return {
            ...out,
            instructions: userInstructions.trim() || out.instructions,
            usedGemini: true,
            cacheHit: false,
            promptTokens: pTok,
            outputTokens: oTok,
          };
        }
      }
    } catch {
      // Fall through gracefully
    }
  }

  return {
    archetype: archRes.archetype,
    voiceMood: "storyteller",
    captionStyle: "hormozi_pop",
    instructions: userInstructions.trim() || visRes.instructions,
    usedGemini: false,
    cacheHit: false,
    promptTokens: 0,
    outputTokens: 0,
  };
}
