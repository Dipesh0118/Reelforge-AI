import { loggedFetch } from "@/lib/api-logger";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import { registerJobAbortController } from "@/lib/job-manager";
import { OPERATION_TYPES, type EvaluateAssetResponse, type OperationType, type ScriptAnalysisResult } from "@/types/intelligence";
import type { ReferenceImage } from "@/types/studio";

const VALID_OPS = new Set<string>(OPERATION_TYPES);

function getMlBaseUrl(): string {
  return getEnvUrl("VIDEO_INTELLIGENCE_API_URL");
}

function getMlToken(): string {
  return (getEnvVar("VIDEO_INTELLIGENCE_API_TOKEN") || "").trim();
}

function getServiceClientId(): string {
  return (getEnvVar("STUDIO_CLIENT_ID") || "").trim();
}

function getServiceClientToken(): string {
  return (getEnvVar("STUDIO_CLIENT_TOKEN") || "").trim();
}

function sanitizeOp(raw: unknown, fallback: OperationType = "GENERATE_IMAGE"): OperationType {
  if (typeof raw === "string" && VALID_OPS.has(raw)) {
    return raw as OperationType;
  }
  return fallback;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs = 8500,
  retries = 1,
  jobId?: string,
  externalSignal?: AbortSignal
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (externalSignal?.aborted) {
      throw new Error(`Job ${jobId || "ml"} cancelled`);
    }
    const ctrl = new AbortController();
    const unregister = registerJobAbortController(jobId, ctrl);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSig = externalSignal
      ? AbortSignal.any([ctrl.signal, timeoutSig, externalSignal])
      : AbortSignal.any([ctrl.signal, timeoutSig]);
    try {
      const res = await loggedFetch("ml_engine", url, {
        ...init,
        signal: combinedSig,
      });
      if (res.status >= 500 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (ctrl.signal.aborted || externalSignal?.aborted) {
        throw err instanceof Error ? err : new Error(`Job ${jobId || "ml"} cancelled`);
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    } finally {
      unregister();
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("ML Intelligence API request failed");
}

export async function callIngestReference(params: {
  refId: string;
  sourceType: "URL" | "UPLOAD";
  sourceUrl?: string;
  dataUrl?: string;
}): Promise<{
  processingStatus?: string;
  normalizedAssetUrl?: string;
  contentHash?: string;
  failureReason?: string;
}> {
  const base = getMlBaseUrl();
  const res = await fetchWithRetry(
    `${base}/api/v1/references/ingest`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        ref_id: params.refId,
        source_type: params.sourceType,
        source_url: params.sourceUrl,
        data_url: params.dataUrl,
      }),
    },
    12000,
    1
  );
  if (!res.ok) {
    throw new Error(`ML ingest_reference failed (${res.status})`);
  }
  return (await res.json()) as {
    processingStatus?: string;
    normalizedAssetUrl?: string;
    contentHash?: string;
    failureReason?: string;
  };
}

function authHeaders(): Record<string, string> {
  const token = getMlToken();
  const clientId = getServiceClientId();
  const clientToken = getServiceClientToken();
  if (!token || !clientId || !clientToken) {
    throw new Error(
      "Missing required ML authentication env vars (VIDEO_INTELLIGENCE_API_TOKEN, STUDIO_CLIENT_ID, STUDIO_CLIENT_TOKEN)."
    );
  }
  return {
    "Content-Type": "application/json",
    "X-Intelligence-Token": token,
    "X-Client-Id": clientId,
    "X-Client-Token": clientToken,
  };
}

export async function checkIntelligenceHealth(): Promise<{
  reachable: boolean;
  activeModelVersion?: string;
  modelsLoaded?: boolean;
  hardware?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const res = await fetchWithRetry(
      `${getMlBaseUrl()}/api/v1/health`,
      { method: "GET", headers: authHeaders() },
      2500,
      0
    );
    if (!res.ok) {
      return { reachable: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      status?: string;
      active_model_version?: string;
      models_loaded?: boolean;
      hardware?: Record<string, unknown>;
    };
    return {
      reachable: data.status === "ok",
      activeModelVersion: data.active_model_version,
      modelsLoaded: Boolean(data.models_loaded),
      hardware: data.hardware,
    };
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : "Service unavailable",
    };
  }
}

export async function callAnalyzeScript(params: {
  requestId: string;
  projectId: string;
  title: string;
  content: string;
  durationSeconds?: number;
  visualStyle?: string;
  voiceStyle?: string;
  hasReferenceImages?: boolean;
  jobId?: string;
  signal?: AbortSignal;
}): Promise<ScriptAnalysisResult> {
  const payload = {
    contract_version: "2.0",
    request_id: params.requestId,
    project_id: params.projectId,
    operation: "ANALYZE_SCRIPT",
    script: {
      title: params.title,
      content: params.content,
      duration_seconds: params.durationSeconds || 60,
      aspect_ratio: "9:16",
      language: "en",
    },
    preferences: {
      visual_style: params.visualStyle || "cinematic_explainer",
      voice_style: params.voiceStyle || "auto",
      music_style: "auto",
      visual_quality: "high",
      avoid_repetition: true,
      has_reference_images: Boolean(params.hasReferenceImages),
    },
    constraints: {
      max_scene_duration: 12,
      allow_stock_footage: true,
      allow_ai_images: true,
      allow_ai_video: true,
      require_fact_check: true,
    },
    execution: {
      mode: "plan_only",
      human_review: "uncertain_only",
    },
  };

  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/orchestrate/analyze-script`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload),
    },
    18000,
    1,
    params.jobId,
    params.signal
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`ML ANALYZE_SCRIPT HTTP ${res.status}: ${txt.slice(0, 140)}`);
  }

  const raw = (await res.json()) as ScriptAnalysisResult;
  if (!raw?.result || !Array.isArray(raw.result.scenes) || raw.result.scenes.length === 0) {
    throw new Error("ML service returned empty scene analysis.");
  }

  // Strictly validate operations against allowed enum (never execute arbitrary instructions)
  raw.result.scenes = raw.result.scenes.map((sc) => ({
    ...sc,
    op: sanitizeOp(sc.op),
    recommended_operation: sanitizeOp(sc.recommended_operation),
    alternatives: Array.isArray(sc.alternatives) ? sc.alternatives.map((a) => sanitizeOp(a)) : [],
  }));

  return raw;
}

export async function callEvaluateSceneAsset(params: {
  requestId: string;
  projectId: string;
  sceneId: string;
  narration: string;
  visualIntent: string;
  assetId: string;
  assetType: "image" | "video" | "canvas";
  storageUri: string;
  imageBase64?: string;
  referenceImageUri?: string;
  description: string;
  durationSeconds: number;
  width?: number;
  height?: number;
  motionPreset?: string;
  motionIntensity?: number;
  onScreenText?: string;
  wordTimings?: Array<{ word: string; startSec: number; endSec: number; isEmphasis?: boolean }>;
  requiredSubjects?: string[];
  requiredActions?: string[];
  containsFactualClaim?: boolean;
  previousScene?: Record<string, unknown>;
  subAssets?: Array<{
    sub_index: number;
    keywords: string;
    storage_uri?: string;
    image_base64?: string;
  }>;
  attemptNumber?: number;
  maxAttempts?: number;
  jobId?: string;
  signal?: AbortSignal;
}): Promise<EvaluateAssetResponse> {
  const payload = {
    contract_version: "2.0",
    request_id: params.requestId,
    operation: "EVALUATE_SCENE",
    project_id: params.projectId,
    scene_id: params.sceneId,
    script_context: {
      narration: params.narration,
      visual_intent: params.visualIntent,
    },
    generated_asset: {
      asset_id: params.assetId,
      asset_type: params.assetType,
      storage_uri: params.storageUri,
      image_base64: params.imageBase64,
      reference_image_uri: params.referenceImageUri,
      description: params.description,
      duration_seconds: params.durationSeconds,
      width: params.width || 1080,
      height: params.height || 1920,
      motion_preset: params.motionPreset || "ken_burns_zoom",
      motion_intensity: params.motionIntensity || 1.0,
      on_screen_text: params.onScreenText || "",
      word_timings: params.wordTimings || [],
      sub_assets: params.subAssets || [],
    },
    expected: {
      required_subjects: params.requiredSubjects || [],
      required_actions: params.requiredActions || [],
      must_not_have: ["watermark", "unrelated_objects", "random_text"],
      contains_factual_claim: Boolean(params.containsFactualClaim),
      previous_scene: params.previousScene || null,
    },
    attempt_number: params.attemptNumber || 1,
    max_attempts: params.maxAttempts || 3,
  };

  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/orchestrate/evaluate-scene`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload),
    },
    8000,
    1,
    params.jobId,
    params.signal
  );

  if (!res.ok) {
    throw new Error(`ML EVALUATE_SCENE HTTP ${res.status}`);
  }
  const parsed = (await res.json()) as EvaluateAssetResponse;
  parsed.decision.op = sanitizeOp(parsed.decision?.op, "HUMAN_REVIEW");
  return parsed;
}

export async function submitVdpdHumanFeedback(params: {
  topic: string;
  topicSlug?: string;
  scriptSentence: string;
  sceneRole?: string;
  emotion?: string;
  visualCandidates: Array<Record<string, unknown>>;
  selectedCandidate: string;
  rejectedCandidates?: string[];
  rejectionReasons?: string[];
  preferenceReason?: string;
  replacementPrompt?: string;
  visualStylePreference?: string;
  approvedFinalScene?: boolean;
  regenerationRequired?: boolean;
}): Promise<Record<string, unknown>> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/feedback`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        topic: params.topic,
        topic_slug: params.topicSlug || "",
        script_sentence: params.scriptSentence,
        scene_role: params.sceneRole || "build",
        emotion: params.emotion || "curiosity",
        visual_candidates: params.visualCandidates,
        selected_candidate: params.selectedCandidate,
        rejected_candidates: params.rejectedCandidates || [],
        rejection_reasons: params.rejectionReasons || [],
        preference_reason: params.preferenceReason || "",
        replacement_prompt: params.replacementPrompt,
        visual_style_preference: params.visualStylePreference,
        approved_final_scene: params.approvedFinalScene ?? true,
        regeneration_required: params.regenerationRequired ?? false,
      }),
    },
    5000,
    1
  );
  if (!res.ok) {
    throw new Error(`ML feedback HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function resolveReferenceDataUrlForMl(
  referenceImages: ReferenceImage[],
  refId?: string | null
): Promise<string | undefined> {
  if (!refId) return undefined;
  const found = referenceImages.find((r) => r.id === refId);
  return found?.normalizedAssetUrl || found?.dataUrl;
}

export interface MlCandidateInput {
  candidate_id: string;
  description: string;
  visual_type?: string;
  width?: number;
  height?: number;
  image_base64?: string;
  source_name?: string;
}

export interface MlRankCandidatesResponse {
  selected_candidate: string | null;
  rejected_candidates?: string[];
  ranked?: Array<{
    candidate_id: string;
    final_rank_score: number;
    hard_pass: boolean;
    decision?: string;
    reason?: string;
  }>;
  ranked_candidates?: Array<{
    candidate_id: string;
    visual_type?: string;
    description?: string;
    preference_score: number;
    confidence?: number;
    passed_hard_gates: boolean;
    perception_dimensions?: Record<string, number>;
    quality_gates?: {
      passed_all_hard_gates: boolean;
      hard_failures?: Array<{ code?: string; message?: string; severity?: string }>;
      soft_warnings?: Array<{ code?: string; message?: string; severity?: string }>;
    };
  }>;
  confidence?: number;
  requires_human_review?: boolean;
  explanation?: string;
  model_version?: string;
}

export async function callRankVisualCandidates(params: {
  narration: string;
  sceneRole?: string;
  emotion?: string;
  mustHave?: string[];
  mustNotHave?: string[];
  containsFactualClaim?: boolean;
  candidates: MlCandidateInput[];
}): Promise<MlRankCandidatesResponse> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/rank-candidates`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        narration: params.narration,
        scene_role: params.sceneRole || "build",
        emotion: params.emotion || "curiosity",
        must_have: params.mustHave || [],
        must_not_have: params.mustNotHave || ["watermark", "unrelated_objects", "logo"],
        contains_factual_claim: Boolean(params.containsFactualClaim),
        candidates: params.candidates,
      }),
    },
    12000,
    1
  );
  if (!res.ok) {
    throw new Error(`ML rank-candidates HTTP ${res.status}`);
  }
  return (await res.json()) as MlRankCandidatesResponse;
}

export async function callEnrichAndTrainMl(params?: {
  geminiTopicsCount?: number;
  runTrain?: boolean;
}): Promise<Record<string, unknown>> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/train/enrich-gemini`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        topics_count: params?.geminiTopicsCount ?? 4,
        run_train: params?.runTrain ?? true,
      }),
    },
    60000,
    0
  );
  if (!res.ok) {
    throw new Error(`ML enrich-gemini HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function callRecordRetention(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/retention`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload),
    },
    4500,
    0
  );
  if (!res.ok) {
    throw new Error(`ML retention HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function callRenderMp4(project: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/render-mp4`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ project }),
    },
    120000,
    0
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`ML render-mp4 HTTP ${res.status}: ${txt.slice(0, 140)}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function callMatchReferencesToScenes(params: {
  scriptText?: string;
  references: ReferenceImage[];
  scenes?: Array<{ scene_id: string; scene_index: number; narration: string; visual_intent?: string }>;
}): Promise<{
  references: Array<{
    id: string;
    name: string;
    role: string;
    best_scene_index: number;
    best_score: number;
    recommended_blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette";
    matched_scene_indices: number[];
    model_used?: string;
    reason: string;
  }>;
  scene_assignments: Record<
    string,
    {
      ref_id: string;
      score: number;
      name: string;
      role: string;
      blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette";
    }
  >;
}> {
  const res = await fetchWithRetry(
    `${getMlBaseUrl()}/api/v1/orchestrate/match-references`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        script_text: params.scriptText || "",
        references: params.references.map((r) => ({
          id: r.id,
          name: r.name,
          role: r.role,
          image_base64: r.dataUrl,
        })),
        scenes: params.scenes,
      }),
    },
    15000,
    0
  );
  if (!res.ok) {
    throw new Error(`ML match-references HTTP ${res.status}`);
  }
  return (await res.json()) as {
    references: Array<{
      id: string;
      name: string;
      role: string;
      best_scene_index: number;
      best_score: number;
      recommended_blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette";
      matched_scene_indices: number[];
      model_used?: string;
      reason: string;
    }>;
    scene_assignments: Record<
      string,
      {
        ref_id: string;
        score: number;
        name: string;
        role: string;
        blend_mode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette";
      }
    >;
  };
}
