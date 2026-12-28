import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { readPublicVisualAsBase64 } from "@/lib/asset-store";
import type { ReferenceImage, VideoScene } from "@/types/studio";

export interface ResolvedReferenceMap {
  sceneToRefId: Map<number, string>;
  conflicts: string[];
}

const INVALID_REF_STATUSES = new Set(["NOT_READABLE", "REJECTED", "FAILED", "IGNORED"]);

function isSceneIdMatched(sc: VideoScene, targets: string[]): boolean {
  if (!targets || targets.length === 0) return false;
  const set = new Set(targets.map((t) => t.trim().toLowerCase()));
  return (
    set.has(sc.id.toLowerCase()) ||
    set.has(`scene_${sc.index + 1}`) ||
    set.has(`scene_${String(sc.index + 1).padStart(3, "0")}`) ||
    set.has(String(sc.index + 1)) ||
    set.has(String(sc.index))
  );
}

function isTimestampOverlapping(sc: VideoScene, startSec?: number, endSec?: number): boolean {
  if (typeof startSec !== "number" || Number.isNaN(startSec)) return false;
  const effEnd = typeof endSec === "number" && endSec > startSec ? endSec : startSec + 2.0;
  return sc.endSec > startSec && sc.startSec < effEnd;
}

/**
 * Deterministically maps valid references to scenes by SCENE, TIMESTAMP, BOTH (intersection), or AUTO.
 * Never leaks references into unrelated scenes or fails when references are invalid.
 */
export function resolveReferenceMappings(
  references: ReferenceImage[],
  scenes: VideoScene[]
): ResolvedReferenceMap {
  const sceneToRefId = new Map<number, string>();
  const conflicts: string[] = [];

  for (const ref of references) {
    if (ref.processingStatus && INVALID_REF_STATUSES.has(ref.processingStatus)) continue;
    if (!ref.normalizedAssetUrl && !ref.dataUrl) continue;

    const mapping = ref.mapping;
    const mode = mapping?.mode || "AUTO";

    if (mode === "SCENE") {
      for (const sc of scenes) {
        if (isSceneIdMatched(sc, mapping?.sceneIds || []) && !sceneToRefId.has(sc.index)) {
          sceneToRefId.set(sc.index, ref.id);
        }
      }
    } else if (mode === "TIMESTAMP") {
      for (const sc of scenes) {
        if (isTimestampOverlapping(sc, mapping?.startTimeSec, mapping?.endTimeSec) && !sceneToRefId.has(sc.index)) {
          sceneToRefId.set(sc.index, ref.id);
        }
      }
    } else if (mode === "BOTH") {
      let anyIntersection = false;
      for (const sc of scenes) {
        const sidOk = isSceneIdMatched(sc, mapping?.sceneIds || []);
        const tsOk = isTimestampOverlapping(sc, mapping?.startTimeSec, mapping?.endTimeSec);
        if (sidOk && tsOk) {
          anyIntersection = true;
          if (!sceneToRefId.has(sc.index)) sceneToRefId.set(sc.index, ref.id);
        }
      }
      if (!anyIntersection) {
        conflicts.push(
          `Reference '${ref.name}' has conflicting scene (${(mapping?.sceneIds || []).join(",")}) and timestamp (${mapping?.startTimeSec ?? "?"}s-${mapping?.endTimeSec ?? "?"}s) mapping.`
        );
      }
    } else if (Array.isArray(ref.matchedSceneIndices)) {
      for (const idx of ref.matchedSceneIndices) {
        if (idx >= 0 && idx < scenes.length && !sceneToRefId.has(idx)) {
          sceneToRefId.set(idx, ref.id);
        }
      }
    }
  }

  return { sceneToRefId, conflicts };
}

/**
 * Evaluates whether a technically valid user reference is actually relevant to the mapped scene.
 * Never approves an invalid or irrelevant image; returns clear failureReason for fallback.
 */
export async function validateReferenceForScene(
  ref: ReferenceImage,
  scene: VideoScene
): Promise<{ approved: boolean; evaluated: boolean; reason: string }> {
  if (ref.processingStatus && INVALID_REF_STATUSES.has(ref.processingStatus)) {
    return { approved: false, evaluated: false, reason: ref.failureReason || `Reference status is ${ref.processingStatus}` };
  }
  const assetUri = ref.normalizedAssetUrl || ref.dataUrl;
  if (!assetUri) {
    return { approved: false, evaluated: false, reason: "Reference image asset is missing." };
  }
  if (ref.validationResult && (!ref.validationResult.accessible || !ref.validationResult.validFormat || !ref.validationResult.validDimensions)) {
    return { approved: false, evaluated: false, reason: ref.failureReason || "Reference failed technical validation." };
  }

  const b64 = readPublicVisualAsBase64(assetUri);
  const apiKey = getEnvVar("OPENAI_API_KEY");
  const baseUrl = getEnvUrl("OPENAI_API_BASE_URL") || "https://api.openai.com/v1";

  if (!b64 || !apiKey) {
    return {
      approved: false,
      evaluated: false,
      reason: "Reference relevance evaluator unavailable; falling back to standard visual pipeline.",
    };
  }

  try {
    const imgDataUrl = b64.startsWith("data:") ? b64 : `data:image/jpeg;base64,${b64}`;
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
                  `Check if this user reference image is relevant and usable for this video scene.\n` +
                  `Narration: "${scene.voiceoverText}"\n` +
                  `Visual intent: "${scene.visualPrompt}"\n` +
                  `Reply ONLY JSON: {"relevant": true|false, "reason": "short explanation"}`,
              },
              { type: "image_url", image_url: { url: imgDataUrl, detail: "low" } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return { approved: false, evaluated: false, reason: `Evaluator HTTP ${res.status}` };
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content || "";
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) {
      const parsed = JSON.parse(raw.slice(s, e + 1)) as { relevant?: boolean; reason?: string };
      return {
        approved: Boolean(parsed.relevant),
        evaluated: true,
        reason: String(parsed.reason || (parsed.relevant ? "Relevant to scene" : "Reference does not match scene requirements")),
      };
    }
  } catch {
    // isolated failure
  }
  return { approved: false, evaluated: false, reason: "Reference evaluator timed out or failed; falling back cleanly." };
}
