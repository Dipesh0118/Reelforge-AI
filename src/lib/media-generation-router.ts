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
  rights: AssetRightsRecord;
}

export interface VideoGenerationAvailability {
  available: boolean;
  provider: string;
  reason: string;
}

function buildGeneratedRights(provider: string, assetId: string): AssetRightsRecord {
  return {
    provider,
    assetId,
    sourceUrl: `internal://${provider}/${assetId}`,
    creator: `ReelForge ${provider}`,
    license: "AI_GENERATED_COMMERCIAL",
    commercialAllowed: true,
    modificationAllowed: true,
    attributionRequired: false,
    attributionText: "",
    retrievedAt: new Date().toISOString(),
    provenance: "AI_GENERATED",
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

function buildStoryboardPrompt(scene: VideoScene, videoTitle?: string, attempt = 1): string {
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
    .slice(0, 650);

  if (attempt > 1) {
    return `${base} Emphasize clear single-subject framing, expressive visual storytelling, and photorealistic depth of field.`;
  }
  return base;
}

async function callOpenAIImage(prompt: string, fileKey: string): Promise<GeneratedMediaResult | null> {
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
      if (buf.length > 2000) {
        const url = saveGeneratedImageBytes(buf, fileKey, "png");
        return {
          url,
          provider: "openai_image",
          model,
          promptUsed: prompt,
          generationMode: "image_keyframe",
          rights: buildGeneratedRights("openai_image", fileKey),
        };
      }
    } else if (item?.url) {
      const imgRes = await fetch(item.url, { signal: AbortSignal.timeout(12000) });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 2000) {
          const url = saveGeneratedImageBytes(buf, fileKey, "png");
          return {
            url,
            provider: "openai_image",
            model,
            promptUsed: prompt,
            generationMode: "image_keyframe",
            rights: buildGeneratedRights("openai_image", fileKey),
          };
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function callGoogleImagen(prompt: string, fileKey: string): Promise<GeneratedMediaResult | null> {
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
    if (buf.length <= 2000) return null;
    const url = saveGeneratedImageBytes(buf, fileKey, "png");
    return {
      url,
      provider: "google_imagen",
      model: "imagen-3.0-generate-002",
      promptUsed: prompt,
      generationMode: "image_keyframe",
      rights: buildGeneratedRights("google_imagen", fileKey),
    };
  } catch {
    return null;
  }
}

/**
 * Storyboard-driven keyframe generator with bounded budget & prompt-refinement retry.
 */
export async function generateSceneKeyframeWithRouter(
  scene: VideoScene,
  fileKey: string,
  videoTitle: string | undefined,
  budgetState: { aiGenerationsUsed: number; maxAiGenerations?: number }
): Promise<GeneratedMediaResult | null> {
  const cap = budgetState.maxAiGenerations ?? Math.max(1, Number(getEnvVar("MAX_AI_KEYFRAMES_PER_VIDEO") || 3));
  if (budgetState.aiGenerationsUsed >= cap) return null;
  budgetState.aiGenerationsUsed += 1;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = buildStoryboardPrompt(scene, videoTitle, attempt);
    const openAiHit = await callOpenAIImage(prompt, fileKey);
    if (openAiHit) return openAiHit;

    const googleHit = await callGoogleImagen(prompt, fileKey);
    if (googleHit) return googleHit;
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
