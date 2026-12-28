"""Canonical data contracts matching the AI Video Director Blueprint."""

from __future__ import annotations

from enum import Enum
from typing import Any, Literal
from pydantic import BaseModel, Field


class VisualCategory(str, Enum):
    PHOTOREALISTIC = "photorealistic"
    CINEMATIC_3D = "cinematic_3d"
    ANIMATION_2D = "2d_animation"
    SCIENTIFIC_VIS = "scientific_visualization"
    INFOGRAPHIC = "infographic"
    UI_DEMO = "ui_demonstration"
    OPTICAL_ILLUSION = "optical_illusion"
    DOCUMENTARY = "documentary"
    SPLIT_SCREEN = "split_screen"
    MACRO_PHOTO = "macro_photography"
    MOTION_TYPOGRAPHY = "motion_typography"
    METAPHORICAL_ANIMATION = "metaphorical_animation"
    HYBRID = "hybrid"


class EmotionLabel(str, Enum):
    CURIOSITY = "curiosity"
    SUSPENSE = "suspense"
    SURPRISE = "surprise"
    FEAR = "fear"
    EXCITEMENT = "excitement"
    CALM = "calm"
    SADNESS = "sadness"
    HUMOR = "humor"
    INSPIRATION = "inspiration"
    NEUTRAL = "neutral"


class RejectionReason(str, Enum):
    WRONG_SUBJECT = "wrong_subject"
    WRONG_ACTION = "wrong_action"
    DOES_NOT_MATCH_NARRATION = "does_not_match_narration"
    TOO_GENERIC = "too_generic"
    BORING_VISUAL = "boring_visual"
    TOO_REPETITIVE = "too_repetitive"
    TOO_CARTOONISH = "too_cartoonish"
    TOO_REALISTIC = "too_realistic"
    POOR_LIGHTING = "poor_lighting"
    POOR_COMPOSITION = "poor_composition"
    BAD_ANIMATION = "bad_animation"
    CAPTION_PROBLEM = "caption_problem"
    WEAK_HOOK = "weak_hook"
    WEAK_ENDING = "weak_ending"
    BAD_FACIAL_EXPRESSIONS = "bad_facial_expressions"
    DISTORTED_ANATOMY = "distorted_human_anatomy"
    UNWANTED_TEXT_OR_WATERMARK = "unwanted_text_or_watermark"
    WRONG_ASPECT_RATIO = "wrong_aspect_ratio"
    POOR_VISUAL_CLARITY = "poor_visual_clarity"
    REPETITIVE_SCENE = "repetitive_scene"
    CHARACTER_INCONSISTENCY = "character_inconsistency"
    SCIENTIFIC_INACCURACY = "scientific_inaccuracy"
    EMOTION_MISMATCH = "emotion_mismatch"
    EXCESSIVE_VISUAL_CLUTTER = "too_much_visual_clutter"


class PerceptionDimensions(BaseModel):
    """12-Dimensional Human Perception Evaluation Framework (0-100 each)."""
    attention: float = Field(ge=0, le=100)
    clarity: float = Field(ge=0, le=100)
    relevance: float = Field(ge=0, le=100)
    aesthetic_appeal: float = Field(ge=0, le=100)
    emotional_impact: float = Field(ge=0, le=100)
    visual_hierarchy: float = Field(ge=0, le=100)
    composition: float = Field(ge=0, le=100)
    contrast: float = Field(ge=0, le=100)
    depth: float = Field(ge=0, le=100)
    novelty: float = Field(ge=0, le=100)
    continuity: float = Field(ge=0, le=100)
    cognitive_load: float = Field(ge=0, le=100)


class SceneRepresentation(BaseModel):
    scene_id: str
    start_time: float = 0.0
    end_time: float = 4.0
    narration: str
    scene_role: Literal["hook", "setup", "scientific_explanation", "proof", "reveal", "twist", "cta", "build"]
    emotion: EmotionLabel = EmotionLabel.CURIOSITY
    visual_intent: str
    primary_subject: str
    secondary_subject: str | None = None
    action: str
    visual_type: VisualCategory
    candidate_visual_types: list[VisualCategory] = Field(default_factory=list)
    camera: str = "medium_shot"
    composition: str = "center_subject"
    motion: str = "smooth_push"
    transition_in: str = "whip_cut"
    transition_out: str = "hard_cut"
    on_screen_text: str = ""
    sound_effects: list[str] = Field(default_factory=list)
    must_have: list[str] = Field(default_factory=list)
    must_not_have: list[str] = Field(default_factory=lambda: ["watermark", "unrelated_objects", "random_text"])
    contains_factual_claim: bool = False
    contains_statistics: bool = False
    explains_mechanism: bool = False
    is_visual_experiment: bool = False
    contains_software_steps: bool = False
    claim_type: str = "narrative"  # "literal_scientific" | "statistical" | "metaphor" | "hypothetical" | "narrative"
    factual_claims: list[dict[str, Any]] = Field(default_factory=list)
    confidence: float = Field(default=0.8, ge=0.0, le=1.0)
    rationale: str = ""
    narrative_purpose: Literal[
        "hook",
        "context",
        "explanation",
        "example",
        "escalation",
        "reveal",
        "proof",
        "resolution",
        "cta",
        "build",
    ] = "build"
    core_concept: str = ""
    visual_metaphor: str = ""
    transition_intent: str = ""
    estimated_speech_sec: float = 4.0
    emotional_intent: str = "curiosity"
    information_density: float = Field(default=0.5, ge=0.0, le=1.0)
    visual_intent_detail: dict[str, Any] = Field(default_factory=dict)
    voice_direction: dict[str, Any] = Field(default_factory=dict)


class StandardScriptRepresentation(BaseModel):
    video_id: str
    topic: str
    topic_slug: str
    aspect_ratio: str = "9:16"
    duration_seconds: float = 60.0
    platform: str = "instagram_reels"
    audience: str = "general"
    character_profile: dict[str, Any] = Field(default_factory=dict)
    continuity_profile: dict[str, Any] = Field(default_factory=dict)
    global_style: dict[str, Any] = Field(default_factory=dict)
    scenes: list[SceneRepresentation] = Field(default_factory=list)


AnnotationSource = Literal[
    "human_verified",
    "public_dataset",
    "curated_seed",
    "gemini_synthetic",
    "pseudo_label",
    "model_prediction",
]


class AnnotationRecord(BaseModel):
    """Standardized JSONL Training Annotation Schema (Section 8)."""
    sample_id: str
    video_id: str
    scene_id: str
    topic_slug: str = "general"
    source_asset_hash: str = ""
    script_sentence: str
    surrounding_context: str = ""
    scene_role: str = "build"
    emotion: EmotionLabel = EmotionLabel.CURIOSITY
    visual_type: VisualCategory = VisualCategory.PHOTOREALISTIC
    image_path: str | None = None
    video_path: str | None = None
    text_embedding_reference: str | None = None
    image_embedding_reference: str | None = None
    relevance_score: float | None = Field(default=None, ge=0, le=100)
    aesthetic_score: float | None = Field(default=None, ge=0, le=100)
    clarity_score: float | None = Field(default=None, ge=0, le=100)
    composition_score: float | None = Field(default=None, ge=0, le=100)
    attention_score: float | None = Field(default=None, ge=0, le=100)
    emotional_alignment_score: float | None = Field(default=None, ge=0, le=100)
    continuity_score: float | None = Field(default=None, ge=0, le=100)
    human_preference: float | None = None
    selected_candidate: str | None = None
    rejection_reason: RejectionReason | None = None
    reviewer_id: str | None = None
    annotation_source: AnnotationSource = "public_dataset"
    licence_reference: str = "verified-internal"
    verified_label: bool = False
    dataset_version: str = "1.0.0"


class VDPDRecord(BaseModel):
    """VideoDirector-Preference Dataset (VDPD) Pairwise & Multi-Rating Human Feedback Record."""
    sample_id: str
    topic: str
    topic_slug: str
    script_sentence: str
    scene_role: str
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
    reviewer_id: str = "default_creator"
    verified_label: bool = True
    annotation_source: AnnotationSource = "human_verified"
    created_at: str = ""
