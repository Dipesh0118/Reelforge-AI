import { logApiExchange, loggedFetch } from "@/lib/api-logger";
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

  const modePriority: Record<string, number> = { BOTH: 0, SCENE: 1, TIMESTAMP: 2, AUTO: 3 };
  const orderedRefs = [...references].sort(
    (a, b) => (modePriority[a.mapping?.mode || "AUTO"] ?? 3) - (modePriority[b.mapping?.mode || "AUTO"] ?? 3)
  );

  for (const ref of orderedRefs) {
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
  const geminiKeys = Array.from(
    new Set(
      [getEnvVar("GEMINI_API_KEY"), getEnvVar("GEMINI_API_KEY_2"), getEnvVar("GEMINI_API_KEY_3")].filter(
        (k): k is string => Boolean(k)
      )
    )
  );

  if (!b64 || (!apiKey && geminiKeys.length === 0)) {
    return {
      approved: false,
      evaluated: false,
      reason: "Reference relevance evaluator unavailable; falling back to standard visual pipeline.",
    };
  }

  const evalPrompt =
    `Evaluate if this user reference image is genuinely relevant and visually suitable for this 9:16 video scene.\n` +
    `Narration: "${scene.voiceoverText}"\n` +
    `Visual intent: "${scene.visualPrompt}"\n` +
    `Assess:\n` +
    `1. subjectMatch: does the main subject match the scene?\n` +
    `2. actionMatch: does the depicted action/state fit the beat?\n` +
    `3. environmentMatch: does the setting/environment fit?\n` +
    `4. narrativeMeaningMatch: does it communicate the narration's idea?\n` +
    `5. compositionQuality: is it clean, sharp, and free of distracting text/watermarks/bad crop for 9:16?\n` +
    `6. contradictions: list any factual, visual, or thematic contradictions (empty array if none).\n` +
    `Reply ONLY JSON: {"relevant": true|false, "subjectMatch": true|false, "actionMatch": true|false, "environmentMatch": true|false, "narrativeMeaningMatch": true|false, "compositionQuality": true|false, "contradictions": [], "overallScore": 0-100, "reason": "short explanation"}`;

  const parseEvalJson = (raw: string) => {
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s >= 0 && e > s) {
      const parsed = JSON.parse(raw.slice(s, e + 1)) as {
        relevant?: boolean;
        subjectMatch?: boolean;
        actionMatch?: boolean;
        environmentMatch?: boolean;
        narrativeMeaningMatch?: boolean;
        compositionQuality?: boolean;
        contradictions?: unknown[];
        overallScore?: number;
        reason?: string;
      };
      const contradictions = Array.isArray(parsed.contradictions)
        ? parsed.contradictions.map((c) => String(c).trim()).filter(Boolean)
        : [];
      const score = typeof parsed.overallScore === "number" ? parsed.overallScore : parsed.relevant ? 75 : 30;
      const approved =
        Boolean(parsed.relevant) &&
        parsed.subjectMatch !== false &&
        parsed.narrativeMeaningMatch !== false &&
        parsed.compositionQuality !== false &&
        contradictions.length === 0 &&
        score >= 62;
      const contradictionNote = contradictions.length > 0 ? ` Contradictions: ${contradictions.join("; ")}` : "";
      return {
        approved,
        evaluated: true,
        reason: `${String(parsed.reason || (approved ? "Relevant to scene" : "Reference does not match scene requirements"))}${contradictionNote}`,
      };
    }
    return null;
  };

  let lastReason = "Reference relevance evaluator unavailable";

  if (apiKey) {
    try {
      const imgDataUrl = b64.startsWith("data:") ? b64 : `data:image/jpeg;base64,${b64}`;
      const t0 = Date.now();
      const oaiUrl = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const res = await fetch(oaiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.1,
          max_tokens: 260,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: evalPrompt },
                { type: "image_url", image_url: { url: imgDataUrl, detail: "low" } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(10000),
      });
      const elapsedMs = Date.now() - t0;
      if (res.ok) {
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const raw = data.choices?.[0]?.message?.content || "";
        logApiExchange({
          provider: "openai_vision",
          method: "POST",
          url: oaiUrl,
          statusCode: res.status,
          elapsedMs,
          reqSummary: `scene=${scene.id} ref=${ref.id}`,
          resSummary: raw,
        });
        const parsed = parseEvalJson(raw);
        if (parsed) return parsed;
      } else {
        const errTxt = await res.text().catch(() => "");
        logApiExchange({
          provider: "openai_vision",
          method: "POST",
          url: oaiUrl,
          statusCode: res.status,
          elapsedMs,
          reqSummary: `scene=${scene.id} ref=${ref.id}`,
          resSummary: errTxt || `HTTP ${res.status}`,
        });
        lastReason = `Evaluator HTTP ${res.status}`;
      }
    } catch {
      lastReason = "OpenAI Vision request failed";
    }
  }

  // Fallback to Gemini Vision multi-key pool when OpenAI Vision is rate-limited or unavailable
  const rawB64 = b64.includes(",") ? b64.split(",", 2)[1] : b64;
  const geminiBase = getEnvUrl("GEMINI_API_BASE_URL") || "https://generativelanguage.googleapis.com/v1beta/models";
  for (const gKey of geminiKeys) {
    try {
      const t0 = Date.now();
      const gUrl = `${geminiBase.replace(/\/+$/, "")}/gemini-flash-latest:generateContent`;
      const gRes = await fetch(gUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": gKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: evalPrompt },
                { inlineData: { mimeType: "image/jpeg", data: rawB64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0.1, maxOutputTokens: 260 },
        }),
        signal: AbortSignal.timeout(12000),
      });
      const elapsedMs = Date.now() - t0;
      if (gRes.ok) {
        const gData = (await gRes.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = gData.candidates?.[0]?.content?.parts?.[0]?.text || "";
        logApiExchange({
          provider: "gemini_vision",
          method: "POST",
          url: gUrl,
          statusCode: gRes.status,
          elapsedMs,
          reqSummary: `scene=${scene.id} ref=${ref.id}`,
          resSummary: rawText,
        });
        const parsed = parseEvalJson(rawText);
        if (parsed) return parsed;
      } else {
        const errTxt = await gRes.text().catch(() => "");
        logApiExchange({
          provider: "gemini_vision",
          method: "POST",
          url: gUrl,
          statusCode: gRes.status,
          elapsedMs,
          reqSummary: `scene=${scene.id} ref=${ref.id}`,
          resSummary: errTxt || `HTTP ${gRes.status}`,
        });
        lastReason = `Gemini Vision HTTP ${gRes.status}`;
      }
    } catch {
      // try next key
    }
  }

  // Local ML OpenCLIP pixel-level fallback when external Vision APIs are rate-limited (429/403)
  const mlBase = getEnvUrl("VIDEO_INTELLIGENCE_API_URL");
  const mlToken = getEnvVar("VIDEO_INTELLIGENCE_API_TOKEN");
  const mlClientId = getEnvVar("STUDIO_CLIENT_ID");
  const mlClientToken = getEnvVar("STUDIO_CLIENT_TOKEN");
  if (mlBase && mlToken && mlClientId && mlClientToken) {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Intelligence-Token": mlToken,
        "X-Client-Id": mlClientId,
        "X-Client-Token": mlClientToken,
      };
    const mlRes = await loggedFetch("ml_clip_ref", `${mlBase.replace(/\/+$/, "")}/api/v1/rank-candidates`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        scene_id: scene.id,
        narration: scene.voiceoverText,
        visual_intent: scene.visualPrompt || scene.voiceoverText,
        candidates: [
          {
            candidate_id: ref.id,
            provider: "user_reference",
            url: assetUri,
            description: `${ref.name} ${scene.visualPrompt || scene.voiceoverText}`.slice(0, 180),
            image_base64: rawB64,
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
      if (mlRes.ok) {
        const mlData = (await mlRes.json()) as {
          selected_visual?: {
            preference_score?: number;
            passed_hard_gates?: boolean;
            perception_dimensions?: { relevance?: number; aesthetic_appeal?: number };
          };
          candidates?: Array<{
            preference_score?: number;
            passed_hard_gates?: boolean;
            perception_dimensions?: { relevance?: number; aesthetic_appeal?: number };
          }>;
        };
        const top = mlData.selected_visual || mlData.candidates?.[0];
        if (top) {
          const relScore = Number(top.perception_dimensions?.relevance ?? top.preference_score ?? 0);
          const prefScore = Number(top.preference_score ?? relScore);
          const passedGates = Boolean(top.passed_hard_gates);
          const approved = passedGates || (relScore >= 30.0 && prefScore >= 65.0) || (relScore >= 42.0 && prefScore >= 48.0);
          return {
            approved,
            evaluated: true,
            reason: `Local ML/OpenCLIP evaluation (relevance=${relScore.toFixed(1)}, preference=${prefScore.toFixed(1)}, gates=${passedGates}): ${approved ? "Matched scene semantics" : "Low visual-text alignment"}`,
          };
        }
      }
    } catch {
      // local ML fallback unavailable
    }
  }

  return { approved: false, evaluated: false, reason: lastReason };
}
