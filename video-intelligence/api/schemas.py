"""Typed Pydantic v2 Request/Response Contracts (Phase 1 + Phase 2 Operation Contracts)."""

from __future__ import annotations

from enum import Enum
from typing import Any
from pydantic import BaseModel, Field

from datasets.schema import EmotionLabel, RejectionReason


class OperationType(str, Enum):
    ANALYZE_SCRIPT = "ANALYZE_SCRIPT"
    PLAN_SCENE = "PLAN_SCENE"
    SEARCH_ASSET = "SEARCH_ASSET"
    GENERATE_IMAGE = "GENERATE_IMAGE"
    GENERATE_VIDEO = "GENERATE_VIDEO"
    REUSE_REFERENCE = "REUSE_REFERENCE"
    REGENERATE = "REGENERATE"
    REPAIR_ASSET = "REPAIR_ASSET"
    EVALUATE_SCENE = "EVALUATE_SCENE"
    EVALUATE_VIDEO = "EVALUATE_VIDEO"
    HUMAN_REVIEW = "HUMAN_REVIEW"
    APPROVE_SCENE = "APPROVE_SCENE"
    RENDER_VIDEO = "RENDER_VIDEO"
    RETRY = "RETRY"
    SKIP = "SKIP"


class AnalyzeScriptRequest(BaseModel):
    script_text: str = Field(..., min_length=3)
    topic: str = ""
    duration_seconds: float = Field(default=60.0, ge=3.0, le=300.0)
    platform: str = "instagram_reels"
    audience: str = "general"
    style: str = "cinematic_explainer"


class AnalyzeImageRequest(BaseModel):
    image_path: str | None = None
    description: str = ""
    reference_narration: str = ""


class CandidateInput(BaseModel):
    candidate_id: str | None = None
    visual_type: str = "photorealistic"
    description: str = ""
    prompt: str = ""
    image_path: str | None = None
    image_base64: str | None = None
    scientific_accuracy_flagged: bool = False


class RankCandidatesRequest(BaseModel):
    narration: str = Field(..., min_length=2)
    candidates: list[CandidateInput] = Field(..., min_length=1)
    scene_role: str = "build"
    emotion: str = "curiosity"
    must_have: list[str] = Field(default_factory=list)
    must_not_have: list[str] = Field(default_factory=lambda: ["watermark", "unrelated_objects", "random_text"])
    previous_scene: dict[str, Any] | None = None
    contains_factual_claim: bool = False


class EvaluateSceneRequest(BaseModel):
    scene_id: str = "scene_001"
    narration: str
    visual_type: str = "photorealistic"
    visual_description: str = ""
    image_path: str | None = None
    frame_paths: list[str] = Field(default_factory=list)
    duration_sec: float = 4.0
    motion_preset: str = "ken_burns_zoom"
    motion_intensity: float = 1.0
    on_screen_text: str = ""
    caption_contrast: float = 85.0
    audio_peak_db: float = -1.5
    word_timings: list[dict[str, Any]] = Field(default_factory=list)
    must_have: list[str] = Field(default_factory=list)
    previous_scene: dict[str, Any] | None = None
    contains_factual_claim: bool = False


class EvaluateVideoRequest(BaseModel):
    scenes: list[EvaluateSceneRequest] = Field(..., min_length=1)


class FeedbackSubmissionRequest(BaseModel):
    sample_id: str = ""
    topic: str
    topic_slug: str = ""
    script_sentence: str
    scene_role: str = "build"
    emotion: EmotionLabel = EmotionLabel.CURIOSITY
    visual_candidates: list[dict[str, Any]]
    selected_candidate: str
    rejected_candidates: list[str] = Field(default_factory=list)
    rejection_reasons: list[RejectionReason] = Field(default_factory=list)
    preference_reason: str = ""
    replacement_prompt: str | None = None
    visual_style_preference: str | None = None
    approved_final_scene: bool = True
    regeneration_required: bool = False
    reviewer_id: str = "creator"


class TrainRequest(BaseModel):
    version_tag: str | None = None
    commercial_only: bool = True
    promote_if_approved: bool = True
    run_async: bool = True


# ---------------- Phase 2 Versioned Orchestration Contracts ----------------

class ScriptInputPayload(BaseModel):
    title: str = ""
    content: str = Field(..., min_length=3)
    duration_seconds: float = Field(default=60.0, ge=3.0, le=300.0)
    aspect_ratio: str = "9:16"
    language: str = "en"


class ScriptPreferencesPayload(BaseModel):
    visual_style: str = "cinematic_explainer"
    voice_style: str = "auto"
    music_style: str = "auto"
    visual_quality: str = "high"
    avoid_repetition: bool = True
    has_reference_images: bool = False


class ScriptConstraintsPayload(BaseModel):
    max_scene_duration: float = 12.0
    allow_stock_footage: bool = True
    allow_ai_images: bool = True
    allow_ai_video: bool = True
    require_fact_check: bool = True


class ScriptExecutionPayload(BaseModel):
    mode: str = "plan_only"
    human_review: str = "uncertain_only"


class Phase2AnalyzeScriptRequest(BaseModel):
    contract_version: str = "2.0"
    request_id: str
    project_id: str
    operation: OperationType = OperationType.ANALYZE_SCRIPT
    script: ScriptInputPayload
    preferences: ScriptPreferencesPayload = Field(default_factory=ScriptPreferencesPayload)
    constraints: ScriptConstraintsPayload = Field(default_factory=ScriptConstraintsPayload)
    execution: ScriptExecutionPayload = Field(default_factory=ScriptExecutionPayload)


class PlanSceneRequest(BaseModel):
    contract_version: str = "2.0"
    request_id: str
    project_id: str
    scene_id: str
    operation: OperationType = OperationType.PLAN_SCENE
    narration: str = Field(..., min_length=2)
    topic: str = ""
    scene_index: int = 0
    total_scenes: int = 1
    duration_seconds: float = 4.0
    previous_visual_type: str | None = None
    has_reference_image: bool = False
    constraints: ScriptConstraintsPayload = Field(default_factory=ScriptConstraintsPayload)


class GeneratedAssetPayload(BaseModel):
    asset_id: str
    asset_type: str = "image"  # "image" | "video" | "canvas"
    storage_uri: str = ""
    image_base64: str | None = None
    reference_image_uri: str | None = None
    description: str = ""
    duration_seconds: float = 4.0
    width: int = 1080
    height: int = 1920
    motion_preset: str = "ken_burns_zoom"
    motion_intensity: float = 1.0
    on_screen_text: str = ""
    audio_peak_db: float = -1.5
    word_timings: list[dict[str, Any]] = Field(default_factory=list)
    sub_assets: list[dict[str, Any]] = Field(default_factory=list)


class ExpectedSceneOutcome(BaseModel):
    required_subjects: list[str] = Field(default_factory=list)
    required_actions: list[str] = Field(default_factory=list)
    must_not_have: list[str] = Field(default_factory=lambda: ["watermark", "unrelated_objects", "random_text"])
    contains_factual_claim: bool = False
    previous_scene: dict[str, Any] | None = None


class Phase2EvaluateAssetRequest(BaseModel):
    contract_version: str = "2.0"
    request_id: str
    operation: OperationType = OperationType.EVALUATE_SCENE
    project_id: str
    scene_id: str
    script_context: dict[str, Any]
    generated_asset: GeneratedAssetPayload
    expected: ExpectedSceneOutcome = Field(default_factory=ExpectedSceneOutcome)
    attempt_number: int = 1
    max_attempts: int = 3
