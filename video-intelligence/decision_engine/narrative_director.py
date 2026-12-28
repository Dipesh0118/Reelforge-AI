"""Deterministic Narrative Director & Sub-Beat Sequence Validator (Phase 2).

Validates narrative arc coverage (Hook / Context / Development / Payoff / CTA),
retention pacing cadence (cuts per window, spoken WPM), and SubBeatSequenceValidator
chronological/step ordering without adding heavy speculative ML weights.
"""

from __future__ import annotations

import re
from typing import Any


_STEP_NUMBER_RX = re.compile(r"\b(?:step|part|rule|secret|myth|scene)\s*(?:#|:)?\s*(\d+)\b", re.I)


def validate_sub_beat_sequence(scenes: list[dict[str, Any]]) -> dict[str, Any]:
    """SubBeatSequenceValidator: detects out-of-order steps, adjacent visual duplicates, and empty spans."""
    issues: list[dict[str, Any]] = []
    seen_steps: list[tuple[int, str]] = []
    prev_urls: set[str] = set()

    for idx, sc in enumerate(scenes):
        sid = str(sc.get("scene_id") or sc.get("id") or f"scene_{idx+1}")
        text = " ".join(
            [
                str(sc.get("headlineText") or ""),
                str(sc.get("narration") or sc.get("voiceoverText") or ""),
            ]
        )
        m = _STEP_NUMBER_RX.search(text)
        if m:
            step_num = int(m.group(1))
            if seen_steps and step_num < seen_steps[-1][0]:
                issues.append(
                    {
                        "code": "OUT_OF_ORDER_SEQUENCE",
                        "sceneId": sid,
                        "message": f"Step {step_num} appears after Step {seen_steps[-1][0]} ({seen_steps[-1][1]}).",
                        "severity": "warning",
                    }
                )
            seen_steps.append((step_num, sid))

        sub_imgs = sc.get("sceneImages") or []
        cur_urls = {str(item.get("url") or "").strip() for item in sub_imgs if str(item.get("url") or "").strip()}
        if cur_urls and prev_urls and cur_urls == prev_urls:
            issues.append(
                {
                    "code": "ADJACENT_DUPLICATE_VISUALS",
                    "sceneId": sid,
                    "message": f"Scene {sid} reuses identical sub-beat visual set as immediately preceding scene.",
                    "severity": "warning",
                }
            )
        prev_urls = cur_urls

        dur = float(sc.get("durationSec") or (float(sc.get("end_time") or 0) - float(sc.get("start_time") or 0)) or 4.0)
        if dur > 4.5 and len(sub_imgs) < 2 and len(str(sc.get("animationNotes") or [])) < 2:
            issues.append(
                {
                    "code": "LOW_SUBBEAT_VARIATION",
                    "sceneId": sid,
                    "message": f"Scene {sid} runs {dur:.1f}s with fewer than 2 visual sub-beats (>4.5s static hold risk).",
                    "severity": "warning",
                }
            )

    continuity_score = max(35.0, round(100.0 - len(issues) * 11.5, 1))
    return {
        "valid_sequence": len([i for i in issues if i["code"] == "OUT_OF_ORDER_SEQUENCE"]) == 0,
        "continuity_score": continuity_score,
        "issues": issues,
    }


def evaluate_narrative_and_pacing(scenes: list[dict[str, Any]]) -> dict[str, Any]:
    """Narrative Director evaluator: Hook/Context/Development/Payoff/CTA arc + cut cadence + WPM."""
    if not scenes:
        return {
            "narrative_score": 0.0,
            "arc_stages_present": [],
            "missing_stages": ["hook", "development", "payoff"],
            "avg_cut_interval_sec": 0.0,
            "avg_wpm": 0.0,
            "recommendations": ["Add scenes with an opening hook, development beats, and a strong payoff."],
            "sequence_validation": {"valid_sequence": False, "continuity_score": 0.0, "issues": []},
        }

    roles = [str(sc.get("scene_role") or sc.get("beatType") or "build").lower() for sc in scenes]
    purposes = [
        str((sc.get("semantic_beat") or sc.get("semanticBeat") or {}).get("narrative_purpose") or (sc.get("semantic_beat") or sc.get("semanticBeat") or {}).get("narrativePurpose") or r).lower()
        for sc, r in zip(scenes, roles)
    ]
    first_text = str(scenes[0].get("narration") or scenes[0].get("voiceoverText") or "").strip()
    first_low = first_text.lower()
    last_text = str(scenes[-1].get("narration") or scenes[-1].get("voiceoverText") or "").strip().lower()

    # Genuine content-based hook evaluation (do NOT award hook unconditionally)
    hook_signals = (
        "?" in first_text
        or bool(re.search(r"\b(what if|imagine|right now|never|stop|secret|most people|truth|actually|disappear|lying)\b", first_low))
        or len(first_text.split()) <= 24
    )
    has_hook = (roles[0] in ("hook", "tension", "shock") or purposes[0] == "hook") and hook_signals

    # Genuine context & logical development check (not just len(scenes) >= 3)
    mid_purposes = set(purposes[1:-1] if len(scenes) > 2 else purposes)
    has_context_dev = len(scenes) >= 2 and (
        bool(mid_purposes & {"context", "explanation", "example", "proof", "escalation", "scientific_explanation", "build"})
        or any(len(str(sc.get("narration") or sc.get("voiceoverText") or "").split()) >= 6 for sc in scenes[1:])
    )

    # Genuine payoff / resolution / CTA check
    has_payoff = (
        any(p in ("reveal", "twist", "resolution", "cta", "payoff", "ending") for p in purposes[-2:])
        or bool(re.search(r"\b(actually|therefore|clear|means|try|save|follow|comment|survive|dependent|\?)\b", last_text))
    )

    present: list[str] = []
    if has_hook:
        present.append("hook")
    if has_context_dev:
        present.append("context_development")
    if has_payoff:
        present.append("payoff_cta")

    missing = [s for s in ("hook", "context_development", "payoff_cta") if s not in present]

    total_dur = 0.0
    total_visual_cuts = 0
    total_words = 0
    for sc in scenes:
        dur = float(sc.get("durationSec") or max(2.0, float(sc.get("end_time") or 4.0) - float(sc.get("start_time") or 0.0)))
        total_dur += dur
        sub_count = max(1, len(sc.get("sceneImages") or sc.get("subQueries") or [1]))
        total_visual_cuts += sub_count
        narr = str(sc.get("narration") or sc.get("voiceoverText") or "")
        total_words += len(narr.split())

    avg_cut = round(total_dur / max(1, total_visual_cuts), 2)
    avg_wpm = round((total_words / max(1.0, total_dur)) * 60.0, 1)
    seq_val = validate_sub_beat_sequence(scenes)

    score = 92.0
    recs: list[str] = []
    if missing:
        score -= 10.0 * len(missing)
        recs.append(f"Strengthen missing narrative stage(s): {', '.join(missing)}.")
    all_suspense_or_diagram = all(
        any(r in str(sc.get("scene_role") or sc.get("beatType") or "").lower() for r in ("reveal", "twist", "suspense", "diagram"))
        for sc in scenes
    )
    if avg_cut > 4.2 and not all_suspense_or_diagram:
        score -= 9.0
        recs.append(f"Average visual hold {avg_cut:.1f}s exceeds 4.2s; add sub-beat visuals to increase visual momentum.")
    if avg_wpm > 195 or avg_wpm < 95:
        score -= 7.0
        recs.append(f"Spoken pace ({avg_wpm:.0f} WPM) sits outside ideal 115-175 WPM Reels explainer sweet spot.")
    if seq_val["issues"]:
        score -= min(18.0, len(seq_val["issues"]) * 4.5)
        recs.append(seq_val["issues"][0]["message"])

    return {
        "narrative_score": round(max(25.0, min(99.0, score)), 1),
        "arc_stages_present": present,
        "missing_stages": missing,
        "avg_cut_interval_sec": avg_cut,
        "avg_wpm": avg_wpm,
        "recommendations": recs or ["Strong narrative progression and Reels cut pacing."],
        "sequence_validation": seq_val,
    }
