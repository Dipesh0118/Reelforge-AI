export const OPERATION_TYPES = [
  "ANALYZE_SCRIPT",
  "PLAN_SCENE",
  "SEARCH_ASSET",
  "GENERATE_IMAGE",
  "GENERATE_VIDEO",
  "REUSE_REFERENCE",
  "REGENERATE",
  "REPAIR_ASSET",
  "EVALUATE_SCENE",
  "EVALUATE_VIDEO",
  "HUMAN_REVIEW",
  "APPROVE_SCENE",
  "RENDER_VIDEO",
  "RETRY",
  "SKIP",
] as const;

export type OperationType = (typeof OPERATION_TYPES)[number];

export type JobStatus =
  | "PENDING"
  | "ANALYZING"
  | "PLANNING"
  | "GENERATING"
  | "EVALUATING"
  | "REGENERATING"
  | "AWAITING_REVIEW"
  | "APPROVED"
  | "RENDERING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "INTERRUPTED";

export interface SceneVisualPlan {
  visual_type: string;
  candidate_visual_types?: string[];
  subject: string;
  secondary_subject?: string | null;
  action: string;
  environment?: string;
  visual_strategy?: string;
  literal_visual?: string;
  metaphorical_visual?: string;
  continuity_requirements?: string[];
  camera: string;
  camera_motion: string;
  composition: string;
  lighting: string;
  color_palette: [string, string, string] | string[];
  duration_seconds: number;
  aspect_ratio: string;
  transition_in: string;
  transition_out: string;
  on_screen_text: string;
  sound_effects: string[];
}

export interface ClaimVerificationEvidence {
  source_title: string;
  url: string;
  publisher: string;
  source_quality_tier: string;
  publication_date?: string;
  retrieved_at?: string;
  supporting_passage?: string;
  matched_passage?: string;
  evidence_relationship?: "supporting" | "background" | "contradicting" | "unrelated" | string;
  relevance_score?: number;
  matched_queries?: string[];
  supports_claim?: boolean;
  source_role?: string;
}

export interface ClaimVerificationResult {
  scene_id: string;
  claim_type: string;
  status: "SUPPORTED" | "PARTIALLY_SUPPORTED" | "CONTRADICTED" | "INSUFFICIENT_EVIDENCE" | "HYPOTHETICAL" | "METAPHOR" | "OPINION" | "UNVERIFIED" | string;
  confidence: number;
  original_narration?: string;
  normalized_claim?: string;
  search_queries_used?: string[];
  relevant_articles_count?: number;
  evidence: ClaimVerificationEvidence[];
  reasoning?: string;
  qualified_rewrite?: string | null;
  requires_human_review: boolean;
  auto_approvable?: boolean;
}

export interface SceneOperationDecision {
  op: OperationType;
  scene_id: string;
  narration: string;
  start_time: number;
  end_time: number;
  scene_role: string;
  emotion: string;
  recommended_operation: OperationType;
  alternatives: OperationType[];
  ranked_operations?: Array<{ op: OperationType; score: number; reason: string }>;
  reason: string;
  semantic_beat?: {
    narrative_purpose: string;
    core_concept: string;
    visual_metaphor: string;
    transition_intent: string;
    estimated_speech_sec: number;
    emotional_intent?: string;
    information_density?: number;
  };
  voice_direction?: {
    mood: "curious" | "suspenseful" | "excited" | "calm" | "serious";
    energy: number;
    pace: number;
    emphasis: string[];
    pauseBeforeMs: number;
    pauseAfterMs: number;
    deliveryNote: string;
  };
  visual_plan: SceneVisualPlan;
  generation: {
    prompt: string;
    negative_prompt: string;
    search_keywords?: string;
    sub_queries?: string[];
    reference_assets: string[];
  };
  validation: {
    required: boolean;
    criteria: string[];
    contains_factual_claim?: boolean;
    claim_type?: string;
    claim_verification?: ClaimVerificationResult;
    factual_claims?: Array<{
      claim: string;
      claim_type: string;
      evidence_required: boolean;
      verification_status: string;
    }>;
  };
  confidence: number;
  requires_human_review: boolean;
  model_version?: string;
}

export interface ScriptAnalysisResult {
  request_id: string;
  status: string;
  model_version: string;
  operation: OperationType;
  result: {
    topic: string;
    topic_slug: string;
    archetype?: string;
    claim_verifications?: ClaimVerificationResult[];
    preset_suggestion?: string;
    archetype_confidence?: number;
    narrative_structure: string;
    estimated_duration: number;
    global_style: {
      visual_style: string;
      lighting: string;
      color_palette: string[];
    };
    scenes: SceneOperationDecision[];
  };
  errors: string[];
  warnings: string[];
  usedFallback?: boolean;
  fallbackReason?: string;
}

export interface AssetEvaluationDecision {
  op: OperationType;
  approved: boolean;
  reason: string;
  failed_checks: Array<{
    gate: string;
    severity: string;
    code: string;
    message: string;
    recommended_action: string;
  }>;
  soft_warnings?: Array<{
    gate: string;
    severity: string;
    code: string;
    message: string;
    recommended_action: string;
  }>;
  repair_instructions: string[];
  perception_dimensions?: Record<string, number>;
  motion_quality?: Record<string, unknown>;
  caption_audio_sync?: Record<string, unknown>;
  confidence: number;
  requires_human_review: boolean;
}

export interface EvaluateAssetResponse {
  request_id: string;
  status: string;
  model_version: string;
  scene_id: string;
  decision: AssetEvaluationDecision;
  usedFallback?: boolean;
}

export interface AssetRecord {
  assetId: string;
  projectId: string;
  sceneId: string;
  assetType: "image" | "video" | "canvas";
  provider: string;
  storageUri: string;
  generationPrompt: string;
  modelVersion: string;
  evaluation?: AssetEvaluationDecision;
  approvalStatus:
    | "pending"
    | "evaluating"
    | "approved"
    | "awaiting_review"
    | "rejected"
    | "repairing"
    | "failed"
    | "regenerated";
  attemptNumber: number;
  createdAt: string;
}

export interface ExecutionLogEntry {
  timestamp: string;
  stage: string;
  sceneId?: string;
  operation?: OperationType | string;
  provider?: string;
  modelVersion?: string;
  durationMs?: number;
  regenerationCount?: number;
  failedChecks?: string[];
  message: string;
}

export interface GenerationJobRecord {
  jobId: string;
  idempotencyKey: string;
  ownerClientId?: string;
  status: JobStatus;
  progressPercent: number;
  currentStep: string;
  projectId?: string;
  requestPayload: Record<string, unknown>;
  modelVersion?: string;
  usedFallback: boolean;
  fallbackReason?: string;
  warnings: string[];
  executionLogs: ExecutionLogEntry[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}
