import type {
  AssetEvaluationDecision,
  AssetRecord,
  ExecutionLogEntry,
  SceneOperationDecision,
} from "@/types/intelligence";

export type VideoArchetype =
  | "hook_story"
  | "fast_listicle"
  | "visual_explainer"
  | "product_showcase"
  | "myth_buster"
  | "cinematic_quote";

export type PlatformTarget = "instagram_reels" | "youtube_shorts" | "tiktok";

export type AnimationPreset =
  | "whip_zoom_punch"
  | "ken_burns_zoom"
  | "parallax_pan_left"
  | "parallax_pan_right"
  | "floating_3d_tilt"
  | "glitch_pulse"
  | "cinematic_push";

export type TransitionType = "whip_cut" | "flash_fade" | "zoom_through" | "slide_up" | "hard_cut";

export type CaptionStyle = "hormozi_pop" | "neon_cyber" | "minimal_editorial" | "bold_highlighter";

export type SfxCue = "whoosh" | "pop" | "bass_drop" | "sparkle" | "riser" | "none";

export type VoiceMood = "energetic" | "storyteller" | "authoritative" | "warm" | "dramatic";

export const EXPLAINER_MOTIFS = [
  "whatsapp_stuck",
  "upi_qr_fail",
  "maps_delivery_offline",
  "food_delivery_offline",
  "phone_no_internet",
  "stock_bank_freeze",
  "supply_chain_shipping",
  "hospital_ecg_radio",
  "earth_satellite_network",
  "city_offline_adapt",
  "laptop_offline_files",
  "morning_biohack",
  "eye_optical_illusion",
  "ai_neural_tech",
  "kinetic_explainer_stage",
] as const;

export type ExplainerMotif = (typeof EXPLAINER_MOTIFS)[number];

export type ReferenceProcessingStatus =
  | "PENDING"
  | "FETCHING"
  | "PROCESSING"
  | "NORMALIZING"
  | "READY"
  | "APPROVED"
  | "NOT_READABLE"
  | "REJECTED"
  | "FAILED"
  | "MANUAL_REVIEW"
  | "USED"
  | "IGNORED";

export interface ReferenceMapping {
  sceneIds: string[];
  startTimeSec?: number;
  endTimeSec?: number;
  mode: "SCENE" | "TIMESTAMP" | "BOTH" | "AUTO";
}

export interface ReferenceImage {
  id: string;
  name: string;
  dataUrl: string;
  mimeType: string;
  role: "subject" | "style" | "product" | "background";
  caption?: string;
  matchedSceneIndices?: number[];
  matchScore?: number;
  matchReason?: string;
  sourceType?: "URL" | "UPLOAD";
  sourceUrl?: string;
  originalFileName?: string;
  originalAssetUrl?: string;
  normalizedAssetUrl?: string;
  normalizationMethod?: string;
  contentHash?: string;
  mapping?: ReferenceMapping;
  processingStatus?: ReferenceProcessingStatus;
  failureReason?: string;
  originalDimensions?: { width: number; height: number };
  normalizedDimensions?: { width: number; height: number };
  validationResult?: {
    accessible: boolean;
    validFormat: boolean;
    validDimensions: boolean;
    normalized: boolean;
    relevant: boolean;
    evaluationApproved: boolean;
  };
  finalSceneIds?: string[];
  actualAnimationUsed?: string;
}

export type VisualRankingStatus = "ml_approved" | "deterministic_fallback" | "not_evaluated" | "rejected" | "failed";

export type VisualStrategy =
  | "stock_photo"
  | "stock_video"
  | "generated_image"
  | "generated_video"
  | "motion_graphic"
  | "infographic"
  | "diagram"
  | "ui_demo"
  | "kinetic_typography"
  | "canvas_animation";

export interface VisualCandidate {
  id: string;
  url: string;
  provider: string;
  keywords?: string;
  sourcePage?: string;
  attribution?: string;
  license?: string;
  width?: number;
  height?: number;
  aspectRatio?: number;
  semanticScore?: number;
  compositionScore?: number;
  aestheticScore?: number;
  continuityScore?: number;
  hardPass?: boolean;
  rankingStatus: VisualRankingStatus;
  selectionReason?: string;
  rejectionReasons?: string[];
  rights?: AssetRightsRecord;
}

export interface AudioTimelineItem {
  id: string;
  type: "voice" | "music" | "sfx" | "ambience";
  startTime: number;
  duration: number;
  source: string;
  volume: number;
  muted: boolean;
  fadeIn?: number;
  fadeOut?: number;
  sceneId?: string;
}

export interface VoiceDirection {
  mood: "curious" | "suspenseful" | "excited" | "calm" | "serious";
  energy: number;
  pace: number;
  emphasis: string[];
  pauseBeforeMs: number;
  pauseAfterMs: number;
  deliveryNote: string;
}

export interface WordTiming {
  word: string;
  startSec: number;
  endSec: number;
  isEmphasis?: boolean;
}

export interface VideoScene {
  id: string;
  index: number;
  beatType: "hook" | "build" | "reveal" | "proof" | "cta";
  durationSec: number;
  startSec: number;
  endSec: number;
  voiceoverText: string;
  emphasisWords: string[];
  headlineText: string;
  subLabel?: string;
  calloutTag?: string;
  hideOverlays?: boolean;
  endScreenText?: string;
  animationNotes?: string[];
  visualPrompt: string;
  searchKeywords?: string;
  subQueries?: string[];
  motif?: ExplainerMotif;
  preferCanvasDiagram?: boolean;
  referenceImageId?: string | null;
  referenceBlendMode?: "hero_cutout" | "full_scene" | "pip_card" | "style_palette";
  imageFitMode?: "cover" | "contain_ambient";
  generatedImageUrl?: string | null;
  originalGeneratedImageUrl?: string | null;
  visualStrategy?: VisualStrategy;
  visualRankingStatus?: VisualRankingStatus;
  visualCandidates?: VisualCandidate[];
  sceneImages?: Array<{
    url: string;
    keywords: string;
    source: string;
    motif?: ExplainerMotif;
    preferCanvasDiagram?: boolean;
    rankingStatus?: VisualRankingStatus;
    attribution?: { photographerName: string; photographerUrl: string; sourceName: string };
    rights?: AssetRightsRecord;
    mlFeedback?: {
      mlScore: number;
      hardPass: boolean;
      reason: string;
      rejectedCount: number;
    };
  }>;
  audioUrl?: string | null;
  audioDurationSec?: number;
  volume?: number;
  muted?: boolean;
  palette: [string, string, string];
  animation: AnimationPreset;
  motionIntensity: number; // 0.5 - 2.0
  transitionIn: TransitionType;
  sfx: SfxCue;
  particleOverlay: "none" | "sparks" | "film_grain" | "light_leak" | "grid_pulse";
  wordTimings: WordTiming[];
  voiceDirection?: VoiceDirection;
  semanticBeat?: {
    narrativePurpose: string;
    coreConcept: string;
    visualMetaphor: string;
    transitionIntent: string;
    estimatedSpeechSec: number;
    emotionalIntent?: string;
    informationDensity?: number;
  };
  alignmentMetadata?: {
    alignmentSource: "EDGE_TTS_VTT" | "MACOS_SAY_ESTIMATED" | "HEURISTIC";
    alignmentGranularity: "PHRASE" | "ESTIMATED";
    alignmentConfidence: number;
    fallbackUsed: boolean;
    cueCount: number;
    durationMatched: boolean;
  };
  // Optional Phase 2+ Intelligence Engine & Approval State Machine metadata
  mlDecision?: SceneOperationDecision;
  approvalStatus?:
    | "pending"
    | "evaluating"
    | "approved"
    | "awaiting_review"
    | "rejected"
    | "repairing"
    | "failed"
    | "regenerated";
  humanApprovedOverride?: {
    approvedBy: string;
    reason: string;
    timestamp: string;
    assetUrl?: string | null;
    assetHash?: string | null;
    assetId?: string | null;
    originalRankingStatus?: VisualRankingStatus;
  };
  visualEvaluationMeta?: {
    evaluatedAssetHash?: string | null;
    evaluatedAssetUrl?: string | null;
    evaluatorModel?: string;
    evaluatorVersion?: string;
    evaluatedAt?: string;
    dimensions?: {
      subjectMatch: boolean;
      actionMatch: boolean;
      visualQuality: boolean;
      composition: boolean;
      noTextArtifacts: boolean;
    };
  };
  lockedByUser?: boolean;
  assetRecord?: AssetRecord;
  evaluationResult?: AssetEvaluationDecision;
  regenerationCount?: number;
  repairHistory?: Array<{
    attempt: number;
    op: string;
    reason: string;
    instructions: string[];
    timestamp: string;
  }>;
  subBeatAssets?: Array<{
    subIndex: number;
    keywords: string;
    url: string;
    source: string;
    startSec?: number;
    endSec?: number;
    evaluated?: boolean;
    approved?: boolean;
    relevanceScore?: number;
    reason?: string;
  }>;
}

export interface AssetRightsRecord {
  provider: string;
  assetId: string;
  sourceUrl: string;
  creator: string;
  license: string;
  commercialAllowed: boolean;
  modificationAllowed: boolean;
  attributionRequired: boolean;
  attributionText: string;
  retrievedAt: string;
  provenance?: "CREATOR_OWNED" | "AI_GENERATED" | "LICENSED_STOCK" | "PUBLIC_DOMAIN" | "UNKNOWN_ORIGIN";
  licenseStatus?: "VERIFIED" | "UNVERIFIED" | "RESTRICTED" | "NOT_APPLICABLE";
  providerTermsVersion?: string;
  status: "VERIFIED_COMMERCIAL" | "UNKNOWN_LICENSE" | "NON_COMMERCIAL_RESTRICTED" | "FIRST_PARTY";
}

export interface EnvBrandingConfig {
  copyrightName: string;
  instagramHandle: string;
  forcedOutroEnabled: boolean;
  outroDurationSec: number;
}

export interface BrandProfile {
  accountName: string;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  preferredCaptionStyle: CaptionStyle;
  preferredVoiceMood: VoiceMood;
  preferredVoiceSpeed: number;
  musicEnabled: boolean;
  preferredMusicMood: "suspense_electronic" | "upbeat_drive" | "warm_ambient";
  transitionStyle: TransitionType;
  endingCtaStyle: "question" | "insight" | "follow_payoff";
  endingStrategy?: "direct_cta" | "narrative_payoff" | "branded_card";
  safeAreaTopPx: number;
  safeAreaBottomPx: number;
  updatedAt: string;
}

export interface CanonicalTimeline {
  version: "1.0";
  width: 1080;
  height: 1920;
  fps: 30;
  totalDurationSec: number;
  brandProfile: BrandProfile;
  audioTimeline?: AudioTimelineItem[];
  timingValidation?: {
    valid: boolean;
    requestedTargetSec?: number;
    totalSceneDurationSec: number;
    totalNarrationDurationSec: number;
    conflictMessage?: string;
  };
  events: Array<{
    sceneIndex: number;
    sceneId: string;
    startSec: number;
    endSec: number;
    beatType: VideoScene["beatType"];
    headlineText: string;
    voiceoverText: string;
    audioUrl?: string | null;
    volume?: number;
    muted?: boolean;
    sfx: SfxCue;
    transitionIn: TransitionType;
    subBeats: Array<{
      subIndex: number;
      startSec: number;
      endSec: number;
      imageUrl: string;
      keywords: string;
      source: string;
      motif?: ExplainerMotif;
      preferCanvasDiagram?: boolean;
      animation: AnimationPreset;
      motionIntensity: number;
    }>;
  }>;
}

export interface FinalQaReport {
  decision: "APPROVED" | "REPAIR_REQUIRED";
  passed: boolean;
  resolution: string;
  fps: number;
  durationSec: number;
  targetDurationSec?: number;
  hasAudio: boolean;
  checks: Record<string, "PASS" | "FAIL" | "WARN">;
  hardFailures: Array<{ code: string; timestampSec?: number; message: string }>;
  softWarnings: Array<{ code: string; timestampSec?: number; message: string }>;
  checkedAt: string;
}

export interface VoiceoverConfig {
  mood: VoiceMood;
  speed: number; // 0.85 - 1.35
  pitch: number; // 0.85 - 1.15
  voiceName: string;
  audioUrl?: string | null;
  provider: "edge_neural_tts" | "macos_neural" | "web_speech_synth" | "gemini_tts" | "hybrid";
}

export interface TokenMetrics {
  promptTokens: number;
  outputTokens: number;
  cachedTokensSaved: number;
  fullRegenBaselineTokens: number;
  savingsPercent: number;
  latencyMs: number;
  cacheHit: boolean;
  mode: "full_generate" | "surgical_patch" | "cache_hit";
}

export interface VideoProject {
  id: string;
  title: string;
  ideaOrScript: string;
  scriptMode?: "auto_expand" | "keep_exact_script";
  instructions: string;
  platform: PlatformTarget;
  archetype: VideoArchetype;
  targetAudience: string;
  captionStyle: CaptionStyle;
  captionPosition?: "lower_safe" | "center_punch";
  captionSize?: "medium" | "large";
  hookScore: number; // 1-100 predicted retention score
  targetDurationSec?: number; // e.g., 60 when script specifies "60 seconds" / "1 min"
  totalDurationSec: number;
  voiceover: VoiceoverConfig;
  musicMood?: "suspense_electronic" | "upbeat_drive" | "warm_ambient" | "none";
  editingRules?: string[];
  scenes: VideoScene[];
  referenceImages: ReferenceImage[];
  appliedRuleIds: string[];
  armId: string;
  tokenMetrics: TokenMetrics;
  rating?: number;
  exportedCount: number;
  ownerClientId?: string;
  brandProfile?: BrandProfile;
  envBranding?: EnvBrandingConfig;
  canonicalTimeline?: CanonicalTimeline;
  finalQaReport?: FinalQaReport;
  rightsOverrides?: Array<{
    assetId: string;
    approvedBy: string;
    reason: string;
    approvedAt: string;
  }>;
  overrideAuditLog?: Array<{
    scope: "scene_approval" | "rights" | "technical_qa";
    targetIds: string[];
    reason: string;
    approvedBy: string;
    approvedAt: string;
  }>;
  narrativeQa?: Record<string, unknown>;
  exportProfile?: "instagram_reels" | "youtube_shorts" | "tiktok";
  versionTag?: string;
  revision?: number;
  continuityProfile?: {
    characterIdentity: string;
    environment: string;
    lighting: string;
    colorPalette: string[];
    cameraProgression: string[];
    recurringObjects: string[];
  };
  createdAt: string;
  updatedAt: string;
  // Optional Phase 2 Orchestrator metadata (backward-compatible)
  intelligenceMeta?: {
    modelVersion: string;
    usedFallback: boolean;
    fallbackReason?: string;
    requestId: string;
    approvedForRender: boolean;
    jobId?: string;
    warnings?: string[];
    hookScoreDetails?: Record<string, number>;
  };
  executionHistory?: ExecutionLogEntry[];
}

export interface IdeaSuggestion {
  id: string;
  title: string;
  hookPreview: string;
  fullIdeaOrScript: string;
  archetype: VideoArchetype;
  whyItWorks: string;
  recommendedVoiceMood: VoiceMood;
}

export interface FramePin {
  id: string;
  number: number;
  sceneId: string;
  sceneIndex: number;
  timestampSec: number;
  x: number; // 0-100%
  y: number; // 0-100%
}

export interface FeedbackComment {
  id: string;
  projectId: string;
  sceneId: string;
  timestampSec: number;
  pinX?: number; // 0-100 percentage across frame
  pinY?: number; // 0-100 percentage down frame
  comment: string;
  severity: "minor" | "major" | "critical";
  status: "open" | "fixed";
  fixSummary?: string;
  extractedRuleId?: string;
  createdAt: string;
}

export interface LearnedRule {
  id: string;
  archetype: VideoArchetype | "global";
  category: "hook" | "animation" | "voiceover" | "captions" | "visuals" | "pacing";
  kind: "prefer" | "avoid_mistake";
  ruleText: string; // concise <= 18 words for token optimization
  weight: number; // 0.1 - 5.0
  hitCount: number;
  successRate: number;
  sourceComment?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BanditArm {
  id: string;
  archetype: VideoArchetype;
  name: string;
  pacingLabel: string;
  hookFormula: string;
  captionStyle: CaptionStyle;
  voiceMood: VoiceMood;
  pulls: number;
  totalReward: number;
  avgReward: number;
}

export interface MemoryState {
  rules: LearnedRule[];
  arms: BanditArm[];
  comments: FeedbackComment[];
  totalGenerations: number;
  totalFixesApplied: number;
  totalTokensSaved: number;
  qualityHistory: Array<{
    generation: number;
    score: number;
    archetype: VideoArchetype;
    timestamp: string;
  }>;
}
