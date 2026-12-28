"""Central AI Video Director Orchestrator (Modules 1-4 + M1-M9 + Explainability)."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

import numpy as np

from datasets.schema import PerceptionDimensions, SceneRepresentation, StandardScriptRepresentation, VisualCategory
from decision_engine.asset_inspector import (
    compute_reference_color_similarity,
    extract_video_keyframe_stats,
    resolve_asset_to_local_temp,
)
from decision_engine.claim_verifier import verify_scene_claims
from decision_engine.narrative_director import evaluate_narrative_and_pacing
from decision_engine.quality_gates import evaluate_five_quality_gates
from decision_engine.visual_verifier import verify_visual_action_with_vlm
from feature_extraction.hardware import HardwareProfile, detect_hardware
from feature_extraction.image_features import ImageFeatureVector, extract_image_features
from feedback.vdpd_store import VDPDStore
from inference.script_analyzer import ScriptIntelligenceAnalyzer
from models.registry import ModelRegistry
from models.specialists import (
    CaptionAudioSyncEvaluator,
    CompositionSaliencyRanker,
    EmotionClassifier,
    ImageAestheticRanker,
    MotionQualityEvaluator,
    PreferenceRankerMLP,
    ReferenceSceneMatcherModel,
    SceneContinuityRanker,
    SceneTypeClassifier,
    ScriptArchetypeClassifier,
    ScriptVisualRelevanceModel,
)
from pretrained.adapters import (
    AestheticPredictorAdapter,
    CLIPAdapter,
    GroundingDINOAdapter,
    QwenVLAdapter,
    SAM2Adapter,
    SaliencyAdapter,
    VBenchAdapter,
    WhisperXAdapter,
)


def build_m1_features(clip_sim: float, qwen_est: float, subject_present: bool, mechanism_match: bool, img_feat: ImageFeatureVector) -> np.ndarray:
    return np.array(
        [
            clip_sim / 100.0,
            qwen_est / 100.0,
            1.0 if subject_present else 0.0,
            1.0 if mechanism_match else 0.0,
            img_feat.sharpness_laplacian / 100.0,
            img_feat.focal_safe_area_ratio,
            img_feat.portrait_fit_score / 100.0,
        ],
        dtype=np.float32,
    )


def build_m2_features(laion_100: float, img_feat: ImageFeatureVector) -> np.ndarray:
    return np.array(
        [
            laion_100 / 100.0,
            img_feat.sharpness_laplacian / 100.0,
            img_feat.brightness_mean / 100.0,
            img_feat.contrast_std / 100.0,
            img_feat.colorfulness / 100.0,
            img_feat.edge_clutter_score / 100.0,
            math.log1p(img_feat.width * img_feat.height) / 16.0,
            img_feat.portrait_fit_score / 100.0,
        ],
        dtype=np.float32,
    )


def build_m3_features(img_feat: ImageFeatureVector, mask_ratio: float) -> np.ndarray:
    center_offset = abs(img_feat.saliency_center_x - 0.5) + abs(img_feat.saliency_center_y - 0.45)
    return np.array(
        [
            img_feat.portrait_fit_score / 100.0,
            img_feat.focal_safe_area_ratio,
            mask_ratio,
            img_feat.edge_clutter_score / 100.0,
            center_offset,
            img_feat.suspected_text_overlay_ratio,
        ],
        dtype=np.float32,
    )


def build_m6_features(prev_visual_type: str, cur_visual_type: str, prev_rgb: list[int], cur_rgb: list[int], same_char: bool = True) -> np.ndarray:
    same_type = 1.0 if prev_visual_type == cur_visual_type else 0.0
    rgb_dist = math.sqrt(sum((a - b) ** 2 for a, b in zip(prev_rgb, cur_rgb))) / 442.0
    return np.array([same_type, rgb_dist, 1.0 if same_char else 0.0, 1.0 - rgb_dist], dtype=np.float32)


def build_m10_features(
    clip_sim: float,
    token_overlap: float,
    ref_role: str,
    scene_role: str,
    visual_type: str,
    img_feat: ImageFeatureVector,
) -> np.ndarray:
    """Canonical feature builder for M10 (ReferenceSceneMatcherModel) shared across training and inference."""
    is_hook_cta = 1.0 if scene_role in ("hook", "cta") else 0.0
    is_photoreal_or_3d = 1.0 if visual_type in ("photorealistic", "cinematic_3d", "hybrid", "ui_demonstration") else 0.0
    return np.array(
        [
            clip_sim / 100.0,
            min(1.0, token_overlap),
            1.0 if ref_role == "subject" else 0.0,
            1.0 if ref_role == "product" else 0.0,
            1.0 if ref_role == "style" else 0.0,
            1.0 if ref_role == "background" else 0.0,
            is_hook_cta,
            is_photoreal_or_3d,
            img_feat.sharpness_laplacian / 100.0,
            img_feat.focal_safe_area_ratio,
            img_feat.portrait_fit_score / 100.0,
            img_feat.colorfulness / 100.0,
        ],
        dtype=np.float32,
    )


class VideoIntelligenceEngine:
    """Coordinated specialist models + pretrained adapters + quality controller."""

    def __init__(self, base_dir: Path) -> None:
        self.base_dir = base_dir
        self.hardware: HardwareProfile = detect_hardware()
        self.registry = ModelRegistry(base_dir)

        # Pretrained adapters
        self.clip = CLIPAdapter(self.hardware)
        self.qwen_vl = QwenVLAdapter(self.hardware)
        self.grounding_dino = GroundingDINOAdapter(self.hardware)
        self.sam2 = SAM2Adapter(self.hardware)
        self.laion_aes = AestheticPredictorAdapter(self.hardware)
        self.saliency = SaliencyAdapter(self.hardware)
        self.vbench = VBenchAdapter(self.hardware)
        self.whisperx = WhisperXAdapter(self.hardware)

        # Specialist supervised models (loaded from active production checkpoint if present)
        self.m1 = ScriptVisualRelevanceModel()
        self.m2 = ImageAestheticRanker()
        self.m3 = CompositionSaliencyRanker()
        self.m4 = SceneTypeClassifier()
        self.m5 = EmotionClassifier()
        self.m6 = SceneContinuityRanker()
        self.m7 = MotionQualityEvaluator()
        self.m8 = CaptionAudioSyncEvaluator()
        self.m9 = PreferenceRankerMLP()
        self.m10 = ReferenceSceneMatcherModel()
        self.m11 = ScriptArchetypeClassifier()

        self.reload_active_models()

    def reload_active_models(self) -> str | None:
        ckpt_dir = self.registry.get_active_checkpoint_dir()
        if ckpt_dir is not None:
            self.m1 = ScriptVisualRelevanceModel.load(ckpt_dir)
            self.m2 = ImageAestheticRanker.load(ckpt_dir)
            self.m3 = CompositionSaliencyRanker.load(ckpt_dir)
            self.m4 = SceneTypeClassifier.load(ckpt_dir)
            self.m5 = EmotionClassifier.load(ckpt_dir)
            self.m6 = SceneContinuityRanker.load(ckpt_dir)
            self.m9 = PreferenceRankerMLP.load(ckpt_dir)
            self.m10 = ReferenceSceneMatcherModel.load(ckpt_dir)
            self.m11 = ScriptArchetypeClassifier.load(ckpt_dir)
        self.script_analyzer = ScriptIntelligenceAnalyzer(self.m4, self.m5, base_dir=self.base_dir)
        return ckpt_dir.name if ckpt_dir else None

    def analyze_script(
        self,
        script_text: str,
        topic: str = "",
        duration_seconds: float = 60.0,
        platform: str = "instagram_reels",
        audience: str = "general",
        style: str = "cinematic_explainer",
    ) -> StandardScriptRepresentation:
        return self.script_analyzer.analyze(
            script_text=script_text,
            topic=topic,
            duration_seconds=duration_seconds,
            platform=platform,
            audience=audience,
            style=style,
        )

    def analyze_image(
        self,
        image_path: str | None = None,
        description: str = "",
        reference_narration: str = "",
    ) -> dict[str, Any]:
        img_feat = extract_image_features(image_path, description)
        aes_out = self.laion_aes.infer({"image_path": image_path, "image_description": description}, cache_hint=f"{image_path}:{description}")
        sal_out = self.saliency.infer({"image_path": image_path, "image_description": description}, cache_hint=f"{image_path}:{description}")
        sam_out = self.sam2.infer({"image_path": image_path, "image_description": description}, cache_hint=f"{image_path}:{description}")

        m2_res = self.m2.predict(build_m2_features(aes_out.payload["aesthetic_score_100"], img_feat))
        m3_res = self.m3.predict(build_m3_features(img_feat, sam_out.payload["primary_mask_area_ratio"]))

        rel_res = None
        if reference_narration:
            clip_out = self.clip.infer({"text": reference_narration, "image_path": image_path, "image_description": description})
            qwen_out = self.qwen_vl.infer({"narration": reference_narration, "image_description": description})
            x1 = build_m1_features(
                clip_out.payload["clip_similarity"],
                qwen_out.payload["semantic_match_estimate"],
                True,
                False,
                img_feat,
            )
            rel_res = self.m1.predict(x1)

        return {
            "image_features": img_feat.to_dict(),
            "adapters": {
                "aesthetic": aes_out.payload,
                "saliency": sal_out.payload,
                "sam2": sam_out.payload,
            },
            "predictions": {
                "aesthetic": m2_res,
                "composition": m3_res,
                "relevance": rel_res,
            },
        }

    def rank_candidates(
        self,
        narration: str,
        candidates: list[dict[str, Any]],
        scene_role: str = "build",
        emotion: str = "curiosity",
        must_have: list[str] | None = None,
        must_not_have: list[str] | None = None,
        previous_scene: dict[str, Any] | None = None,
        contains_factual_claim: bool = False,
    ) -> dict[str, Any]:
        must_have = must_have or []
        must_not_have = must_not_have or ["watermark", "unrelated_objects", "random_text"]
        evaluated: list[dict[str, Any]] = []

        for idx, cand in enumerate(candidates):
            cid = str(cand.get("candidate_id") or f"cand_{idx+1}")
            desc = str(cand.get("description") or cand.get("prompt") or "")
            img_path = cand.get("image_path")
            cand_b64 = cand.get("image_base64")
            temp_cand_path: Path | None = None
            is_temp_cand = False
            if not img_path and cand_b64:
                temp_cand_path, is_temp_cand = resolve_asset_to_local_temp(
                    "",
                    cand_b64,
                    allowed_roots=[self.base_dir, self.base_dir.parent / "public"],
                )
                if temp_cand_path:
                    img_path = str(temp_cand_path)
            vtype = str(cand.get("visual_type") or "photorealistic")

            try:
                img_feat = extract_image_features(img_path, desc)
                clip_out = self.clip.infer({"text": narration, "image_path": img_path, "image_description": desc})
                qwen_out = self.qwen_vl.infer(
                    {
                        "narration": narration,
                        "image_description": desc,
                        "must_have": must_have,
                        "must_not_have": must_not_have,
                    }
                )
                dino_out = self.grounding_dino.infer(
                    {"requested_subjects": must_have, "image_path": img_path, "image_description": desc}
                )
                aes_out = self.laion_aes.infer({"image_path": img_path, "image_description": desc})
                sal_out = self.saliency.infer({"image_path": img_path, "image_description": desc})
                sam_out = self.sam2.infer({"image_path": img_path, "image_description": desc})
            finally:
                if is_temp_cand and temp_cand_path and temp_cand_path.exists():
                    temp_cand_path.unlink(missing_ok=True)

            # Explicit hallucination/scientific error flag can be passed in dataset evaluation or from VLM
            missing_subjs = qwen_out.payload["missing_required_subjects"]
            if not dino_out.payload["all_required_present"]:
                for d in dino_out.payload["detections"]:
                    if not d["present"] and d["label"] not in missing_subjs:
                        missing_subjs.append(d["label"])

            x_m1 = build_m1_features(
                clip_out.payload["clip_similarity"],
                qwen_out.payload["semantic_match_estimate"],
                len(missing_subjs) == 0,
                vtype in ("scientific_visualization", "cinematic_3d", "optical_illusion"),
                img_feat,
            )
            m1_pred = self.m1.predict(x_m1)
            m2_pred = self.m2.predict(build_m2_features(aes_out.payload["aesthetic_score_100"], img_feat))
            m3_pred = self.m3.predict(build_m3_features(img_feat, sam_out.payload["primary_mask_area_ratio"]))

            continuity_score = 84.0
            if previous_scene:
                prev_type = str(previous_scene.get("visual_type") or vtype)
                prev_rgb = previous_scene.get("dominant_rgb") or img_feat.dominant_rgb
                m6_pred = self.m6.predict(build_m6_features(prev_type, vtype, prev_rgb, img_feat.dominant_rgb))
                continuity_score = m6_pred["continuity_score"]

            clarity_score = round(0.65 * img_feat.sharpness_laplacian + 0.35 * (100.0 - img_feat.edge_clutter_score), 2)
            emotional_alignment = round(min(98.0, 50.0 + m1_pred["relevance_score"] * 0.42), 2)
            novelty_score = round(max(30.0, 88.0 - (14.0 if previous_scene and previous_scene.get("visual_type") == vtype and idx > 0 else 0.0)), 2)

            dims = PerceptionDimensions(
                attention=round(sal_out.payload["attention_score"], 2),
                clarity=clarity_score,
                relevance=m1_pred["relevance_score"],
                aesthetic_appeal=m2_pred["aesthetic_score"],
                emotional_impact=emotional_alignment,
                visual_hierarchy=round(min(99.0, sal_out.payload["focal_safe_area_ratio"] * 100.0), 2),
                composition=m3_pred["composition_score"],
                contrast=img_feat.contrast_std,
                depth=round(min(98.0, 0.55 * img_feat.contrast_std + 0.45 * img_feat.colorfulness), 2),
                novelty=novelty_score,
                continuity=continuity_score,
                cognitive_load=round(min(95.0, 15.0 + img_feat.edge_clutter_score * 0.72), 2),
            )

            rank_score = self.m9.score_candidate(
                {
                    "relevance": dims.relevance,
                    "aesthetic": dims.aesthetic_appeal,
                    "clarity": dims.clarity,
                    "composition": dims.composition,
                    "attention": dims.attention,
                    "emotional_alignment": dims.emotional_impact,
                    "continuity": dims.continuity,
                    "novelty": dims.novelty,
                }
            )

            gates = evaluate_five_quality_gates(
                relevance_score=dims.relevance,
                aesthetic_score=dims.aesthetic_appeal,
                clarity_score=dims.clarity,
                composition_score=dims.composition,
                continuity_score=dims.continuity,
                width=img_feat.width,
                height=img_feat.height,
                suspected_text_overlay_ratio=img_feat.suspected_text_overlay_ratio,
                missing_required_subjects=missing_subjs,
                detected_violations=qwen_out.payload["detected_violations"],
                contains_factual_claim=contains_factual_claim,
                scientific_accuracy_flagged=bool(cand.get("scientific_accuracy_flagged", False)),
                novelty_score=dims.novelty,
            )

            evaluated.append(
                {
                    "candidate_id": cid,
                    "visual_type": vtype,
                    "description": desc,
                    "perception_dimensions": dims.model_dump(),
                    "preference_score": rank_score,
                    "confidence": m1_pred["semantic_confidence"],
                    "quality_gates": gates,
                    "passed_hard_gates": gates["passed_all_hard_gates"],
                }
            )

        # Gate-passing candidates strictly precede hard-failed candidates!
        evaluated.sort(
            key=lambda x: (1 if x["passed_hard_gates"] else 0, x["preference_score"]),
            reverse=True,
        )

        best = evaluated[0] if evaluated else None
        second_score = evaluated[1]["preference_score"] if len(evaluated) > 1 else 0.0
        margin = (best["preference_score"] - second_score) if best else 0.0
        overall_conf = round(
            min(0.97, max(0.25, (best["confidence"] if best else 0.3) * 0.7 + min(0.28, max(0.0, margin) / 35.0))),
            3,
        )
        requires_review = bool(
            not best
            or not best["passed_hard_gates"]
            or overall_conf < 0.68
            or best["perception_dimensions"]["relevance"] < 60.0
        )

        explanation = (
            f"Selected '{best['candidate_id']}' ({best['visual_type']}): "
            f"relevance={best['perception_dimensions']['relevance']}, "
            f"aesthetic={best['perception_dimensions']['aesthetic_appeal']}, "
            f"composition={best['perception_dimensions']['composition']}, "
            f"hard_gates={'PASS' if best['passed_hard_gates'] else 'FAIL'}."
            if best
            else "No candidates provided."
        )

        return {
            "selected_candidate": best["candidate_id"] if best else None,
            "selected_visual": best,
            "ranked_candidates": evaluated,
            "confidence": overall_conf,
            "requires_human_review": requires_review,
            "explanation": explanation,
            "fallback_prompt": f"Cinematic vertical 9:16 {best['visual_type'] if best else 'scene'} clearly depicting: {narration[:110]}",
        }

    def evaluate_scene(self, scene_payload: dict[str, Any]) -> dict[str, Any]:
        narration = str(scene_payload.get("narration", ""))
        cand = scene_payload.get("selected_candidate") or {
            "candidate_id": "current",
            "description": scene_payload.get("visual_description", narration),
            "image_path": scene_payload.get("image_path"),
            "visual_type": scene_payload.get("visual_type", "photorealistic"),
        }
        rank_res = self.rank_candidates(
            narration=narration,
            candidates=[cand],
            must_have=scene_payload.get("must_have") or [],
            previous_scene=scene_payload.get("previous_scene"),
            contains_factual_claim=bool(scene_payload.get("contains_factual_claim", False)),
        )
        vbench_out = self.vbench.infer(
            {
                "frame_paths": scene_payload.get("frame_paths") or [],
                "motion_preset": scene_payload.get("motion_preset", "ken_burns_zoom"),
            }
        )
        whisper_out = self.whisperx.infer(
            {
                "narration": narration,
                "duration_sec": scene_payload.get("duration_sec", 4.0),
                "word_timings": scene_payload.get("word_timings") or [],
            }
        )
        motion_eval = self.m7.evaluate(
            vbench_out.payload,
            motion_intensity=float(scene_payload.get("motion_intensity", 1.0)),
            duration_sec=float(scene_payload.get("duration_sec", 4.0)),
        )
        caption_eval = self.m8.evaluate(
            whisper_out.payload,
            on_screen_text=str(scene_payload.get("on_screen_text", "")),
            caption_contrast=float(scene_payload.get("caption_contrast", 85.0)),
            audio_peak_db=float(scene_payload.get("audio_peak_db", -1.5)),
        )
        dims = rank_res["selected_visual"]["perception_dimensions"]
        gates = evaluate_five_quality_gates(
            relevance_score=dims["relevance"],
            aesthetic_score=dims["aesthetic_appeal"],
            clarity_score=dims["clarity"],
            composition_score=dims["composition"],
            continuity_score=dims["continuity"],
            motion_quality_score=motion_eval["motion_quality_score"],
            caption_audio_score=caption_eval["caption_audio_score"],
            flicker_detected=motion_eval["flicker_detected"],
            audio_clipping=caption_eval["audio_clipping"],
            timing_drift_ms=caption_eval["max_timing_drift_ms"],
            speech_wpm=caption_eval["speech_wpm"],
            readability_score=caption_eval["readability_score"],
            contains_factual_claim=bool(scene_payload.get("contains_factual_claim", False)),
        )
        return {
            "scene_id": scene_payload.get("scene_id", "scene_001"),
            "perception_dimensions": dims,
            "motion_quality": motion_eval,
            "caption_audio_sync": caption_eval,
            "quality_gates": gates,
            "requires_human_review": not gates["passed_all_hard_gates"] or rank_res["requires_human_review"],
            "explanation": rank_res["explanation"],
        }

    def evaluate_video(self, scenes: list[dict[str, Any]]) -> dict[str, Any]:
        scene_reports: list[dict[str, Any]] = []
        prev_meta = None
        for sc in scenes:
            payload = dict(sc)
            if prev_meta:
                payload["previous_scene"] = prev_meta
            rep = self.evaluate_scene(payload)
            scene_reports.append(rep)
            prev_meta = {
                "visual_type": sc.get("visual_type", "photorealistic"),
            }

        hard_fails = sum(len(r["quality_gates"]["hard_failures"]) for r in scene_reports)
        avg_rel = round(float(np.mean([r["perception_dimensions"]["relevance"] for r in scene_reports])) if scene_reports else 0.0, 2)
        avg_cont = round(float(np.mean([r["perception_dimensions"]["continuity"] for r in scene_reports])) if scene_reports else 0.0, 2)
        avg_mot = round(float(np.mean([r["motion_quality"]["motion_quality_score"] for r in scene_reports])) if scene_reports else 0.0, 2)
        narrative_qa = evaluate_narrative_and_pacing(scenes)
        return {
            "total_scenes": len(scene_reports),
            "approved_for_export": hard_fails == 0,
            "total_hard_failures": hard_fails,
            "average_relevance": avg_rel,
            "average_continuity": avg_cont,
            "average_motion_quality": avg_mot,
            "narrative_qa": narrative_qa,
            "scene_reports": scene_reports,
        }

    # ---------------- Phase 2 Executable Decision Contracts ----------------

    def _recommend_scene_operation(
        self,
        sc: SceneRepresentation,
        *,
        scene_index: int,
        has_reference_image: bool,
        allow_stock_footage: bool,
        allow_ai_images: bool,
        allow_ai_video: bool,
        previous_op: str | None = None,
    ) -> tuple[str, list[dict[str, Any]], str]:
        """Cost-aware operation selector: uses static/stock + camera pan when sufficient,
        video animation ONLY when transformation/action/UI/optical motion requires it."""
        candidates: list[dict[str, Any]] = []

        if has_reference_image and (scene_index == 0 or scene_index % 2 == 0):
            candidates.append({"op": "REUSE_REFERENCE", "score": 0.91, "reason": "Preserve subject/product reference identity"})

        needs_dynamic_motion = (
            sc.is_visual_experiment
            or sc.contains_software_steps
            or (sc.explains_mechanism and any(w in sc.action for w in ("zoom", "reconstruct", "break", "rotate", "glow", "predict")))
        )
        if allow_ai_video and needs_dynamic_motion and previous_op != "GENERATE_VIDEO":
            candidates.append({"op": "GENERATE_VIDEO", "score": 0.89, "reason": "Scene explains an animated process/experiment requiring continuous motion"})

        if allow_stock_footage and sc.visual_type in (
            VisualCategory.PHOTOREALISTIC,
            VisualCategory.DOCUMENTARY,
            VisualCategory.MACRO_PHOTO,
        ):
            candidates.append({"op": "SEARCH_ASSET", "score": 0.86, "reason": "Real-world photography matches narration clearly at lowest generation cost"})

        if allow_ai_images:
            candidates.append({"op": "GENERATE_IMAGE", "score": 0.82 if not needs_dynamic_motion else 0.78, "reason": "Stylized bespoke still frame + smooth 9:16 camera push communicates concept cleanly"})

        if not candidates:
            if allow_stock_footage:
                candidates.append({"op": "SEARCH_ASSET", "score": 0.75, "reason": "Fallback stock/visual search"})
            else:
                candidates.append({"op": "SKIP", "score": 0.40, "reason": "No visual provider permitted by constraints"})

        candidates.sort(key=lambda c: c["score"], reverse=True)
        return candidates[0]["op"], candidates, candidates[0]["reason"]

    def _build_scene_decision_payload(
        self,
        sc: SceneRepresentation,
        *,
        scene_index: int,
        global_style: str,
        lighting: str,
        palette: list[str],
        has_reference_image: bool,
        allow_stock_footage: bool,
        allow_ai_images: bool,
        allow_ai_video: bool,
        require_fact_check: bool,
        previous_op: str | None = None,
    ) -> dict[str, Any]:
        op, ranked_ops, op_reason = self._recommend_scene_operation(
            sc,
            scene_index=scene_index,
            has_reference_image=has_reference_image,
            allow_stock_footage=allow_stock_footage,
            allow_ai_images=allow_ai_images,
            allow_ai_video=allow_ai_video,
            previous_op=previous_op,
        )
        subj_phrase = sc.primary_subject.replace("_", " ")
        sec_phrase = f" with {sc.secondary_subject.replace('_', ' ')}" if sc.secondary_subject else ""
        camera_cycle = ["extreme_close_up", "medium_dynamic", "low_angle_push", "orbit_shot", "over_shoulder"]
        varied_camera = sc.camera if scene_index == 0 or sc.camera != "medium_dynamic" else camera_cycle[scene_index % len(camera_cycle)]
        visual_intent_clean = (sc.visual_intent or "").strip()
        gen_prompt = (
            f"{global_style}, {lighting} lighting, {sc.visual_type.value.replace('_', ' ')}, "
            f"vertical 9:16 composition showing {subj_phrase}{sec_phrase}, "
            f"camera {varied_camera.replace('_', ' ')}, direction: {visual_intent_clean or sc.narration}"
        )
        # Derive distinct concrete shot search queries from explicit visual_intent shots, filtering out style-boilerplate headers
        _style_noise_re = re.compile(
            r"\b(cinematic\s+3d\s+animation|realistic\s+visuals?|suspenseful\s+science\s+explainer|instagram\s+reel|9:16|vertical\s+visuals?|fast[- ]paced\s+storytelling)\b",
            flags=re.I,
        )
        shot_phrases: list[str] = []
        for raw_shot in visual_intent_clean.replace(";", ".").split("."):
            cleaned_shot = _style_noise_re.sub("", raw_shot).strip(" ,;:-")
            cleaned_shot = re.sub(r"\s+", " ", cleaned_shot).strip()
            if len(cleaned_shot) >= 5 and not cleaned_shot.lower().startswith("show "):
                shot_phrases.append(" ".join(cleaned_shot.split()[:5]).strip())
        default_kw = " ".join([subj_phrase, sc.secondary_subject.replace("_", " ") if sc.secondary_subject else ""]).strip()
        sub_queries = shot_phrases[:3] if len(shot_phrases) >= 2 else ([shot_phrases[0]] if shot_phrases else [default_kw])
        if default_kw and all(default_kw.lower() not in q.lower() for q in sub_queries):
            sub_queries = [default_kw, *sub_queries][:3]
        preventive = VDPDStore(self.base_dir).get_preventive_rules()
        neg_extra = [str(r.get("negative_token", "")) for r in preventive[:5] if r.get("negative_token")]
        neg_prompt = ", ".join(list(dict.fromkeys(sc.must_not_have + ["low_resolution", "blurry", "cropped_subject"] + neg_extra)))
        fact_review = bool(require_fact_check and sc.contains_factual_claim and sc.confidence < 0.70)
        requires_review = bool(sc.confidence < 0.58 or fact_review)

        return {
            "op": op,
            "scene_id": sc.scene_id,
            "narration": sc.narration,
            "start_time": sc.start_time,
            "end_time": sc.end_time,
            "scene_role": sc.scene_role,
            "emotion": sc.emotion.value,
            "recommended_operation": op,
            "alternatives": [c["op"] for c in ranked_ops[1:3]],
            "ranked_operations": ranked_ops,
            "reason": f"{op_reason}. {sc.rationale}",
            "semantic_beat": {
                "narrative_purpose": sc.narrative_purpose,
                "core_concept": sc.core_concept,
                "visual_metaphor": sc.visual_metaphor,
                "transition_intent": sc.transition_intent,
                "estimated_speech_sec": sc.estimated_speech_sec,
                "emotional_intent": sc.emotional_intent,
                "information_density": sc.information_density,
            },
            "voice_direction": sc.voice_direction,
            "visual_plan": {
                "visual_type": sc.visual_type.value,
                "candidate_visual_types": [v.value for v in sc.candidate_visual_types],
                "subject": sc.primary_subject,
                "secondary_subject": sc.secondary_subject,
                "action": sc.action,
                "environment": sc.visual_intent_detail.get("environment", ""),
                "visual_strategy": sc.visual_intent_detail.get("visual_strategy", "stock_photo"),
                "literal_visual": sc.visual_intent_detail.get("literal_visual", ""),
                "metaphorical_visual": sc.visual_intent_detail.get("metaphorical_visual", ""),
                "continuity_requirements": sc.visual_intent_detail.get("continuity_requirements", []),
                "camera": varied_camera,
                "camera_motion": sc.motion,
                "composition": sc.composition,
                "lighting": lighting,
                "color_palette": palette,
                "duration_seconds": round(max(2.0, sc.end_time - sc.start_time), 2),
                "aspect_ratio": "9:16",
                "transition_in": sc.transition_in,
                "transition_out": sc.transition_out,
                "on_screen_text": sc.on_screen_text,
                "sound_effects": sc.sound_effects,
            },
            "generation": {
                "prompt": gen_prompt,
                "negative_prompt": neg_prompt,
                "search_keywords": sub_queries[0] if sub_queries else default_kw,
                "sub_queries": sub_queries,
                "reference_assets": ["reference_0"] if op == "REUSE_REFERENCE" else [],
            },
            "validation": {
                "required": True,
                "criteria": list(dict.fromkeys(sc.must_have + ["vertical_safe_composition", "readable_captions"])),
                "contains_factual_claim": sc.contains_factual_claim,
                "claim_type": sc.claim_type,
                "factual_claims": sc.factual_claims,
            },
            "confidence": sc.confidence,
            "requires_human_review": requires_review,
        }

    def orchestrate_analyze_script(self, req: Any) -> dict[str, Any]:
        active_ver = self.registry.get_active_version() or "untrained-heuristic"
        parsed = self.analyze_script(
            script_text=req.script.content,
            topic=req.script.title,
            duration_seconds=req.script.duration_seconds,
            platform="instagram_reels",
            audience="creators",
            style=req.preferences.visual_style,
        )

        # Brighter vibrant default palette aligned with creator readability unless explicitly dark
        style_low = (req.preferences.visual_style or "").lower()
        is_explicit_dark = any(k in style_low for k in ("dark", "noir", "horror", "pitch"))
        palette = ["#0b1120", "#1e3a8a", "#38bdf8"] if is_explicit_dark else ["#e0f2fe", "#38bdf8", "#0284c7"]
        lighting = "dramatic_volumetric" if is_explicit_dark else "bright_luminous_studio"

        from concurrent.futures import ThreadPoolExecutor

        decisions: list[dict[str, Any]] = []
        with ThreadPoolExecutor(max_workers=4) as pool:
            claim_futs = [
                pool.submit(
                    verify_scene_claims,
                    scene_id=sc.scene_id,
                    narration=sc.narration,
                    claim_type=sc.claim_type,
                    base_dir=self.base_dir,
                    allow_network=True,
                )
                for sc in parsed.scenes
            ]
            cv_results = [f.result() for f in claim_futs]

        claim_verifications: list[dict[str, Any]] = []
        prev_op: str | None = None
        for idx, sc in enumerate(parsed.scenes):
            dec = self._build_scene_decision_payload(
                sc,
                scene_index=idx,
                global_style=req.preferences.visual_style,
                lighting=lighting,
                palette=palette,
                has_reference_image=req.preferences.has_reference_images,
                allow_stock_footage=req.constraints.allow_stock_footage,
                allow_ai_images=req.constraints.allow_ai_images,
                allow_ai_video=req.constraints.allow_ai_video,
                require_fact_check=req.constraints.require_fact_check,
                previous_op=prev_op,
            )
            cv = cv_results[idx]
            claim_verifications.append({"scene_id": sc.scene_id, **cv})
            dec["validation"]["claim_verification"] = cv
            if req.constraints.require_fact_check and cv.get("status") in (
                "UNVERIFIED",
                "INSUFFICIENT_EVIDENCE",
                "CONTRADICTED",
                "PARTIALLY_SUPPORTED",
            ):
                dec["requires_human_review"] = True
            elif cv.get("status") == "CONTRADICTED":
                dec["requires_human_review"] = True
            prev_op = dec["op"]
            decisions.append(dec)

        warnings: list[str] = []
        if not self.m4.trained or not self.m5.trained:
            warnings.append("M4/M5 models are operating with lightweight seed/rule hybrid fallback.")
        else:
            warnings.append("M4/M5 classifiers running in advisory mode alongside structural rules until human-labeled VDPD volume expands.")

        preventive_rules = VDPDStore(self.base_dir).get_preventive_rules()
        arch_pred = self.m11.predict(f"{parsed.topic}. {req.script.content}", base_dir=self.base_dir)
        narrative_qa = evaluate_narrative_and_pacing(decisions)
        return {
            "request_id": req.request_id,
            "status": "success",
            "model_version": active_ver,
            "operation": req.operation.value,
            "result": {
                "topic": parsed.topic,
                "topic_slug": parsed.topic_slug,
                "archetype": arch_pred["archetype"],
                "preset_suggestion": arch_pred["preset_label"],
                "archetype_confidence": arch_pred["confidence"],
                "archetype_source": arch_pred.get("source", "m11_classifier"),
                "narrative_structure": "_".join(s.scene_role for s in parsed.scenes[:4]),
                "estimated_duration": parsed.duration_seconds,
                "character_profile": parsed.character_profile,
                "claim_verifications": claim_verifications,
                "narrative_qa": narrative_qa,
                "preventive_suggestions": [r["suggestion"] for r in preventive_rules[:6]],
                "global_style": {
                    "visual_style": req.preferences.visual_style,
                    "lighting": lighting,
                    "color_palette": palette,
                    "character_description": parsed.character_profile.get("character_description", ""),
                },
                "scenes": decisions,
            },
            "errors": [],
            "warnings": warnings,
        }

    def orchestrate_plan_scene(self, req: Any) -> dict[str, Any]:
        active_ver = self.registry.get_active_version() or "untrained-heuristic"
        parsed = self.analyze_script(script_text=req.narration, topic=req.topic, duration_seconds=req.duration_seconds)
        sc = parsed.scenes[0]
        sc.scene_id = req.scene_id
        dec = self._build_scene_decision_payload(
            sc,
            scene_index=req.scene_index,
            global_style="cinematic_explainer",
            lighting="bright_luminous_studio",
            palette=["#e0f2fe", "#38bdf8", "#0284c7"],
            has_reference_image=req.has_reference_image,
            allow_stock_footage=req.constraints.allow_stock_footage,
            allow_ai_images=req.constraints.allow_ai_images,
            allow_ai_video=req.constraints.allow_ai_video,
            require_fact_check=req.constraints.require_fact_check,
        )
        dec["model_version"] = active_ver
        dec["request_id"] = req.request_id
        return dec

    def orchestrate_evaluate_asset(self, req: Any) -> dict[str, Any]:
        active_ver = self.registry.get_active_version() or "untrained-heuristic"
        narration = str(req.script_context.get("narration") or "")
        visual_intent = str(req.script_context.get("visual_intent") or "")
        asset = req.generated_asset

        resolved_path, is_temp = resolve_asset_to_local_temp(
            asset.storage_uri,
            asset.image_base64,
            allowed_roots=[self.base_dir, self.base_dir.parent / "public"],
        )
        ref_path, ref_temp = resolve_asset_to_local_temp(
            asset.reference_image_uri or "",
            allowed_roots=[self.base_dir, self.base_dir.parent / "public"],
        )
        temp_preview_img: Path | None = None

        try:
            vbench_payload: dict[str, Any] = {
                "motion_preset": asset.motion_preset,
                "dynamic_degree": 74.0,
            }
            inspect_image_path: str | None = None
            sampled_temp_imgs: list[Path] = []
            video_invalid = False

            if resolved_path and asset.asset_type == "video":
                vstats = extract_video_keyframe_stats(
                    resolved_path,
                    action_dense=bool(req.expected.required_actions),
                )
                if not vstats.get("valid_video"):
                    video_invalid = True
                else:
                    vbench_payload.update(
                        {
                            "motion_smoothness": vstats.get("motion_smoothness", 86.0),
                            "temporal_flickering_penalty": vstats.get("temporal_flickering_penalty", 8.0),
                            "dynamic_degree": vstats.get("dynamic_degree", 70.0),
                            "subject_consistency": vstats.get("subject_consistency", 88.0),
                        }
                    )
                    sampled_pil = vstats.get("sampled_frames_rgb") or (
                        [vstats["first_frame_rgb"]] if vstats.get("first_frame_rgb") is not None else []
                    )
                    if sampled_pil:
                        import tempfile
                        for frame_rgb in sampled_pil[:6]:
                            tmp_im = tempfile.NamedTemporaryFile(delete=False, suffix=".jpg")
                            frame_rgb.save(tmp_im.name, format="JPEG")
                            tmp_im.close()
                            sampled_temp_imgs.append(Path(tmp_im.name))
                        temp_preview_img = sampled_temp_imgs[0]
                        inspect_image_path = str(temp_preview_img)
            elif resolved_path:
                inspect_image_path = str(resolved_path)

            desc = asset.description or f"{narration} {visual_intent}"
            rank_res = self.rank_candidates(
                narration=narration,
                candidates=[
                    {
                        "candidate_id": asset.asset_id,
                        "visual_type": "cinematic_3d" if asset.asset_type == "video" else "photorealistic",
                        "description": desc,
                        "image_path": inspect_image_path,
                    }
                ],
                must_have=req.expected.required_subjects,
                must_not_have=req.expected.must_not_have,
                previous_scene=req.expected.previous_scene,
                contains_factual_claim=req.expected.contains_factual_claim,
            )

            best = rank_res["selected_visual"]
            dims = best["perception_dimensions"]

            # Reference character/subject identity continuity check (OpenCLIP + color histogram)
            if ref_path and inspect_image_path:
                ref_hist_sim = compute_reference_color_similarity(Path(inspect_image_path), ref_path)
                clip_id_sim = self.clip.compare_images(inspect_image_path, str(ref_path))
                id_score = ref_hist_sim if clip_id_sim is None else round(0.6 * clip_id_sim + 0.4 * ref_hist_sim, 2)
                dims["continuity"] = round(0.5 * dims["continuity"] + 0.5 * id_score, 2)

            motion_eval = self.m7.evaluate(
                vbench_payload,
                motion_intensity=asset.motion_intensity,
                duration_sec=asset.duration_seconds,
            )
            if video_invalid:
                motion_eval["motion_quality_score"] = 20.0
                motion_eval["flicker_detected"] = True

            whisper_out = self.whisperx.infer(
                {
                    "narration": narration,
                    "duration_sec": asset.duration_seconds,
                    "word_timings": asset.word_timings,
                }
            )
            caption_eval = self.m8.evaluate(
                whisper_out.payload,
                on_screen_text=asset.on_screen_text,
                audio_peak_db=asset.audio_peak_db,
            )

            # Creator-validated reference images that already passed reference_mapper with non-distractor pixels
            # should not be discarded for abstract narration when OpenCLIP cosine similarity is >= 30.0
            has_ref_uri = bool(asset.reference_image_uri)
            eval_rel = float(dims["relevance"])
            if has_ref_uri and eval_rel >= 30.0 and float(dims["aesthetic_appeal"]) >= 60.0 and not bool(best.get("distractor_mismatch", False)):
                eval_rel = max(eval_rel, 54.0)

            vlm_paths = [str(p) for p in sampled_temp_imgs] if sampled_temp_imgs else ([inspect_image_path] if inspect_image_path else [])
            vlm_res = verify_visual_action_with_vlm(
                image_path=inspect_image_path,
                image_paths=vlm_paths,
                visual_objective=narration or visual_intent,
                required_objects=list(req.expected.required_subjects),
                required_actions=list(req.expected.required_actions),
                clip_similarity=eval_rel,
                distractor_mismatch=bool(best.get("distractor_mismatch", False)),
                base_dir=self.base_dir,
                allow_network=True,
            )

            gates = evaluate_five_quality_gates(
                relevance_score=eval_rel,
                aesthetic_score=dims["aesthetic_appeal"],
                clarity_score=dims["clarity"],
                composition_score=dims["composition"],
                continuity_score=dims["continuity"],
                motion_quality_score=motion_eval["motion_quality_score"],
                caption_audio_score=caption_eval["caption_audio_score"],
                width=asset.width,
                height=asset.height,
                missing_required_subjects=[
                    s for s in req.expected.required_subjects if s.lower().replace("_", " ") not in desc.lower()
                ]
                if asset.asset_type == "canvas"
                else None,
                contains_factual_claim=req.expected.contains_factual_claim,
                flicker_detected=motion_eval["flicker_detected"],
                audio_clipping=caption_eval["audio_clipping"],
                timing_drift_ms=caption_eval["max_timing_drift_ms"],
                speech_wpm=caption_eval["speech_wpm"],
                readability_score=caption_eval["readability_score"],
                script_integrity_ok=bool(narration.strip() and len(narration.strip()) >= 4),
                action_verified=bool(vlm_res.get("action_verified", True)),
                action_uncertain=bool(vlm_res.get("decision") == "UNCERTAIN"),
                render_integrity_ok=not video_invalid,
                model_version=active_ver,
            )

            hard_failures = list(gates["hard_failures"])
            soft_warnings = list(gates["soft_warnings"])
            if vlm_res.get("decision") == "REJECT" and not any(
                f["code"] == "VISUAL_ACTION_OR_SUBJECT_UNVERIFIED" for f in hard_failures
            ):
                hard_failures.append(
                    {
                        "gate": "semantic",
                        "severity": "hard_failure",
                        "code": "VISUAL_ACTION_OR_SUBJECT_REJECTED",
                        "message": f"VLM rejected visual match: {'; '.join(vlm_res.get('evidence', []))}",
                        "recommended_action": "regenerate",
                    }
                )
            elif vlm_res.get("decision") == "UNCERTAIN" and req.expected.required_actions:
                soft_warnings.append(
                    {
                        "gate": "semantic",
                        "severity": "soft_warning",
                        "code": "ACTION_VERIFICATION_UNCERTAIN",
                        "message": "Explicit visual action could not be confirmed by offline/fallback inspection; flagged for human review.",
                        "recommended_action": "flag_for_review",
                    }
                )

            # Individual evaluation of every sub-beat asset (not just primary image)
            sub_assets = getattr(asset, "sub_assets", None) or []
            failed_sub_indices: list[int] = []
            for sb_idx, sub in enumerate(sub_assets[:5]):
                sb_b64 = sub.get("image_base64")
                sb_uri = str(sub.get("storage_uri") or "")
                sb_kw = str(sub.get("keywords") or desc)
                if not sb_b64 and not sb_uri:
                    continue
                sb_path, sb_tmp = resolve_asset_to_local_temp(
                    sb_uri,
                    sb_b64,
                    allowed_roots=[self.base_dir, self.base_dir.parent / "public"],
                )
                try:
                    if sb_path:
                        sb_clip = self.clip.infer(
                            {"text": f"{narration} {sb_kw}".strip(), "image_path": str(sb_path), "image_description": sb_kw}
                        )
                        sb_payload = sb_clip.payload if hasattr(sb_clip, "payload") else (sb_clip if isinstance(sb_clip, dict) else {})
                        sb_min_sim = 30.0 if has_ref_uri else 44.0
                        if sb_payload.get("distractor_mismatch") or float(sb_payload.get("clip_similarity", 60.0)) < sb_min_sim:
                            failed_sub_indices.append(sb_idx)
                finally:
                    if sb_tmp and sb_path and sb_path.exists():
                        sb_path.unlink(missing_ok=True)

            if failed_sub_indices:
                hard_failures.append(
                    {
                        "gate": "semantic",
                        "severity": "hard_failure",
                        "code": "SUB_BEAT_SEMANTIC_MISMATCH",
                        "message": f"Sub-beat image(s) {failed_sub_indices} failed pixel semantic verification.",
                        "recommended_action": "regenerate",
                    }
                )

            passed = len(hard_failures) == 0

            repair_instructions: list[str] = []
            if not passed:
                for f in hard_failures:
                    repair_instructions.append(f["message"])
                if req.attempt_number >= req.max_attempts:
                    op = "HUMAN_REVIEW"
                elif any(f["code"] in ("MISSING_PRIMARY_SUBJECT", "LOW_SCRIPT_RELEVANCE", "LOW_RESOLUTION", "POOR_VISUAL_CLARITY") for f in hard_failures):
                    op = "REGENERATE"
                elif any(f["code"] == "SCIENTIFIC_ACCURACY_RISK" for f in hard_failures):
                    op = "HUMAN_REVIEW"
                else:
                    op = "REPAIR_ASSET"
            elif soft_warnings and any(w["code"] == "SUBOPTIMAL_9_16_CROP" for w in soft_warnings) and req.attempt_number == 1:
                op = "REPAIR_ASSET"
                repair_instructions.append("Adjust crop / fitMode to vertical 9:16 safe area.")
            else:
                op = "APPROVE_SCENE"

            requires_review = (
                op == "HUMAN_REVIEW"
                or bool(vlm_res.get("decision") == "UNCERTAIN" and req.expected.required_actions)
                or bool(req.expected.contains_factual_claim and dims["relevance"] < 62.0)
            )

            return {
                "request_id": req.request_id,
                "status": "success",
                "model_version": active_ver,
                "scene_id": req.scene_id,
                "decision": {
                    "op": op,
                    "approved": op == "APPROVE_SCENE",
                    "reason": (
                        "All semantic, visual, temporal, and audio quality gates passed."
                        if op == "APPROVE_SCENE"
                        else f"Failed {len(hard_failures)} hard gate(s) / {len(soft_warnings)} warning(s)."
                    ),
                    "gates": gates.get("gates", {}),
                    "visual_verification": vlm_res,
                    "failed_checks": hard_failures,
                    "soft_warnings": soft_warnings,
                    "repair_instructions": repair_instructions or ["Keep approved visual configuration."],
                    "perception_dimensions": dims,
                    "motion_quality": motion_eval,
                    "caption_audio_sync": caption_eval,
                    "confidence": rank_res["confidence"],
                    "requires_human_review": requires_review,
                },
            }
        finally:
            if is_temp and resolved_path and resolved_path.exists():
                resolved_path.unlink(missing_ok=True)
            if ref_temp and ref_path and ref_path.exists():
                ref_path.unlink(missing_ok=True)
            if temp_preview_img and temp_preview_img.exists():
                temp_preview_img.unlink(missing_ok=True)
            for sp in sampled_temp_imgs:
                if sp.exists():
                    sp.unlink(missing_ok=True)

    def match_references_to_scenes(
        self,
        *,
        script_text: str = "",
        references: list[dict[str, Any]],
        scenes: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Uses OpenCLIP embeddings + trained M10 ReferenceSceneMatcherModel to assign refs to scenes & blend modes."""
        from feature_extraction.text_features import tokenize_semantic

        target_scenes = scenes or []
        if not target_scenes and script_text.strip():
            parsed = self.analyze_script(script_text=script_text, duration_seconds=60.0)
            target_scenes = [
                {
                    "scene_id": sc.scene_id,
                    "scene_index": i,
                    "scene_role": sc.scene_role,
                    "narration": sc.narration,
                    "visual_intent": sc.visual_intent,
                }
                for i, sc in enumerate(parsed.scenes)
            ]

        scene_assignments: dict[int, dict[str, Any]] = {}
        ref_summaries: list[dict[str, Any]] = []

        for ref in references:
            ref_id = str(ref.get("id") or "")
            ref_name = str(ref.get("name") or "ref_image")
            ref_role = str(ref.get("role") or "subject")
            b64 = ref.get("dataUrl") or ref.get("image_base64")
            ref_path, is_tmp = resolve_asset_to_local_temp("", image_base64=b64)
            try:
                per_scene_rows: list[tuple[int, float, str]] = []
                img_feat = extract_image_features(str(ref_path) if ref_path else None, f"{ref_role} {ref_name}")
                ref_toks = set(tokenize_semantic(f"{ref_name} {ref_role}"))

                for idx, sc in enumerate(target_scenes):
                    nar = str(sc.get("narration") or sc.get("visual_intent") or "")
                    sc_role = str(sc.get("scene_role") or ("hook" if idx == 0 else "build"))
                    nar_toks = set(tokenize_semantic(nar))
                    overlap = len(ref_toks & nar_toks) / max(1, len(nar_toks))

                    clip_out = self.clip.infer(
                        {
                            "text": f"{nar} {sc.get('visual_intent', '')}".strip(),
                            "image_path": str(ref_path) if ref_path else None,
                            "image_description": f"{ref_role} {ref_name} {nar[:40]}",
                        }
                    )
                    clip_sim = float(clip_out.payload.get("clip_similarity", 50.0))
                    sc_vtype = str(sc.get("visual_type") or "photorealistic")
                    feat10 = build_m10_features(clip_sim, overlap * 2.5, ref_role, sc_role, sc_vtype, img_feat)
                    m10_pred = self.m10.predict(
                        feat10,
                        ref_role=ref_role,
                        scene_role=sc_role,
                        portrait_fit=img_feat.portrait_fit_score,
                    )
                    total_s = float(m10_pred["affinity_score"])
                    blend = str(m10_pred["blend_mode"])
                    per_scene_rows.append((idx, total_s, blend))

                # Relative z-calibration + top selection so strong scene fits are always surfaced
                per_scene_rows.sort(key=lambda x: x[1], reverse=True)
                mean_s = sum(r[1] for r in per_scene_rows) / max(1, len(per_scene_rows))
                matched_indices: list[int] = []
                for idx, sc_val, blend in per_scene_rows:
                    if sc_val >= max(46.0, mean_s + 2.5) and len(matched_indices) < 3:
                        matched_indices.append(idx)
                        prev = scene_assignments.get(idx)
                        if not prev or sc_val > prev["score"]:
                            scene_assignments[idx] = {
                                "ref_id": ref_id,
                                "score": sc_val,
                                "name": ref_name,
                                "role": ref_role,
                                "blend_mode": blend,
                            }
                if not matched_indices and per_scene_rows:
                    best_idx, best_val, best_blend = per_scene_rows[0]
                    matched_indices.append(best_idx)
                    prev = scene_assignments.get(best_idx)
                    if not prev or best_val > prev["score"]:
                        scene_assignments[best_idx] = {
                            "ref_id": ref_id,
                            "score": best_val,
                            "name": ref_name,
                            "role": ref_role,
                            "blend_mode": best_blend,
                        }

                best_idx, best_score, best_blend = per_scene_rows[0] if per_scene_rows else (0, 50.0, "hero_cutout")
                ref_summaries.append(
                    {
                        "id": ref_id,
                        "name": ref_name,
                        "role": ref_role,
                        "best_scene_index": best_idx,
                        "best_score": best_score,
                        "recommended_blend_mode": best_blend,
                        "matched_scene_indices": matched_indices,
                        "model_used": "M10_reference_matcher" if self.m10.trained else "OpenCLIP+M10_baseline",
                        "reason": f"M10+OpenCLIP matched '{ref_name}' ({ref_role} → {best_blend}) strongest at Scene #{best_idx + 1} (score={best_score:.1f}).",
                    }
                )
            finally:
                if is_tmp and ref_path and ref_path.exists():
                    ref_path.unlink(missing_ok=True)

        return {
            "references": ref_summaries,
            "scene_assignments": {str(k): v for k, v in scene_assignments.items()},
            "total_scenes_evaluated": len(target_scenes),
        }

