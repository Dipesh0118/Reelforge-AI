import fs from "fs";
import path from "path";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import type { AssetRightsRecord, VideoScene } from "@/types/studio";

const VISUALS_DIR = path.join(process.cwd(), "data", "private_media", "visuals");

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
 * Stage A Keyframe Relevance Evaluator (OpenAI Vision) before admitting a generated image to the timeline.
 */
async function evaluateGeneratedKeyframe(
  buf: Buffer,
  scene: VideoScene
): Promise<{ approved: boolean; reason: string; evaluated: boolean }> {
  const apiKey = getEnvVar("OPENAI_API_KEY");
  const baseUrl = getEnvUrl("OPENAI_API_BASE_URL") || "https://api.openai.com/v1";
  if (!apiKey) {
    return { approved: false, reason: "Vision evaluator unavailable", evaluated: false };
  }
  const vp = scene.mlDecision?.visual_plan;
  const expected = vp?.literal_visual || scene.visualPrompt || scene.voiceoverText;
  const b64 = buf.toString("base64");
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 140,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  `Evaluate if this 9:16 keyframe accurately depicts the scene: "${expected}". ` +
                  `Narration: "${scene.voiceoverText}". ` +
                  `Reject if it has garbled text, wrong subject, wrong action, or is a generic unrelated portrait. ` +
                  `Reply ONLY JSON: {"approved": true|false, "reason": "short explanation"}`,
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
    if (!res.ok) return { approved: false, reason: `Vision HTTP ${res.status}`, evaluated: false };
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content || "";
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) {
      const parsed = JSON.parse(raw.slice(s, e + 1)) as { approved?: boolean; reason?: string };
      return {
        approved: Boolean(parsed.approved),
        reason: String(parsed.reason || (parsed.approved ? "Keyframe verified by Vision" : "Keyframe rejected by Vision")),
        evaluated: true,
      };
    }
  } catch {
    // non-fatal
  }
  return { approved: false, reason: "Vision evaluator parse failure", evaluated: false };
}

async function callOpenAIImage(prompt: string): Promise<{ buf: Buffer; model: string } | null> {
  const apiKey = getEnvVar("OPENAI_API_KEY");
  const baseUrl = getEnvUrl("OPENAI_API_BASE_URL") || "https://api.openai.com/v1";
  const model = getEnvVar("OPENAI_IMAGE_MODEL") || "gpt-image-1";
  if (!apiKey) return null;

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/images/generations`, {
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

    if (!res.ok) return null;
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
  const apiKey = getEnvVar("GOOGLE_API_KEY") || getEnvVar("GEMINI_API_KEY");
  const baseUrl = getEnvUrl("GEMINI_API_BASE_URL");
  if (!apiKey || !baseUrl) return null;

  try {
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/imagen-3.0-generate-002:predict`;
    const res = await fetch(endpoint, {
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
    if (!res.ok) return null;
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

/**
 * Storyboard-driven keyframe generator with dimension validation, Vision evaluation, and feedback-guided retry.
 */
export async function generateSceneKeyframeWithRouter(
  scene: VideoScene,
  fileKey: string,
  videoTitle: string | undefined,
  budgetState: { aiGenerationsUsed: number; maxAiGenerations?: number },
  stockFailed = false
): Promise<GeneratedMediaResult | null> {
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
      // Never admit an un-evaluated, timed-out, or rejected keyframe to the timeline
      return null;
    }

    const url = saveGeneratedImageBytes(hit.buf, `${fileKey}_a${attempt}`, "png");
    const provider = openAiHit ? "openai_image" : "google_imagen";
    const termsVer = openAiHit ? "openai_api_terms_2026" : "google_cloud_terms_2026";
    return {
      url,
      provider,
      model: hit.model,
      promptUsed: prompt,
      generationMode: "image_keyframe",
      width: dims?.width || 1024,
      height: dims?.height || 1536,
      evaluatorApproved: true,
      evaluatorReason: evalRes.reason,
      rights: buildGeneratedRights(provider, fileKey, termsVer),
    };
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
