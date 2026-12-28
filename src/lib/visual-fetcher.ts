import fs from "fs";
import path from "path";
import { generateSceneKeyframeWithRouter } from "./media-generation-router";
import type { AssetRightsRecord, VideoScene, VisualCandidate, VisualRankingStatus } from "@/types/studio";
import { GENERIC_FUNCTION_WORDS } from "./text-normalize";
import { readPublicVisualAsBase64 } from "@/lib/asset-store";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { callRankVisualCandidates } from "@/lib/intelligence-client";

function buildAssetRightsRecord(params: {
  provider: string;
  assetId: string;
  sourceUrl: string;
  creator: string;
  license: string;
}): AssetRightsRecord {
  const licUpper = (params.license || "UNKNOWN").toUpperCase();
  const isFirstParty = params.provider === "reelforge_canvas" || params.provider === "user_reference";
  const isNonCommercial = /\bNC\b|-NC|NON[-_ ]?COMMERCIAL/.test(licUpper);
  const isNoDerivs = /\bND\b|-ND/.test(licUpper);
  const isCommercialStd =
    isFirstParty ||
    ["PEXELS LICENSE", "PIXABAY CONTENT LICENSE", "UNSPLASH LICENSE", "CC0", "PDM", "BY", "BY-SA", "CC-BY", "CC-BY-SA"].includes(licUpper);

  const commercialAllowed = !isNonCommercial && isCommercialStd;
  const modificationAllowed = !isNoDerivs && (isFirstParty || commercialAllowed);
  const attributionRequired =
    params.provider === "unsplash" ||
    /\bBY\b/.test(licUpper);
  const status: AssetRightsRecord["status"] = isFirstParty
    ? "FIRST_PARTY"
    : isNonCommercial
      ? "NON_COMMERCIAL_RESTRICTED"
      : commercialAllowed
        ? "VERIFIED_COMMERCIAL"
        : "UNKNOWN_LICENSE";

  return {
    provider: params.provider,
    assetId: params.assetId,
    sourceUrl: params.sourceUrl,
    creator: params.creator,
    license: licUpper,
    commercialAllowed,
    modificationAllowed,
    attributionRequired,
    attributionText: attributionRequired
      ? `Visual by ${params.creator} (${params.provider}, ${licUpper})`
      : `${params.provider} (${licUpper})`,
    retrievedAt: new Date().toISOString(),
    status,
  };
}

const VISUALS_DIR = path.join(process.cwd(), "data", "private_media", "visuals");
const UNSPLASH_CACHE_FILE = path.join(process.cwd(), "data", "cache", "unsplash-search.json");
const OPENVERSE_CACHE_FILE = path.join(process.cwd(), "data", "cache", "openverse-search.json");
const triggeredUnsplashDownloads = new Set<string>();
let cachedOpenverseToken: { token: string; expiresAt: number; credsKey: string } | null = null;

const STOP_WORDS = GENERIC_FUNCTION_WORDS;

const WATERMARK_DOMAINS = [
  "shutterstock",
  "istockphoto",
  "gettyimages",
  "alamy",
  "dreamstime",
  "123rf",
  "depositphotos",
  "vecteezy",
  "freepik",
  "stockcake",
  "pngtree",
  "clipart",
  "alamy",
  "yayimages",
  "canstockphoto",
];

function ensureVisualsDir() {
  if (!fs.existsSync(VISUALS_DIR)) {
    fs.mkdirSync(VISUALS_DIR, { recursive: true });
  }
}

export function extractSearchQuery(scene: VideoScene, videoTitle?: string): string {
  const sceneText = scene.searchKeywords || `${scene.headlineText} ${scene.animationNotes?.[0] || scene.voiceoverText}`;
  const titleText = videoTitle || "";
  const combined = `${sceneText} ${titleText}`;
  const words = combined
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));

  const unique: string[] = [];
  for (const w of words) {
    if (!unique.includes(w)) unique.push(w);
    if (unique.length >= 4) break;
  }
  return unique.length > 0 ? unique.join(" ") : "modern technology city";
}

function isCleanPhotoUrl(url: string): boolean {
  const lower = url.toLowerCase();
  if (!lower.startsWith("http")) return false;
  if (lower.endsWith(".svg") || lower.endsWith(".gif") || lower.includes("favicon")) return false;
  return !WATERMARK_DOMAINS.some((bad) => lower.includes(bad));
}

const ARCHIVAL_OR_NON_PHOTO =
  /(\b16\d{2}\b|\b17\d{2}\b|\b18\d{2}\b|\b19[0-5]\d\b|engraving|parchment|manuscript|vintage_map|antique_map|symposium|astronaut|space shuttle|dorothea lange|clipart)/;

function scoreCandidateRelevance(candidateTitle: string, candidateUrl: string, queryWords: string[]): number {
  const haystack = `${candidateTitle} ${candidateUrl}`.toLowerCase();
  const wantsSpaceOrHistory = queryWords.some((w) =>
    /^(space|planet|earth|orbit|satellite|rocket|astronaut|galaxy|vintage|history|antique)$/.test(w)
  );
  if (!wantsSpaceOrHistory && ARCHIVAL_OR_NON_PHOTO.test(haystack)) {
    return -10;
  }
  let score = 0;
  for (const w of queryWords) {
    if (haystack.includes(w)) score += 2;
  }
  return score;
}

interface BatchVisualState {
  openverseBlocked: boolean;
  unsplashBlocked: boolean;
  unsplashFreshCalls: number;
  aiGenerationsUsed: number;
  deadlineMs: number;
}

interface OpenverseCachedItem {
  url: string;
  searchText: string;
  creator: string;
  landingUrl: string;
  sourceName: string;
  license: string;
  isPortrait?: boolean;
}

function readOpenverseCache(): Record<string, { ts: number; items: OpenverseCachedItem[] }> {
  try {
    if (!fs.existsSync(OPENVERSE_CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(OPENVERSE_CACHE_FILE, "utf8")) as Record<
      string,
      { ts: number; items: OpenverseCachedItem[] }
    >;
  } catch {
    return {};
  }
}

function writeOpenverseCache(cache: Record<string, { ts: number; items: OpenverseCachedItem[] }>) {
  try {
    const dir = path.dirname(OPENVERSE_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const entries = Object.entries(cache).slice(-150);
    fs.writeFileSync(OPENVERSE_CACHE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

async function getOpenverseBearerToken(): Promise<string | null> {
  const staticToken = getEnvVar("OPENVERSE_ACCESS_TOKEN");
  if (staticToken) {
    return staticToken;
  }
  const clientId = getEnvVar("OPENVERSE_CLIENT_ID");
  const clientSecret = getEnvVar("OPENVERSE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;

  const credsKey = `${clientId}:${clientSecret}`;
  if (
    cachedOpenverseToken &&
    cachedOpenverseToken.credsKey === credsKey &&
    Date.now() < cachedOpenverseToken.expiresAt - 60_000
  ) {
    return cachedOpenverseToken.token;
  }

  try {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    });
    const openverseBase = getEnvUrl("OPENVERSE_API_BASE_URL");
    if (!openverseBase) return null;
    const res = await fetch(`${openverseBase}/auth_tokens/token/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    cachedOpenverseToken = {
      token: data.access_token,
      expiresAt: Date.now() + Math.max(300, data.expires_in || 36000) * 1000,
      credsKey,
    };
    return cachedOpenverseToken.token;
  } catch {
    return null;
  }
}

function getTitleAnchorWord(videoTitle?: string): string {
  if (!videoTitle) return "";
  const generic = new Set([
    "your", "you", "lying", "forever", "what", "why", "how", "when", "this", "that",
    "stop", "ways", "tips", "tricks", "myths", "truth", "video", "short", "reel",
  ]);
  const words = videoTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w) && !generic.has(w));
  return words[0] || "";
}

/**
 * Curated Openverse Search API:
 * Uses OAuth2 Bearer token if OPENVERSE_CLIENT_ID/SECRET (or OPENVERSE_ACCESS_TOKEN) are configured,
 * querying high-quality real photography sources (flickr, stocksnap, rawpixel, nappy, woc_tech, justtakeitfree)
 * and only including nasa/spacex when the query explicitly involves space topics.
 */
export type { VisualRankingStatus };

function deterministicFallbackRank<T extends { url: string; searchText: string; isPortrait?: boolean }>(
  pool: T[],
  queryWords: string[]
): Array<{ item: T; score: number; reason: string }> {
  const seen = new Set<string>();
  return pool
    .map((item) => {
      const text = (item.searchText || "").toLowerCase();
      const matched = queryWords.filter((w) => w.length > 2 && text.includes(w.toLowerCase()));
      const relScore = queryWords.length > 0 ? Math.round((matched.length / queryWords.length) * 65) : 35;
      const portraitBonus = item.isPortrait ? 15 : 0;
      const dupPenalty = !item.url || seen.has(item.url) ? -40 : 0;
      if (item.url) seen.add(item.url);
      const score = Math.max(0, Math.min(85, relScore + portraitBonus + dupPenalty));
      return {
        item,
        score,
        reason: `Deterministic fallback (ML offline): ${matched.length}/${Math.max(1, queryWords.length)} query terms matched${item.isPortrait ? ", portrait fit" : ""}`,
      };
    })
    .sort((a, b) => b.score - a.score);
}

async function rankPoolWithMl<T extends { url: string; searchText: string; isPortrait?: boolean }>(
  scene: VideoScene,
  query: string,
  pool: T[],
  queryWords: string[]
): Promise<{
  ordered: T[];
  rankingStatus: VisualRankingStatus;
  feedbackByUrl: Map<string, { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number; rankingStatus: VisualRankingStatus }>;
}> {
  const feedbackByUrl = new Map<string, { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number; rankingStatus: VisualRankingStatus }>();
  if (pool.length === 0) return { ordered: pool, rankingStatus: "not_evaluated", feedbackByUrl };
  try {
    const envHint = scene.mlDecision?.visual_plan?.environment || "";
    const lightingHint = scene.mlDecision?.visual_plan?.lighting || "";
    const mlRes = await callRankVisualCandidates({
      narration: `${scene.voiceoverText} ${query} ${envHint} ${lightingHint}`.trim(),
      sceneRole: scene.beatType || "build",
      emotion: scene.mlDecision?.emotion || "curiosity",
      mustHave: queryWords.slice(0, 4),
      containsFactualClaim: scene.mlDecision?.validation?.contains_factual_claim,
      candidates: pool.map((c, idx) => ({
        candidate_id: `cand_${idx}`,
        description: c.searchText || query,
        visual_type: scene.mlDecision?.visual_plan?.visual_type || "photorealistic",
        width: c.isPortrait ? 1080 : 1280,
        height: c.isPortrait ? 1920 : 960,
        source_name: "stock_api",
        image_base64: (c as { imageBase64?: string }).imageBase64,
      })),
    });

    const rankedRows = Array.isArray(mlRes.ranked_candidates)
      ? mlRes.ranked_candidates.map((rc) => ({
        candidate_id: rc.candidate_id,
        final_rank_score: Number(rc.preference_score ?? rc.perception_dimensions?.relevance ?? 50),
        hard_pass: Boolean(rc.passed_hard_gates),
        relevance: Number(rc.perception_dimensions?.relevance ?? 50),
        reason:
          rc.quality_gates?.hard_failures && rc.quality_gates.hard_failures.length > 0
            ? rc.quality_gates.hard_failures.map((f) => f.message || f.code).join("; ")
            : `OpenCLIP+M9 score=${Number(rc.preference_score ?? 50).toFixed(1)}, relevance=${Number(rc.perception_dimensions?.relevance ?? 50).toFixed(1)}`,
      }))
      : Array.isArray(mlRes.ranked)
        ? mlRes.ranked.map((r) => ({ ...r, relevance: 50 }))
        : [];

    const byIdx = new Map<number, (typeof rankedRows)[number]>();
    for (const row of rankedRows) {
      const m = /^cand_(\d+)$/.exec(row.candidate_id || "");
      if (m) byIdx.set(Number(m[1]), row);
    }

    const rejectedCount = rankedRows.filter((r) => !r.hard_pass).length;
    const scored = pool.map((item, idx) => {
      const r = byIdx.get(idx);
      const score = r?.final_rank_score ?? 50;
      const relevance = r?.relevance ?? 50;
      const hardPass = (r?.hard_pass ?? false) && relevance >= 48;
      const status: VisualRankingStatus = hardPass ? "ml_approved" : "rejected";
      const reason = r?.reason || (hardPass ? "ML ranker approved candidate" : "Failed ML semantic/quality gate");
      feedbackByUrl.set(item.url, { mlScore: Number(score.toFixed(1)), hardPass, reason, rejectedCount, rankingStatus: status });
      return { item, score, hardPass };
    });

    scored.sort((a, b) => {
      if (a.hardPass !== b.hardPass) return a.hardPass ? -1 : 1;
      return b.score - a.score;
    });

    // Strict semantic rejection: do NOT force-accept candidates rejected by OpenCLIP/Quality Gates
    const passing = scored.filter((s) => s.hardPass && s.score >= 46);
    return {
      ordered: passing.map((s) => s.item),
      rankingStatus: passing.length > 0 ? "ml_approved" : "rejected",
      feedbackByUrl,
    };
  } catch {
    const fallbackRanked = deterministicFallbackRank(pool, queryWords);
    for (const entry of fallbackRanked) {
      feedbackByUrl.set(entry.item.url, {
        mlScore: entry.score,
        hardPass: false,
        reason: `${entry.reason} — not ML-verified`,
        rejectedCount: 0,
        rankingStatus: "deterministic_fallback",
      });
    }
    return { ordered: fallbackRanked.map((e) => e.item), rankingStatus: "deterministic_fallback", feedbackByUrl };
  }
}

async function fetchOpenversePhoto(
  rawQuery: string,
  fileKey: string,
  usedUrls: Set<string>,
  batchState: BatchVisualState,
  videoTitle?: string,
  scene?: VideoScene
): Promise<{
  url: string;
  keywords: string;
  source: string;
  attribution?: { photographerName: string; photographerUrl: string; sourceName: string };
  rights?: AssetRightsRecord;
  mlFeedback?: { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number };
} | null> {
  if (batchState.openverseBlocked) return null;
  let cleanQ = toPhotoSearchQuery(rawQuery);
  if (!cleanQ) return null;

  const anchor = getTitleAnchorWord(videoTitle);
  const tokens = cleanQ.split(/\s+/).filter(Boolean);
  // Expand 1-word queries using ML visual plan context (subject/environment/action) or title anchor
  if (tokens.length === 1) {
    const mlEnv = toPhotoSearchQuery(scene?.mlDecision?.visual_plan?.environment || "");
    const mlAction = toPhotoSearchQuery((scene?.mlDecision?.visual_plan?.action || "").replace(/_/g, " "));
    const contextWord =
      mlEnv.split(/\s+/).find((w) => w && w !== tokens[0]) ||
      mlAction.split(/\s+/).find((w) => w && w !== tokens[0]) ||
      (anchor && anchor !== tokens[0] ? anchor : "");
    if (contextWord) {
      cleanQ = `${tokens[0]} ${contextWord}`;
    }
  }

  const queryWords = cleanQ.split(/\s+/).filter((w) => w.length > 2);
  const cacheKey = `photo_v2:${cleanQ}`;

  const cache = readOpenverseCache();
  const cachedEntry = cache[cacheKey];
  const cacheFresh = cachedEntry && Date.now() - cachedEntry.ts < 7 * 24 * 60 * 60 * 1000;

  let candidates: OpenverseCachedItem[] = [];
  if (cacheFresh) {
    candidates = cachedEntry.items;
  } else {
    try {
      const token = await getOpenverseBearerToken();
      const headers: Record<string, string> = { "User-Agent": "ReelForgeAI/1.0" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const openverseBase = getEnvUrl("OPENVERSE_API_BASE_URL");
      if (!openverseBase) return null;
      const isSpaceTopic = /\b(space|planet|earth|orbit|satellite|rocket|astronaut|galaxy|mars|moon)\b/i.test(
        `${cleanQ} ${videoTitle || ""}`
      );
      const curatedSources = isSpaceTopic
        ? "flickr,stocksnap,rawpixel,nasa,spacex,nappy,woc_tech,justtakeitfree"
        : "flickr,stocksnap,rawpixel,nappy,woc_tech,justtakeitfree";
      const apiUrl = `${openverseBase}/images/?q=${encodeURIComponent(
        cleanQ
      )}&source=${curatedSources}&license_type=commercial&category=photograph&filter_dead=true&mature=false&page_size=8`;

      const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(12000) });
      if (res.status === 429) {
        batchState.openverseBlocked = true;
        return null;
      }
      if (!res.ok) return null;

      const data = (await res.json()) as {
        results?: Array<{
          url?: string;
          title?: string;
          creator?: string;
          creator_url?: string;
          foreign_landing_url?: string;
          source?: string;
          license?: string;
          width?: number;
          height?: number;
          tags?: Array<{ name?: string }>;
        }>;
      };

      candidates = (data.results || [])
        .filter((r) => r.url && isCleanPhotoUrl(r.url) && (r.width || 600) >= 480 && (r.height || 600) >= 480)
        .map((r) => {
          const tagWords = (r.tags || []).map((t) => t.name || "").join(" ");
          return {
            url: r.url!,
            searchText: `${r.title || ""} ${tagWords}`.toLowerCase(),
            creator: r.creator || "Openverse Creator",
            landingUrl: r.creator_url || r.foreign_landing_url || getEnvUrl("OPENVERSE_SITE_URL"),
            sourceName: `Openverse/${r.source || "cc"}`,
            license: (r.license || "cc").toUpperCase(),
            isPortrait: (r.height || 0) > (r.width || 0),
          };
        });

      cache[cacheKey] = { ts: Date.now(), items: candidates };
      writeOpenverseCache(cache);
    } catch {
      return null;
    }
  }

  const wantsHistorical = queryWords.some((w) => /^(vintage|antique|history|historical)$/.test(w));
  // Require BOTH words to match as whole words on 2-word queries to block tag-spam (e.g. Da Vinci Code, marathon circuit)
  const minRequiredScore = queryWords.length >= 2 ? 4 : 2;
  const ranked = candidates
    .filter((c) => !usedUrls.has(c.url))
    .filter(
      (c) =>
        !/(\b18\d{2}\b|\b19[0-5]\d\b|vintage|libraryofcongress|davinci|cryptex|marathon|colorrun|lightbox|live laugh|letter board|signage|manuscript|engraving|clipart|symposium|astronaut|dorothea lange|queen victoria)/.test(
          `${c.searchText} ${c.creator}`.toLowerCase()
        ) || wantsHistorical
    )
    .map((c) => {
      let score = 0;
      for (const w of queryWords) {
        const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
        if (re.test(c.searchText)) score += 2;
      }
      if (c.isPortrait) score += 1.5;
      return { item: c, score };
    })
    .filter((r) => r.score >= minRequiredScore)
    .sort((a, b) => b.score - a.score);

  const topPool = ranked.slice(0, 3).map((r) => r.item);
  // Pre-download up to 3 candidate images so OpenCLIP inspects real pixels BEFORE picking a winner
  const prefetchedBuffers = new Map<string, Buffer>();
  const enrichedPool = await Promise.all(
    topPool.map(async (cand) => {
      if (Date.now() > batchState.deadlineMs) return cand;
      const buf = await downloadPhotoBytes(cand.url);
      if (buf) {
        prefetchedBuffers.set(cand.url, buf);
        return {
          ...cand,
          imageBase64: `data:image/jpeg;base64,${buf.toString("base64")}`,
        };
      }
      return cand;
    })
  );

  const { ordered: mlOrderedPool, feedbackByUrl } = scene
    ? await rankPoolWithMl(scene, cleanQ, enrichedPool, queryWords)
    : { ordered: enrichedPool, feedbackByUrl: new Map() };

  for (const cand of mlOrderedPool.slice(0, 2)) {
    if (Date.now() > batchState.deadlineMs) break;
    usedUrls.add(cand.url);
    const buf = prefetchedBuffers.get(cand.url) || (await downloadPhotoBytes(cand.url));
    if (buf) {
      return {
        url: saveVisualBuffer(buf, fileKey),
        keywords: cleanQ,
        source: "openverse_photo",
        attribution:
          cand.license !== "CC0" && cand.license !== "PDM"
            ? {
              photographerName: cand.creator,
              photographerUrl: cand.landingUrl,
              sourceName: `${cand.sourceName} (${cand.license})`,
            }
            : undefined,
        rights: buildAssetRightsRecord({
          provider: cand.sourceName || "openverse",
          assetId: cand.url.slice(-36),
          sourceUrl: cand.landingUrl || cand.url,
          creator: cand.creator,
          license: cand.license,
        }),
        mlFeedback: feedbackByUrl.get(cand.url),
      };
    }
  }
  return null;
}

interface UnsplashCachedPhoto {
  url: string;
  downloadLocation: string;
  searchText: string;
  photographerName: string;
  photographerUrl: string;
}

interface UnsplashHit {
  url: string;
  keywords: string;
  source: string;
  attribution: {
    photographerName: string;
    photographerUrl: string;
    sourceName: string;
  };
  rights?: AssetRightsRecord;
  mlFeedback?: { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number };
}

function readUnsplashCache(): Record<string, { ts: number; items: UnsplashCachedPhoto[] }> {
  try {
    if (!fs.existsSync(UNSPLASH_CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(UNSPLASH_CACHE_FILE, "utf8")) as Record<
      string,
      { ts: number; items: UnsplashCachedPhoto[] }
    >;
  } catch {
    return {};
  }
}

function writeUnsplashCache(cache: Record<string, { ts: number; items: UnsplashCachedPhoto[] }>) {
  try {
    const dir = path.dirname(UNSPLASH_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Keep cache bounded to latest 150 queries
    const entries = Object.entries(cache).slice(-150);
    fs.writeFileSync(UNSPLASH_CACHE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

function toPhotoSearchQuery(rawQuery: string): string {
  const words = rawQuery
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(
      (w) =>
        w.length > 2 &&
        !STOP_WORDS.has(w) &&
        !["abstract", "macro", "extremely", "very", "just", "really", "actually"].includes(w)
    );
  if (words.length === 0) return "";
  // Preserve up to 4 action + subject + environment terms so visual events aren't stripped to bare nouns
  return words.slice(0, 4).join(" ");
}

function isPreferDiagramBeat(scene: VideoScene, subIdx: number): boolean {
  const subEntry = scene.sceneImages?.[subIdx];
  if (typeof subEntry?.preferCanvasDiagram === "boolean") {
    return subEntry.preferCanvasDiagram;
  }
  return Boolean(scene.preferCanvasDiagram);
}

/**
 * Official Unsplash Search API (respecting 50/hr Demo limit via disk cache + max 6 calls/video,
 * hotlinking images.unsplash.com CDN, triggering download_location, and keeping attribution).
 */
async function fetchUnsplashPhoto(
  rawQuery: string,
  usedUrls: Set<string>,
  batchState: BatchVisualState,
  scene?: VideoScene
): Promise<UnsplashHit | null> {
  const accessKey = getEnvVar("UNSPLASH_ACCESS_KEY");
  if (!accessKey || batchState.unsplashBlocked) return null;

  const cleanQ = toPhotoSearchQuery(rawQuery);
  if (!cleanQ) return null;
  const queryWords = cleanQ.split(/\s+/).filter((w) => w.length > 2);

  const cache = readUnsplashCache();
  const cachedEntry = cache[cleanQ];
  const cacheFresh = cachedEntry && Date.now() - cachedEntry.ts < 7 * 24 * 60 * 60 * 1000;

  let candidates: UnsplashCachedPhoto[] = [];

  if (cacheFresh) {
    candidates = cachedEntry.items;
  } else {
    // Preserve Unsplash 50/hr Demo quota: cap fresh Unsplash calls at 2 per video
    // and reserve 10 requests/hour buffer.
    if (batchState.unsplashFreshCalls >= 2) return null;
    batchState.unsplashFreshCalls += 1;

    try {
      const unsplashApi = getEnvUrl("UNSPLASH_API_BASE_URL");
      if (!unsplashApi) return null;
      const apiUrl = `${unsplashApi}/search/photos?query=${encodeURIComponent(
        cleanQ
      )}&per_page=8&orientation=portrait&content_filter=high`;
      const res = await fetch(apiUrl, {
        headers: {
          Authorization: `Client-ID ${accessKey}`,
          "Accept-Version": "v1",
        },
        signal: AbortSignal.timeout(7000),
      });

      const remaining = Number(res.headers.get("x-ratelimit-remaining") || "50");
      if (remaining <= 10 || res.status === 403 || res.status === 429) {
        batchState.unsplashBlocked = true;
      }
      if (!res.ok) return null;

      const data = (await res.json()) as {
        results?: Array<{
          width?: number;
          height?: number;
          alt_description?: string | null;
          description?: string | null;
          alternative_slugs?: { en?: string };
          urls?: { raw?: string; regular?: string };
          links?: { download_location?: string };
          user?: { name?: string; links?: { html?: string } };
        }>;
      };

      candidates = (data.results || [])
        .filter((r) => (r.urls?.raw || r.urls?.regular) && r.links?.download_location)
        .map((r) => {
          const hotlinkUrl = r.urls?.raw
            ? `${r.urls.raw}&w=1080&h=1920&fit=crop&auto=format&q=85`
            : r.urls!.regular!;
          const searchText = `${r.alt_description || ""} ${r.description || ""} ${r.alternative_slugs?.en || ""
            }`.toLowerCase();
          return {
            url: hotlinkUrl,
            downloadLocation: r.links!.download_location!,
            searchText,
            photographerName: r.user?.name || "Unsplash Creator",
            photographerUrl: `${r.user?.links?.html || getEnvUrl("UNSPLASH_SITE_URL")
              }?utm_source=video_generator&utm_medium=referral`,
          };
        });

      cache[cleanQ] = { ts: Date.now(), items: candidates };
      writeUnsplashCache(cache);
    } catch {
      return null;
    }
  }

  // Score candidates strictly so unrelated photos or text-sign/meme boards are never chosen
  const minRequiredScore = queryWords.length >= 2 ? 4 : 2;
  const ranked = candidates
    .filter((c) => !usedUrls.has(c.url))
    .filter((c) => !/(lightbox|live laugh|letter board|middle finger|subway logo|sign on the side)/.test(c.searchText))
    .map((c) => {
      let score = 0;
      for (const w of queryWords) {
        if (c.searchText.includes(w)) score += 2;
      }
      return { item: c, score };
    })
    .filter((r) => r.score >= minRequiredScore)
    .sort((a, b) => b.score - a.score);

  const topPool = ranked.slice(0, 4).map((r) => ({ ...r.item, isPortrait: true }));
  const { ordered: mlOrdered, feedbackByUrl } = scene
    ? await rankPoolWithMl(scene, cleanQ, topPool, queryWords)
    : { ordered: topPool, feedbackByUrl: new Map() };
  const picked = mlOrdered[0];
  if (!picked) return null;

  usedUrls.add(picked.url);

  // Trigger download endpoint once per photo per process (saves Demo quota on cache hits)
  if (!triggeredUnsplashDownloads.has(picked.downloadLocation)) {
    triggeredUnsplashDownloads.add(picked.downloadLocation);
    fetch(picked.downloadLocation, {
      headers: { Authorization: `Client-ID ${accessKey}`, "Accept-Version": "v1" },
      signal: AbortSignal.timeout(4000),
    }).catch(() => { });
  }

  return {
    url: picked.url,
    keywords: cleanQ,
    source: "unsplash_photo",
    attribution: {
      photographerName: picked.photographerName,
      photographerUrl: picked.photographerUrl,
      sourceName: "Unsplash",
    },
    rights: buildAssetRightsRecord({
      provider: "unsplash",
      assetId: picked.downloadLocation.slice(-36),
      sourceUrl: picked.photographerUrl,
      creator: picked.photographerName,
      license: "Unsplash License",
    }),
    mlFeedback: feedbackByUrl.get(picked.url),
  };
}

/**
 * Optional Pexels API support if user configures PEXELS_API_KEY in .env.local (200 req/hr free).
 */
async function fetchPexelsPhoto(
  rawQuery: string,
  fileKey: string,
  usedUrls: Set<string>
): Promise<{ url: string; keywords: string; source: string; rights?: AssetRightsRecord } | null> {
  const pexelsKey = getEnvVar("PEXELS_API_KEY");
  if (!pexelsKey) return null;
  const cleanQ = toPhotoSearchQuery(rawQuery);
  if (!cleanQ) return null;

  const pexelsApi = getEnvUrl("PEXELS_API_BASE_URL");
  if (!pexelsApi) return null;

  try {
    const res = await fetch(
      `${pexelsApi}/search?query=${encodeURIComponent(cleanQ)}&orientation=portrait&per_page=5`,
      {
        headers: { Authorization: pexelsKey },
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      photos?: Array<{ alt?: string; src?: { large2x?: string; portrait?: string } }>;
    };
    const words = cleanQ.split(/\s+/);
    const hit = (data.photos || []).find((p) => {
      const imgUrl = p.src?.portrait || p.src?.large2x;
      if (!imgUrl || usedUrls.has(imgUrl)) return false;
      const alt = (p.alt || "").toLowerCase();
      return words.some((w) => alt.includes(w));
    });
    const imgUrl = hit?.src?.portrait || hit?.src?.large2x;
    if (!imgUrl) return null;
    usedUrls.add(imgUrl);
    const buf = await downloadPhotoBytes(imgUrl);
    if (!buf) return null;
    return {
      url: saveVisualBuffer(buf, fileKey),
      keywords: cleanQ,
      source: "pexels_photo",
      rights: buildAssetRightsRecord({
        provider: "pexels",
        assetId: imgUrl.slice(-36),
        sourceUrl: imgUrl,
        creator: "Pexels Creator",
        license: "Pexels License",
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Optional Pixabay API support if user configures PIXABAY_API_KEY in .env.local (100 req/min free).
 */
async function fetchPixabayPhoto(
  rawQuery: string,
  fileKey: string,
  usedUrls: Set<string>
): Promise<{ url: string; keywords: string; source: string; rights?: AssetRightsRecord } | null> {
  const pixabayKey = getEnvVar("PIXABAY_API_KEY");
  if (!pixabayKey) return null;
  const cleanQ = toPhotoSearchQuery(rawQuery);
  if (!cleanQ) return null;

  const pixabayApi = getEnvUrl("PIXABAY_API_BASE_URL");
  if (!pixabayApi) return null;

  try {
    const res = await fetch(
      `${pixabayApi}/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(cleanQ)}&orientation=vertical&safesearch=true&per_page=6`,
      { signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      hits?: Array<{ largeImageURL?: string; tags?: string }>;
    };
    const words = cleanQ.split(/\s+/);
    const hit = (data.hits || []).find((p) => {
      if (!p.largeImageURL || usedUrls.has(p.largeImageURL)) return false;
      const tags = (p.tags || "").toLowerCase();
      return words.some((w) => tags.includes(w));
    });
    if (!hit?.largeImageURL) return null;
    usedUrls.add(hit.largeImageURL);
    const buf = await downloadPhotoBytes(hit.largeImageURL);
    if (!buf) return null;
    return {
      url: saveVisualBuffer(buf, fileKey),
      keywords: cleanQ,
      source: "pixabay_photo",
      rights: buildAssetRightsRecord({
        provider: "pixabay",
        assetId: hit.largeImageURL.slice(-36),
        sourceUrl: hit.largeImageURL,
        creator: "Pixabay Creator",
        license: "Pixabay Content License",
      }),
    };
  } catch {
    return null;
  }
}

// Unmoderated web scraping & watermarked AI generators removed so scenes never show random banners or corner logos.

async function downloadPhotoBytes(imageUrl: string): Promise<Buffer | null> {
  try {
    const res = await fetch(imageUrl, {
      headers: { "User-Agent": "Mozilla/5.0 ReelForgeAI/1.0" },
      signal: AbortSignal.timeout(3800),
    });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (
      !ct.includes("image/jpeg") &&
      !ct.includes("image/webp") &&
      !ct.includes("image/jpg") &&
      !ct.includes("image/png")
    ) {
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length >= 16000 && buf.length <= 4500000 ? buf : null;
  } catch {
    return null;
  }
}

function saveVisualBuffer(buf: Buffer, fileKey: string): string {
  ensureVisualsDir();
  const safeId = fileKey.replace(/[^a-zA-Z0-9_-]/g, "");
  const targetPath = path.join(VISUALS_DIR, `${safeId}.jpg`);
  fs.writeFileSync(targetPath, buf);
  return `/api/media/visuals/${safeId}.jpg?v=${Date.now()}`;
}

export interface VisualFetchResult {
  scenes: VideoScene[];
  imageSources: Record<string, string>;
}

async function fetchOneQueryVisual(
  query: string,
  fileKey: string,
  scene: VideoScene,
  usedUrls: Set<string>,
  batchState: BatchVisualState,
  subIdx: number,
  videoTitle?: string
): Promise<{
  url: string;
  keywords: string;
  source: string;
  motif?: VideoScene["motif"];
  preferCanvasDiagram?: boolean;
  rankingStatus?: VisualRankingStatus;
  candidates?: VisualCandidate[];
  attribution?: { photographerName: string; photographerUrl: string; sourceName: string };
  rights?: AssetRightsRecord;
  mlFeedback?: { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number };
}> {
  const subMotif = scene.sceneImages?.[subIdx]?.motif || scene.motif || "kinetic_explainer_stage";
  const preferCanvasDiagram = isPreferDiagramBeat(scene, subIdx);

  // When Gemini flagged this beat as an App-UI/diagram explainer beat, use animated Canvas stage directly
  if (preferCanvasDiagram) {
    return {
      url: "",
      keywords: query,
      source: "animated_explainer_canvas",
      motif: subMotif,
      preferCanvasDiagram: true,
      rights: buildAssetRightsRecord({
        provider: "reelforge_canvas",
        assetId: `${fileKey}-diagram`,
        sourceUrl: "internal://reelforge-canvas",
        creator: "ReelForge Procedural Stage",
        license: "FIRST_PARTY",
      }),
    };
  }

  // Storyboard-first AI keyframe generation when ML chose GENERATE_IMAGE or scene is high-priority hook/reveal
  if (
    subIdx === 0 &&
    (scene.mlDecision?.op === "GENERATE_IMAGE" ||
      scene.visualStrategy === "generated_image" ||
      scene.beatType === "hook" ||
      scene.beatType === "reveal")
  ) {
    const aiHit = await generateSceneKeyframeWithRouter(scene, fileKey, videoTitle, batchState, false);
    if (aiHit && aiHit.evaluatorApproved) {
      return {
        url: aiHit.url,
        keywords: query,
        source: aiHit.provider,
        rankingStatus: "ml_approved",
        mlFeedback: {
          mlScore: 88,
          hardPass: true,
          reason: aiHit.evaluatorReason,
          rejectedCount: 0,
        },
        motif: subMotif,
        preferCanvasDiagram: false,
        rights: aiHit.rights,
      };
    }
  }

  // Enforce fast batch budget so generation never stalls for minutes
  if (Date.now() > batchState.deadlineMs) {
    return {
      url: "",
      keywords: query,
      source: "animated_explainer_canvas",
      motif: subMotif,
      preferCanvasDiagram: false,
      rights: buildAssetRightsRecord({
        provider: "reelforge_canvas",
        assetId: `${fileKey}-fallback`,
        sourceUrl: "internal://reelforge-canvas",
        creator: "ReelForge Procedural Stage",
        license: "FIRST_PARTY",
      }),
    };
  }

  // Shared cross-provider candidate collection: Pexels + Pixabay + Openverse ranked together
  const [pexelsRes, pixabayRes, openverseRes] = await Promise.allSettled([
    fetchPexelsPhoto(query, fileKey, usedUrls),
    fetchPixabayPhoto(query, fileKey, usedUrls),
    fetchOpenversePhoto(query, fileKey, usedUrls, batchState, videoTitle, scene),
  ]);

  type CandidateHit = NonNullable<Awaited<ReturnType<typeof fetchPexelsPhoto>>>;
  const crossPool: CandidateHit[] = [];
  if (pexelsRes.status === "fulfilled" && pexelsRes.value) crossPool.push(pexelsRes.value);
  if (pixabayRes.status === "fulfilled" && pixabayRes.value) crossPool.push(pixabayRes.value);
  if (openverseRes.status === "fulfilled" && openverseRes.value) crossPool.push(openverseRes.value);

  if (crossPool.length >= 1) {
    const queryWords = toPhotoSearchQuery(query).split(/\s+/).filter(Boolean);
    const rankedCross = await rankPoolWithMl(
      scene,
      query,
      crossPool.map((c) => ({
        ...c,
        searchText: `${c.keywords} ${c.source}`,
        isPortrait: true,
        imageBase64: readPublicVisualAsBase64(c.url),
      })),
      queryWords
    );
    const best = rankedCross.ordered[0];
    const candidates: VisualCandidate[] = crossPool.map((c, idx) => {
      const cFb = rankedCross.feedbackByUrl.get(c.url);
      return {
        id: `${fileKey}_cand_${idx}`,
        url: c.url,
        provider: c.source,
        keywords: c.keywords,
        attribution: (c as { attribution?: { photographerName?: string } }).attribution?.photographerName,
        license: c.rights?.license,
        semanticScore: cFb?.mlScore,
        hardPass: cFb?.hardPass,
        rankingStatus: cFb?.rankingStatus || rankedCross.rankingStatus,
        selectionReason: cFb?.reason,
        rejectionReasons: cFb && !cFb.hardPass ? [cFb.reason] : undefined,
        rights: c.rights,
      };
    });
    if (!best) {
      if (subIdx === 0) {
        const aiHit = await generateSceneKeyframeWithRouter(scene, fileKey, videoTitle, batchState, true);
        if (aiHit) {
          return {
            url: aiHit.url,
            keywords: query,
            source: aiHit.provider,
            rankingStatus: aiHit.evaluatorApproved ? "ml_approved" : "not_evaluated",
            candidates,
            mlFeedback: {
              mlScore: aiHit.evaluatorApproved ? 88 : 50,
              hardPass: aiHit.evaluatorApproved,
              reason: aiHit.evaluatorReason,
              rejectedCount: candidates.length,
            },
            motif: subMotif,
            preferCanvasDiagram: false,
            rights: aiHit.rights,
          };
        }
      }
      // Every stock candidate failed hard ML/quality gates: do NOT force-accept a rejected photo
      return {
        url: "",
        keywords: query,
        source: "animated_explainer_canvas",
        rankingStatus: "rejected",
        candidates,
        mlFeedback: {
          mlScore: candidates[0]?.semanticScore ?? 0,
          hardPass: false,
          reason: candidates[0]?.rejectionReasons?.[0] || "All stock candidates failed semantic/quality gates",
          rejectedCount: candidates.length,
        },
        motif: subMotif,
        preferCanvasDiagram: false,
        rights: buildAssetRightsRecord({
          provider: "reelforge_canvas",
          assetId: `${fileKey}-rejected-fallback`,
          sourceUrl: "internal://reelforge-canvas",
          creator: "ReelForge Procedural Stage",
          license: "FIRST_PARTY",
        }),
      };
    }
    const fb = rankedCross.feedbackByUrl.get(best.url);
    return {
      ...best,
      rankingStatus: fb?.rankingStatus || rankedCross.rankingStatus,
      candidates,
      mlFeedback: fb
        ? { mlScore: fb.mlScore, hardPass: fb.hardPass, reason: fb.reason, rejectedCount: fb.rejectedCount }
        : undefined,
      motif: subMotif,
      preferCanvasDiagram: false,
    };
  }

  // Retry once with concrete core topic phrase if multi-word scene query had 0 hits (e.g. "human brain")
  const titleAnchor = getTitleAnchorWord(videoTitle);
  if (titleAnchor && subIdx === 0) {
    const topicHit = await fetchOpenversePhoto(
      `human ${titleAnchor}`,
      fileKey,
      usedUrls,
      batchState,
      videoTitle,
      scene
    );
    if (topicHit) return { ...topicHit, motif: subMotif, preferCanvasDiagram: false };
  }

  // LAST FALLBACK: Unsplash (strictly after Pexels/Pixabay/Openverse return no verified match)
  if (subIdx === 0) {
    const unsplashHit = await fetchUnsplashPhoto(query, usedUrls, batchState, scene);
    if (unsplashHit) return { ...unsplashHit, motif: subMotif, preferCanvasDiagram: false };
  }

  // If no stock photo matched at all, generate a storyboard-driven AI keyframe before falling back to procedural canvas
  if (subIdx === 0) {
    const aiHit = await generateSceneKeyframeWithRouter(scene, fileKey, videoTitle, batchState, true);
    if (aiHit) {
      return {
        url: aiHit.url,
        keywords: query,
        source: aiHit.provider,
        rankingStatus: aiHit.evaluatorApproved ? "ml_approved" : "not_evaluated",
        mlFeedback: {
          mlScore: aiHit.evaluatorApproved ? 88 : 50,
          hardPass: aiHit.evaluatorApproved,
          reason: aiHit.evaluatorReason,
          rejectedCount: 0,
        },
        motif: subMotif,
        preferCanvasDiagram: false,
        rights: aiHit.rights,
      };
    }
  }

  // Context-matched animated Canvas explainer engine fallback when no photo passes strict matching
  return {
    url: "",
    keywords: query,
    source: "animated_explainer_canvas",
    motif: subMotif,
    preferCanvasDiagram: false,
    rights: buildAssetRightsRecord({
      provider: "reelforge_canvas",
      assetId: `${fileKey}-canvas`,
      sourceUrl: "internal://reelforge-canvas",
      creator: "ReelForge Procedural Stage",
      license: "FIRST_PARTY",
    }),
  };
}

async function fetchSingleSceneVisual(
  scene: VideoScene,
  usedUrls: Set<string>,
  videoTitle: string | undefined,
  forceRefresh: boolean,
  batchState: BatchVisualState
): Promise<{ scene: VideoScene; source: string }> {
  if (scene.referenceImageId && !forceRefresh) {
    return { scene, source: "user_reference" };
  }
  if (
    !forceRefresh &&
    scene.sceneImages &&
    scene.sceneImages.some((img) => Boolean(img.url)) &&
    !scene.sceneImages.some((img) => img.source.includes("wiki"))
  ) {
    return { scene, source: "cached_visual" };
  }

  const baseQuery = extractSearchQuery(scene, videoTitle);
  const subQueries =
    scene.subQueries && scene.subQueries.length > 0 ? scene.subQueries : [baseQuery];

  // Fetch up to 5 distinct visuals for multi-sentence / multi-beat scenes (>= 9s -> 5, >= 7s -> 4, >= 4.2s -> 3)
  const maxForDur = scene.durationSec >= 9.0 ? 5 : scene.durationSec >= 7.0 ? 4 : scene.durationSec >= 4.2 ? 3 : 1;
  const desiredCount = Math.min(maxForDur, Math.max(1, subQueries.length));

  const queriesToFetch = subQueries.slice(0, desiredCount);
  const fetchedImages: Array<{
    url: string;
    keywords: string;
    source: string;
    motif?: VideoScene["motif"];
    preferCanvasDiagram?: boolean;
    rankingStatus?: VisualRankingStatus;
    candidates?: VisualCandidate[];
    attribution?: { photographerName: string; photographerUrl: string; sourceName: string };
    rights?: AssetRightsRecord;
    mlFeedback?: { mlScore: number; hardPass: boolean; reason: string; rejectedCount: number };
  }> = [];

  for (let subIdx = 0; subIdx < queriesToFetch.length; subIdx++) {
    const q = queriesToFetch[subIdx];
    const hit = await fetchOneQueryVisual(
      q,
      `${scene.id}-${subIdx}`,
      scene,
      usedUrls,
      batchState,
      subIdx,
      videoTitle
    );
    fetchedImages.push(hit as (typeof fetchedImages)[number]);
  }

  const firstRealUrl = fetchedImages.find((f) => Boolean(f.url))?.url || null;
  const allCandidates: VisualCandidate[] = [];
  const seenCandUrls = new Set<string>();
  for (const fi of fetchedImages) {
    for (const c of fi.candidates || []) {
      if (c.url && !seenCandUrls.has(c.url)) {
        seenCandUrls.add(c.url);
        allCandidates.push(c);
      }
    }
    if (fi.url && !seenCandUrls.has(fi.url)) {
      seenCandUrls.add(fi.url);
      allCandidates.push({
        id: `${scene.id}_cand_${allCandidates.length}`,
        url: fi.url,
        provider: fi.source,
        keywords: fi.keywords,
        attribution: fi.attribution?.photographerName,
        license: fi.rights?.license,
        semanticScore: fi.mlFeedback?.mlScore,
        hardPass: fi.mlFeedback?.hardPass,
        rankingStatus: fi.rankingStatus || "not_evaluated",
        selectionReason: fi.mlFeedback?.reason,
        rights: fi.rights,
      });
    }
  }
  const primaryStatus: VisualRankingStatus =
    fetchedImages[0]?.rankingStatus || (firstRealUrl ? "deterministic_fallback" : "not_evaluated");

  return {
    scene: {
      ...scene,
      generatedImageUrl: firstRealUrl,
      originalGeneratedImageUrl: scene.originalGeneratedImageUrl || firstRealUrl,
      visualRankingStatus: primaryStatus,
      visualCandidates: allCandidates.slice(0, 8),
      sceneImages: fetchedImages,
    },
    source: fetchedImages.map((f) => f.source).join("+"),
  };
}

/**
 * Fetches sequential/1-by-1 high-relevance visuals per scene (with 402 circuit-breaker & zero random archive dumps),
 * matching BOTH the Video Title and the Scene action.
 */
export async function attachWebVisualsToScenesWithAudit(
  scenes: VideoScene[],
  preferWebImages = true,
  videoTitle?: string,
  forceRefresh = false
): Promise<VisualFetchResult> {
  if (!preferWebImages) {
    return { scenes, imageSources: {} };
  }

  // Pre-warm Openverse bearer token once before parallel workers start
  await getOpenverseBearerToken();

  const usedUrls = new Set<string>();
  const batchState: BatchVisualState = {
    openverseBlocked: false,
    unsplashBlocked: false,
    unsplashFreshCalls: 0,
    aiGenerationsUsed: 0,
    deadlineMs: Date.now() + 38000,
  };
  const results: VideoScene[] = [...scenes];
  const imageSources: Record<string, string> = {};

  // Bounded concurrency (5 workers in parallel) + 38s budget handles Openverse ~6-12s search latency smoothly
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < scenes.length) {
      const i = nextIdx++;
      const item = await fetchSingleSceneVisual(scenes[i], usedUrls, videoTitle, forceRefresh, batchState);
      results[i] = item.scene;
      imageSources[item.scene.id] = item.source;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);

  return { scenes: results, imageSources };
}

export async function attachWebVisualsToScenes(
  scenes: VideoScene[],
  preferWebImages = true,
  videoTitle?: string,
  forceRefresh = false
): Promise<VideoScene[]> {
  const res = await attachWebVisualsToScenesWithAudit(scenes, preferWebImages, videoTitle, forceRefresh);
  return res.scenes;
}

/**
 * Refreshes visuals for a single targeted scene cleanly without touching any other scene.
 */
export async function regenerateSingleSceneVisual(
  scene: VideoScene,
  videoTitle?: string
): Promise<{ scene: VideoScene; source: string }> {
  await getOpenverseBearerToken();
  const usedUrls = new Set<string>();
  const batchState: BatchVisualState = {
    openverseBlocked: false,
    unsplashBlocked: false,
    unsplashFreshCalls: 0,
    aiGenerationsUsed: 0,
    deadlineMs: Date.now() + 18000,
  };
  return fetchSingleSceneVisual(scene, usedUrls, videoTitle, true, batchState);
}
