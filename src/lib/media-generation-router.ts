import crypto from "crypto";
import fs from "fs";
import path from "path";
import { loggedFetch } from "@/lib/api-logger";
import { computeVisualAssetIdentity } from "@/lib/asset-store";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import type { AssetRightsRecord, VideoScene } from "@/types/studio";

const VISUALS_DIR = path.join(process.cwd(), "data", "private_media", "visuals");
const AI_KEYFRAME_CACHE_FILE = path.join(process.cwd(), "data", "cache", "ai-keyframe-cache.json");
const EVAL_VERSION = "vision_multidim_v3";
const PREP_VERSION = "portrait_9_16_v1";
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface KeyframeEvalDimensions {
  subjectMatch: boolean;
  actionMatch: boolean;
  visualQuality: boolean;
  composition: boolean;
  noTextArtifacts: boolean;
}

export interface GeneratedMediaResult {
  url: string;
  provider: "openai_image" | "google_imagen";
  model: string;
  promptUsed: string;
  generationMode: "image_keyframe" | "text_to_video";
  width: number;
  height: number;
  evaluatorApproved: boolean;
  evaluatorReason: string;
  evalDimensions?: KeyframeEvalDimensions;
  contentHash?: string;
  cacheHit?: boolean;
  createdAt?: string;
  rights: AssetRightsRecord;
}

export interface VideoGenerationAvailability {
  available: boolean;
  provider: string;
  reason: string;
}

function parseImageDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG signature + IHDR
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG SOF0/SOF2
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

function buildGeneratedRights(provider: string, assetId: string, termsVersion: string): AssetRightsRecord {
  return {
    provider,
    assetId,
    sourceUrl: `internal://${provider}/${assetId}`,
    creator: `ReelForge ${provider}`,
    license: "AI_GENERATED_PROVIDER_TERMS",
    commercialAllowed: true,
    modificationAllowed: true,
    attributionRequired: false,
    attributionText: "",
    retrievedAt: new Date().toISOString(),
    provenance: "AI_GENERATED",
    licenseStatus: "VERIFIED",
    providerTermsVersion: termsVersion,
    status: "VERIFIED_COMMERCIAL",
  };
}

function saveGeneratedImageBytes(buf: Buffer, fileKey: string, ext = "png"): string {
  if (!fs.existsSync(VISUALS_DIR)) {
    fs.mkdirSync(VISUALS_DIR, { recursive: true });
  }
  const safeId = fileKey.replace(/[^a-zA-Z0-9_-]/g, "");
  const fname = `${safeId}_ai.${ext}`;
  fs.writeFileSync(path.join(VISUALS_DIR, fname), buf);
  return `/api/media/visuals/${fname}?v=${Date.now()}`;
}

function buildStoryboardPrompt(
  scene: VideoScene,
  videoTitle?: string,
  attempt = 1,
  priorFeedback?: string
): string {
  const vp = scene.mlDecision?.visual_plan;
  const subject = vp?.subject?.replace(/_/g, " ") || scene.headlineText || "scene subject";
  const action = vp?.action?.replace(/_/g, " ") || "";
  const env = vp?.environment || "";
  const lighting = vp?.lighting?.replace(/_/g, " ") || "cinematic lighting";
  const literal = vp?.literal_visual || scene.visualPrompt || scene.voiceoverText;

  const base = [
    `Vertical 9:16 cinematic frame for "${videoTitle || "short video"}".`,
    literal,
    subject && action ? `Focus: ${subject} ${action}.` : "",
    env ? `Setting: ${env}.` : "",
    `Lighting: ${lighting}. Clean composition, no text, no watermarks, no split collage.`,
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 620);

  if (attempt > 1 && priorFeedback) {
    return `${base} Fix previous evaluation issue: ${priorFeedback.slice(0, 140)}.`;
  }
  return base;
}

/**
 * Stage A Multi-Dimensional Keyframe Relevance & Quality Evaluator (OpenAI Vision).
 */
export async function evaluateGeneratedKeyframe(
  buf: Buffer,
  scene: VideoScene
): Promise<{
  approved: boolean;
  reason: string;
  evaluated: boolean;
  dimensions?: KeyframeEvalDimensions;
  evaluatorModel: string;
  evaluatorVersion: string;
  evaluatedAt: string;
}> {
  const apiKey = getEnvVar("OPENAI_API_KEY");
  const baseUrl = getEnvUrl("OPENAI_API_BASE_URL") || "https://api.openai.com/v1";
  const evaluatorModel = "gpt-4o-mini";
  const evaluatedAt = new Date().toISOString();
  if (!apiKey) {
    return {
      approved: false,
      reason: "Vision evaluator unavailable",
      evaluated: false,
      evaluatorModel,
      evaluatorVersion: EVAL_VERSION,
      evaluatedAt,
    };
  }
  const vp = scene.mlDecision?.visual_plan;
  const expected = vp?.literal_visual || scene.visualPrompt || scene.voiceoverText;
  const b64 = buf.toString("base64");
  try {
    const res = await loggedFetch("openai_vision", `${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 180,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  `Evaluate this 9:16 keyframe for scene: "${expected}". Narration: "${scene.voiceoverText}". ` +
                  `Check 5 dimensions separately and reply ONLY JSON: ` +
                  `{"subjectMatch": bool, "actionMatch": bool, "visualQuality": bool, "composition": bool, "noTextArtifacts": bool, "approved": bool, "reason": "short explanation"}`,
              },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${b64}`, detail: "low" },
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      return {
        approved: false,
        reason: `Vision HTTP ${res.status}`,
        evaluated: false,
        evaluatorModel,
        evaluatorVersion: EVAL_VERSION,
        evaluatedAt,
      };
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content || "";
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) {
      const parsed = JSON.parse(raw.slice(s, e + 1)) as Partial<KeyframeEvalDimensions> & { approved?: unknown; reason?: unknown };
      // Strict fail-closed schema: every dimension must explicitly be boolean true
      const dims: KeyframeEvalDimensions = {
        subjectMatch: parsed.subjectMatch === true,
        actionMatch: parsed.actionMatch === true,
        visualQuality: parsed.visualQuality === true,
        composition: parsed.composition === true,
        noTextArtifacts: parsed.noTextArtifacts === true,
      };
      const allPass = dims.subjectMatch && dims.actionMatch && dims.visualQuality && dims.composition && dims.noTextArtifacts;
      return {
        approved: parsed.approved === true && allPass,
        reason: String(parsed.reason || (allPass ? "All 5 Vision dimensions passed" : "Failed or missing one or more Vision quality dimensions")),
        evaluated: true,
        dimensions: dims,
        evaluatorModel,
        evaluatorVersion: EVAL_VERSION,
        evaluatedAt,
      };
    }
  } catch {
    // non-fatal
  }
  return {
    approved: false,
    reason: "Vision evaluator timed out or failed",
    evaluated: false,
    evaluatorModel,
    evaluatorVersion: EVAL_VERSION,
    evaluatedAt,
  };
}

const _imageProviderCooldownUntil = new Map<string, number>();
const IMAGE_PROVIDER_COOLDOWN_MS = 10 * 60 * 1000;

async function callOpenAIImage(prompt: string): Promise<{ buf: Buffer; model: string } | null> {
  if ((_imageProviderCooldownUntil.get("openai_image") || 0) > Date.now()) {
    return null;
  }
  const apiKey = getEnvVar("OPENAI_API_KEY");
  const baseUrl = getEnvUrl("OPENAI_API_BASE_URL") || "https://api.openai.com/v1";
  const model = getEnvVar("OPENAI_IMAGE_MODEL") || "gpt-image-1";
  if (!apiKey) return null;

  try {
    const res = await loggedFetch("openai_image", `${baseUrl.replace(/\/+$/, "")}/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        prompt,
        size: model.includes("dall-e-3") ? "1024x1792" : "1024x1536",
        n: 1,
        ...(model.includes("gpt-image") ? { quality: "medium", output_format: "png" } : { response_format: "b64_json" }),
      }),
      signal: AbortSignal.timeout(35000),
    });

    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        _imageProviderCooldownUntil.set("openai_image", Date.now() + IMAGE_PROVIDER_COOLDOWN_MS);
      }
      return null;
    }
    const data = (await res.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>;
    };
    const item = data.data?.[0];
    if (item?.b64_json) {
      const buf = Buffer.from(item.b64_json, "base64");
      if (buf.length > 2000) return { buf, model };
    } else if (item?.url) {
      const imgRes = await fetch(item.url, { signal: AbortSignal.timeout(12000) });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 2000) return { buf, model };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function callGoogleImagen(prompt: string): Promise<{ buf: Buffer; model: string } | null> {
  if ((_imageProviderCooldownUntil.get("google_imagen") || 0) > Date.now()) {
    return null;
  }
  const apiKey = getEnvVar("GOOGLE_API_KEY") || getEnvVar("GEMINI_API_KEY");
  const baseUrl = getEnvUrl("GEMINI_API_BASE_URL");
  if (!apiKey || !baseUrl) return null;

  try {
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/imagen-3.0-generate-002:predict`;
    const res = await loggedFetch("google_imagen", endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: { sampleCount: 1, aspectRatio: "9:16" },
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        _imageProviderCooldownUntil.set("google_imagen", Date.now() + IMAGE_PROVIDER_COOLDOWN_MS);
      }
      return null;
    }
    const data = (await res.json()) as {
      predictions?: Array<{ bytesBase64Encoded?: string }>;
    };
    const b64 = data.predictions?.[0]?.bytesBase64Encoded;
    if (!b64) return null;
    const buf = Buffer.from(b64, "base64");
    return buf.length > 2000 ? { buf, model: "imagen-3.0-generate-002" } : null;
  } catch {
    return null;
  }
}

export function shouldAllowAiGeneration(
  scene: VideoScene,
  budgetState: { aiGenerationsUsed: number; maxAiGenerations?: number },
  stockFailed: boolean
): boolean {
  const cap = budgetState.maxAiGenerations ?? Math.max(2, Number(getEnvVar("MAX_AI_KEYFRAMES_PER_VIDEO") || 5));
  if (budgetState.aiGenerationsUsed >= cap) return false;
  // Importance-based policy: hook & reveal get priority; explanation/build allowed if stock failed; reserve last slot for hook/reveal
  const isHighPriority = scene.beatType === "hook" || scene.beatType === "reveal";
  if (isHighPriority) return true;
  if (stockFailed && budgetState.aiGenerationsUsed < cap - 1) return true;
  return false;
}

export function readApprovedKeyframeCache(
  cacheKey: string,
  cacheFilePath: string = AI_KEYFRAME_CACHE_FILE
): GeneratedMediaResult | null {
  try {
    if (!fs.existsSync(cacheFilePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cacheFilePath, "utf-8")) as Record<string, GeneratedMediaResult>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const hit = raw[cacheKey];
    if (!hit || !hit.evaluatorApproved || !hit.url || !hit.contentHash) return null;
    if (hit.createdAt) {
      const ageMs = Date.now() - Date.parse(hit.createdAt);
      if (!Number.isFinite(ageMs) || ageMs > CACHE_MAX_AGE_MS) return null;
    }
    const cleanSub = hit.url.split("?")[0].replace(/^\/+(?:api\/media|generated)\//, "");
    const absPath = path.join(process.cwd(), "data", "private_media", cleanSub);
    if (!fs.existsSync(absPath)) return null;
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
    if (actualHash !== hit.contentHash) return null;
    return { ...hit, cacheHit: true };
  } catch {
    return null;
  }
}

export function writeApprovedKeyframeCache(
  cacheKey: string,
  result: GeneratedMediaResult,
  cacheFilePath: string = AI_KEYFRAME_CACHE_FILE
): void {
  if (!result.evaluatorApproved || !result.contentHash) return;
  const dir = path.dirname(cacheFilePath);
  const lockPath = `${cacheFilePath}.lock`;
  let acquired = false;
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx");
        fs.closeSync(fd);
        acquired = true;
        break;
      } catch {
        // Recover stale lock (>5s)
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 5000) fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        const waitUntil = Date.now() + 10;
        while (Date.now() < waitUntil) {
          // brief spin
        }
      }
    }

    let raw: Record<string, GeneratedMediaResult> = {};
    if (fs.existsSync(cacheFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cacheFilePath, "utf-8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          raw = parsed as Record<string, GeneratedMediaResult>;
        }
      } catch {
        raw = {};
      }
    }
    const nowMs = Date.now();
    const freshEntries = Object.entries(raw).filter(([, val]) => {
      if (!val || !val.evaluatorApproved || !val.contentHash) return false;
      if (!val.createdAt) return true;
      const age = nowMs - Date.parse(val.createdAt);
      return Number.isFinite(age) && age <= CACHE_MAX_AGE_MS;
    });
    const nextMap = Object.fromEntries(freshEntries);
    nextMap[cacheKey] = { ...result, createdAt: result.createdAt || new Date().toISOString() };
    const bounded = Object.fromEntries(Object.entries(nextMap).slice(-120));
    const tmpPath = `${cacheFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(bounded, null, 2), "utf-8");
    fs.renameSync(tmpPath, cacheFilePath);
  } catch {
    // non-fatal
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Storyboard-driven keyframe generator with approved-only caching, dimension validation, Vision evaluation, and feedback-guided retry.
 */
export async function generateSceneKeyframeWithRouter(
  scene: VideoScene,
  fileKey: string,
  videoTitle: string | undefined,
  budgetState: { aiGenerationsUsed: number; maxAiGenerations?: number },
  stockFailed = false
): Promise<GeneratedMediaResult | null> {
  const basePrompt = buildStoryboardPrompt(scene, videoTitle, 1);
  const modelHint = getEnvVar("OPENAI_IMAGE_MODEL") || "gpt-image-1";
  const refIdentity = scene.referenceImageId
    ? computeVisualAssetIdentity(`/api/media/references/${scene.referenceImageId.replace(/[^a-zA-Z0-9_-]/g, "")}_norm.jpg`)
    : null;
  const refCachePart = refIdentity?.assetHash || scene.referenceImageId || "none";
  const cacheKey = crypto
    .createHash("sha256")
    .update(`${basePrompt}::${modelHint}::${EVAL_VERSION}::${PREP_VERSION}::${refCachePart}`)
    .digest("hex");
  const cachedApproved = readApprovedKeyframeCache(cacheKey);
  if (cachedApproved) return cachedApproved;

  if (!shouldAllowAiGeneration(scene, budgetState, stockFailed)) return null;
  budgetState.aiGenerationsUsed += 1;

  let priorFeedback: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = buildStoryboardPrompt(scene, videoTitle, attempt, priorFeedback);
    const openAiHit = await callOpenAIImage(prompt);
    const googleHit = !openAiHit ? await callGoogleImagen(prompt) : null;
    const hit = openAiHit || googleHit;
    if (!hit) continue;

    const dims = parseImageDimensions(hit.buf);
    if (dims && (dims.width < 512 || dims.height <= dims.width)) {
      priorFeedback = `Output dimensions ${dims.width}x${dims.height} are not portrait 9:16`;
      continue;
    }

    const evalRes = await evaluateGeneratedKeyframe(hit.buf, scene);
    if (!evalRes.evaluated || !evalRes.approved) {
      priorFeedback = evalRes.reason;
      if (attempt < 2) continue;
      // Never admit or cache an un-evaluated, timed-out, or rejected keyframe
      return null;
    }

    const contentHash = crypto.createHash("sha256").update(hit.buf).digest("hex");
    const url = saveGeneratedImageBytes(hit.buf, `${fileKey}_a${attempt}`, "png");
    const provider = openAiHit ? "openai_image" : "google_imagen";
    const termsVer = openAiHit ? "openai_api_terms_2026" : "google_cloud_terms_2026";
    const result: GeneratedMediaResult = {
      url,
      provider,
      model: hit.model,
      promptUsed: prompt,
      generationMode: "image_keyframe",
      width: dims?.width || 1024,
      height: dims?.height || 1536,
      evaluatorApproved: true,
      evaluatorReason: evalRes.reason,
      evalDimensions: evalRes.dimensions,
      contentHash,
      cacheHit: false,
      rights: buildGeneratedRights(provider, fileKey, termsVer),
    };
    writeApprovedKeyframeCache(cacheKey, result);
    return result;
  }
  return null;
}

export function getVideoGenerationAvailability(): VideoGenerationAvailability {
  const hasGoogleCloudToken = Boolean(getEnvVar("GOOGLE_CLOUD_ACCESS_TOKEN") && getEnvVar("GOOGLE_CLOUD_PROJECT_ID"));
  if (hasGoogleCloudToken) {
    return { available: true, provider: "google_veo", reason: "Vertex AI Veo credentials configured." };
  }
  return {
    available: false,
    provider: "none",
    reason: "Text-to-video requires Vertex AI OAuth/GCS or Runway credentials; using generated keyframes + motion.",
  };
}
