"""5-Level Multimodal Quality Gates (Section 9 & 12).

Hard constraints are strictly separated from soft warnings and NEVER averaged
away by high aesthetic scores.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any


@dataclass
class GateIssue:
    gate: str  # "semantic" | "scientific" | "visual" | "temporal" | "audio"
    severity: str  # "hard_failure" | "soft_warning"
    code: str
    message: str
    recommended_action: str  # "regenerate" | "flag_for_review" | "repair" | "ok"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def evaluate_five_quality_gates(
    *,
    relevance_score: float,
    aesthetic_score: float,
    clarity_score: float,
    composition_score: float,
    continuity_score: float = 82.0,
    motion_quality_score: float = 85.0,
    caption_audio_score: float = 88.0,
    width: int = 1080,
    height: int = 1920,
    suspected_text_overlay_ratio: float = 0.05,
    missing_required_subjects: list[str] | None = None,
    detected_violations: list[str] | None = None,
    contains_factual_claim: bool = False,
    scientific_accuracy_flagged: bool = False,
    flicker_detected: bool = False,
    audio_clipping: bool = False,
    timing_drift_ms: float = 40.0,
    speech_wpm: float = 145.0,
    readability_score: float = 82.0,
    novelty_score: float = 75.0,
    script_integrity_ok: bool = True,
    action_verified: bool = True,
    action_uncertain: bool = False,
    render_integrity_ok: bool = True,
    model_version: str = "v1",
) -> dict[str, Any]:
    issues: list[GateIssue] = []

    # 1. Semantic Gate (Never allow aesthetics to hide wrong subject/meaning)
    if missing_required_subjects:
        issues.append(
            GateIssue(
                gate="semantic",
                severity="hard_failure",
                code="MISSING_PRIMARY_SUBJECT",
                message=f"Required subject(s) missing from visual: {', '.join(missing_required_subjects)}.",
                recommended_action="regenerate",
            )
        )
    if detected_violations:
        issues.append(
            GateIssue(
                gate="semantic",
                severity="hard_failure",
                code="FORBIDDEN_CONTENT_DETECTED",
                message=f"Detected unwanted elements: {', '.join(detected_violations)}.",
                recommended_action="regenerate",
            )
        )
    if relevance_score < 48.0:
        issues.append(
            GateIssue(
                gate="semantic",
                severity="hard_failure",
                code="LOW_SCRIPT_RELEVANCE",
                message=f"Relevance ({relevance_score:.1f}) below hard minimum (48.0), even with aesthetic={aesthetic_score:.1f}.",
                recommended_action="regenerate",
            )
        )

    # 2. Scientific Gate
    if scientific_accuracy_flagged or (contains_factual_claim and relevance_score < 54.0):
        issues.append(
            GateIssue(
                gate="scientific",
                severity="hard_failure",
                code="SCIENTIFIC_ACCURACY_RISK",
                message="Factual/scientific claim lacks verified accurate visual grounding.",
                recommended_action="flag_for_review",
            )
        )

    # 3. Visual Gate
    if min(width, height) < 480:
        issues.append(
            GateIssue(
                gate="visual",
                severity="hard_failure",
                code="LOW_RESOLUTION",
                message=f"Image resolution {width}x{height} is below 480px minimum.",
                recommended_action="regenerate",
            )
        )
    if clarity_score < 42.0:
        issues.append(
            GateIssue(
                gate="visual",
                severity="hard_failure",
                code="POOR_VISUAL_CLARITY",
                message=f"Visual clarity ({clarity_score:.1f}) is blurry/distorted (<42.0).",
                recommended_action="regenerate",
            )
        )
    if suspected_text_overlay_ratio > 0.36:
        issues.append(
            GateIssue(
                gate="visual",
                severity="hard_failure",
                code="UNWANTED_TEXT_WATERMARK",
                message="High border edge density indicates unwanted watermark or baked text.",
                recommended_action="regenerate",
            )
        )
    if composition_score < 45.0:
        issues.append(
            GateIssue(
                gate="visual",
                severity="soft_warning",
                code="SUBOPTIMAL_9_16_CROP",
                message=f"9:16 composition score ({composition_score:.1f}) needs safe-zone reframing.",
                recommended_action="repair",
            )
        )
    if aesthetic_score < 48.0:
        issues.append(
            GateIssue(
                gate="visual",
                severity="soft_warning",
                code="LOW_AESTHETIC_APPEAL",
                message=f"Aesthetic score ({aesthetic_score:.1f}) is below target (48.0).",
                recommended_action="ok",
            )
        )
    if novelty_score < 45.0:
        issues.append(
            GateIssue(
                gate="visual",
                severity="soft_warning",
                code="REPETITIVE_VISUAL_STYLE",
                message="Visual resembles recent frames; consider varying presentation.",
                recommended_action="ok",
            )
        )

    # 4. Temporal Gate
    if flicker_detected or motion_quality_score < 45.0:
        issues.append(
            GateIssue(
                gate="temporal",
                severity="hard_failure",
                code="TEMPORAL_FLICKER_OR_JITTER",
                message=f"Temporal flickering or poor motion smoothness ({motion_quality_score:.1f}).",
                recommended_action="repair",
            )
        )
    elif continuity_score < 50.0:
        issues.append(
            GateIssue(
                gate="temporal",
                severity="soft_warning",
                code="CONTINUITY_SHIFT",
                message=f"Noticeable visual shift from prior scene (continuity={continuity_score:.1f}).",
                recommended_action="repair",
            )
        )

    # 5. Audio & Caption Gate (Neural TTS naturally speaks crisp hooks up to ~250 WPM at 1.0x)
    if audio_clipping or timing_drift_ms > 350.0 or speech_wpm > 265.0 or readability_score < 50.0:
        issues.append(
            GateIssue(
                gate="audio",
                severity="hard_failure",
                code="AUDIO_CAPTION_SYNC_FAILURE",
                message=f"Audio/caption gate failed (wpm={speech_wpm:.0f}, drift={timing_drift_ms:.0f}ms, readability={readability_score:.1f}, clipping={audio_clipping}).",
                recommended_action="repair",
            )
        )
    elif speech_wpm > 225.0:
        issues.append(
            GateIssue(
                gate="audio",
                severity="soft_warning",
                code="BRISK_SPEECH_PACE",
                message=f"Speech pace is brisk (wpm={speech_wpm:.0f}); consider trimming a few words if rushed.",
                recommended_action="ok",
            )
        )
    elif caption_audio_score < 65.0:
        issues.append(
            GateIssue(
                gate="audio",
                severity="soft_warning",
                code="PACING_OR_READABILITY_WARNING",
                message=f"Caption/audio pacing score ({caption_audio_score:.1f}) could be improved.",
                recommended_action="repair",
            )
        )

    hard_failures = [i.to_dict() for i in issues if i.severity == "hard_failure"]
    soft_warnings = [i.to_dict() for i in issues if i.severity == "soft_warning"]

    g1_status = "FAIL" if not (script_integrity_ok and not scientific_accuracy_flagged) else "PASS"
    g1_pass = g1_status == "PASS"

    g2_hard_fail = any(i.gate in ("semantic", "visual") and i.severity == "hard_failure" for i in issues)
    if g2_hard_fail:
        g2_status = "FAIL"
    elif action_uncertain and not action_verified:
        g2_status = "UNCERTAIN"
    elif not action_verified:
        g2_status = "FAIL"
    else:
        g2_status = "PASS"
    g2_pass = g2_status == "PASS"

    g3_hard_fail = any(i.gate == "temporal" and i.severity == "hard_failure" for i in issues) or continuity_score < 42.0
    g3_status = "FAIL" if g3_hard_fail else "PASS"
    g3_pass = g3_status == "PASS"

    g4_hard_fail = any(i.gate == "audio" and i.severity == "hard_failure" for i in issues)
    g4_status = "FAIL" if g4_hard_fail else "PASS"
    g4_pass = g4_status == "PASS"

    g5_pass = bool(render_integrity_ok and min(width, height) >= 480)
    g5_status = "PASS" if g5_pass else "FAIL"

    gate_contract = {
        "G1_script_integrity": {
            "passed": g1_pass,
            "status": g1_status,
            "score": 100.0 if g1_pass else 30.0,
            "threshold": 60.0,
            "confidence": 0.94 if g1_pass else 0.88,
            "evidence": ["Approved script narration & claim check"] if g1_pass else ["Scientific or script integrity risk"],
            "failure_reason": None if g1_pass else "Script integrity or scientific accuracy check failed.",
            "recommended_action": "ok" if g1_pass else "flag_for_review",
            "override_allowed": True,
            "override_scope": "scene",
            "check_unavailable_behavior": "BLOCK_EXPORT_OR_FLAG_REVIEW",
            "model_version": model_version,
        },
        "G2_visual_relevance": {
            "passed": g2_pass,
            "status": g2_status,
            "score": round(relevance_score, 2),
            "threshold": 48.0,
            "confidence": round(min(0.98, max(0.15, relevance_score / 100.0)), 2),
            "evidence": [f"relevance={relevance_score:.1f}", f"clarity={clarity_score:.1f}", f"action_verified={action_verified}", f"status={g2_status}"],
            "failure_reason": next((i.message for i in issues if i.gate in ("semantic", "visual") and i.severity == "hard_failure"), ("Explicit action unverified (UNCERTAIN)" if g2_status == "UNCERTAIN" else None)),
            "recommended_action": "ok" if g2_pass else ("flag_for_review" if g2_status == "UNCERTAIN" else "regenerate"),
            "override_allowed": True,
            "override_scope": "scene",
            "check_unavailable_behavior": "RETURN_UNCERTAIN_AND_REQUIRE_HUMAN_REVIEW",
            "model_version": model_version,
        },
        "G3_narrative_continuity": {
            "passed": g3_pass,
            "status": g3_status,
            "score": round(min(continuity_score, motion_quality_score), 2),
            "threshold": 45.0,
            "confidence": round(min(0.95, max(0.2, min(continuity_score, motion_quality_score) / 100.0)), 2),
            "evidence": [f"continuity={continuity_score:.1f}", f"motion={motion_quality_score:.1f}"],
            "failure_reason": next((i.message for i in issues if i.gate == "temporal" and i.severity == "hard_failure"), None),
            "recommended_action": "ok" if g3_pass else "repair",
            "override_allowed": True,
            "override_scope": "scene",
            "check_unavailable_behavior": "HOLD_FOR_SEQUENCE_CHECK",
            "model_version": model_version,
        },
        "G4_audio_caption_sync": {
            "passed": g4_pass,
            "status": g4_status,
            "score": round(caption_audio_score, 2),
            "threshold": 60.0,
            "confidence": round(min(0.96, max(0.2, caption_audio_score / 100.0)), 2),
            "evidence": [f"wpm={speech_wpm:.1f}", f"drift_ms={timing_drift_ms:.1f}", f"readability={readability_score:.1f}"],
            "failure_reason": next((i.message for i in issues if i.gate == "audio" and i.severity == "hard_failure"), None),
            "recommended_action": "ok" if g4_pass else "repair",
            "override_allowed": False,
            "override_scope": "none",
            "check_unavailable_behavior": "REPAIR_AUDIO_TIMING",
            "model_version": model_version,
        },
        "G5_render_integrity": {
            "passed": g5_pass,
            "status": g5_status,
            "score": round(clarity_score, 2),
            "threshold": 42.0,
            "confidence": 0.99 if g5_pass else 0.95,
            "evidence": [f"resolution={width}x{height}", f"watermark_density={suspected_text_overlay_ratio:.2f}"],
            "failure_reason": None if g5_pass else f"Asset resolution {width}x{height} below 480px floor or invalid video.",
            "recommended_action": "ok" if g5_pass else "regenerate",
            "override_allowed": False,
            "override_scope": "none",
            "check_unavailable_behavior": "BLOCK_EXPORT_NON_OVERRIDABLE",
            "model_version": model_version,
        },
    }

    return {
        "passed_all_hard_gates": len(hard_failures) == 0,
        "hard_failures": hard_failures,
        "soft_warnings": soft_warnings,
        "all_issues": [i.to_dict() for i in issues],
        "gates": gate_contract,
    }
