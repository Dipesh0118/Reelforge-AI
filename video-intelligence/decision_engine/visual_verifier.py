"""Multimodal Action & Temporal Visual Verifier (Phase 1 Trust & Correctness).

Separates general object/CLIP similarity from explicit object/action/state verification:
- Supports multi-frame temporal sequence verification (`image_paths`) for video assets
- Returns structured evidence:
  { visual_objective, required_objects, required_actions, detected_objects, detected_actions,
    action_verified, temporal_verified, confidence, evidence_frames, decision, verification_backend }
- Never turns VLM unavailability or malformed JSON into silent action approval.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any

import httpx

_COOLDOWN_UNTIL = 0.0


def _read_gemini_config(base_dir: Path | None) -> tuple[str, str, str]:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip() or "gemini-flash-latest"
    base_url = os.environ.get("GEMINI_API_BASE_URL", "").strip().rstrip("/")
    if base_dir is not None and (not api_key or not base_url):
        for env_p in (base_dir.parent / ".env.local", base_dir.parent / ".env"):
            if not env_p.exists():
                continue
            try:
                for raw in env_p.read_text("utf-8").splitlines():
                    line = raw.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k == "GEMINI_API_KEY" and not api_key:
                        api_key = v
                    elif k == "GEMINI_MODEL" and v:
                        model = v
                    elif k == "GEMINI_API_BASE_URL" and not base_url:
                        base_url = v.rstrip("/")
            except Exception:
                continue
    return api_key, model, base_url


def verify_visual_action_with_vlm(
    *,
    image_path: str | None = None,
    image_paths: list[str] | None = None,
    visual_objective: str,
    required_objects: list[str],
    required_actions: list[str],
    clip_similarity: float,
    distractor_mismatch: bool,
    base_dir: Path | None = None,
    allow_network: bool = True,
) -> dict[str, Any]:
    global _COOLDOWN_UNTIL

    req_objs = [str(o).strip() for o in required_objects if str(o).strip()]
    req_acts = [str(a).strip() for a in required_actions if str(a).strip()]
    candidate_paths = [p for p in (image_paths or ([image_path] if image_path else [])) if p and os.path.exists(p)][:6]

    evidence_frames = [
        {"frame_index": idx, "path": Path(p).name} for idx, p in enumerate(candidate_paths)
    ]

    if distractor_mismatch or clip_similarity < 36.0:
        return {
            "visual_objective": visual_objective,
            "required_objects": req_objs,
            "required_actions": req_acts,
            "detected_objects": [],
            "detected_actions": [],
            "action_verified": False,
            "temporal_verified": False,
            "confidence": round(max(0.05, min(0.4, clip_similarity / 100.0)), 2),
            "evidence_frames": evidence_frames,
            "decision": "REJECT",
            "verification_backend": "openclip_contrastive_reject",
            "evidence": [f"OpenCLIP pixel check failed (sim={clip_similarity:.1f}, distractor={distractor_mismatch})."],
        }

    frame_blobs: list[bytes] = []
    for p in candidate_paths:
        try:
            raw = Path(p).read_bytes()
            if 64 <= len(raw) <= 2_000_000:
                frame_blobs.append(raw)
        except Exception:
            continue

    is_multi_frame = len(frame_blobs) > 1
    cache_file = (base_dir / "data" / "cache" / "vlm_action_cache.json") if base_dir else None
    cache_key = ""
    cache_data: dict[str, Any] = {}
    if frame_blobs and cache_file:
        hasher = hashlib.sha256()
        for b in frame_blobs:
            hasher.update(b)
        hasher.update(f"|{visual_objective}|{','.join(req_objs)}|{','.join(req_acts)}".encode("utf-8"))
        cache_key = hasher.hexdigest()[:24]
        if cache_file.exists():
            try:
                cache_data = json.loads(cache_file.read_text("utf-8"))
                if cache_key in cache_data:
                    cached = dict(cache_data[cache_key])
                    cached["cache_hit"] = True
                    return cached
            except Exception:
                cache_data = {}

    needs_vlm = bool(frame_blobs and (req_acts or is_multi_frame or (36.0 <= clip_similarity <= 70.0)))
    api_key, model, base_url = _read_gemini_config(base_dir)
    if needs_vlm and allow_network and api_key and base_url and time.time() > _COOLDOWN_UNTIL:
        try:
            prompt = (
                f"Inspect {'these ' + str(len(frame_blobs)) + ' ordered temporal keyframes' if is_multi_frame else 'this frame'} strictly against the narration objective.\n"
                f"Visual objective: {visual_objective}\n"
                f"Required objects: {req_objs}\n"
                f"Required actions: {req_acts}\n"
                "Do NOT approve an asset merely because a related object is present if the required action/progression is missing.\n"
                'Return ONLY JSON: {"detected_objects": string[], "detected_actions": string[], '
                '"action_verified": boolean, "temporal_verified": boolean, "confidence": number, '
                '"decision": "APPROVE"|"REJECT"|"UNCERTAIN", "evidence": string}'
            )
            parts: list[dict[str, Any]] = [{"text": prompt}]
            for blob in frame_blobs:
                parts.append({"inlineData": {"mimeType": "image/jpeg", "data": base64.b64encode(blob).decode("ascii")}})

            from decision_engine.resource_guard import vlm_slot

            url = f"{base_url}/{model}:generateContent"
            with vlm_slot():
                with httpx.Client(timeout=9.0) as client:
                    resp = client.post(
                        url,
                        headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
                        json={"contents": [{"parts": parts}], "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"}},
                    )
            if resp.status_code in (429, 503):
                _COOLDOWN_UNTIL = time.time() + 120.0
            elif resp.status_code == 200:
                raw_txt = resp.json().get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
                raw_txt = raw_txt.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip()
                parsed = json.loads(raw_txt) if raw_txt else {}
                act_ok = bool(parsed.get("action_verified", False))
                dec_str = str(parsed.get("decision") or ("APPROVE" if act_ok else "UNCERTAIN")).upper()
                if dec_str not in ("APPROVE", "REJECT", "UNCERTAIN"):
                    dec_str = "UNCERTAIN"
                conf = float(parsed.get("confidence") or (0.86 if act_ok else 0.28))
                out = {
                    "visual_objective": visual_objective,
                    "required_objects": req_objs,
                    "required_actions": req_acts,
                    "detected_objects": list(parsed.get("detected_objects") or []),
                    "detected_actions": list(parsed.get("detected_actions") or []),
                    "action_verified": act_ok,
                    "temporal_verified": bool(parsed.get("temporal_verified", is_multi_frame and act_ok)),
                    "confidence": round(max(0.0, min(1.0, conf)), 2),
                    "evidence_frames": evidence_frames,
                    "decision": dec_str,
                    "verification_backend": "gemini_multimodal_temporal_vlm" if is_multi_frame else "gemini_multimodal_vlm",
                    "evidence": [str(parsed.get("evidence") or "Verified via Gemini multimodal pixels.")],
                }
                if cache_file and cache_key:
                    cache_file.parent.mkdir(parents=True, exist_ok=True)
                    cache_data[cache_key] = out
                    if len(cache_data) > 250:
                        keys = list(cache_data.keys())[-200:]
                        cache_data = {k: cache_data[k] for k in keys}
                    cache_file.write_text(json.dumps(cache_data, indent=2), encoding="utf-8")
                return out
        except Exception:
            pass

    has_explicit_action = len(req_acts) > 0 and req_acts != ["demonstrates"]
    if has_explicit_action and clip_similarity < 68.0:
        return {
            "visual_objective": visual_objective,
            "required_objects": req_objs,
            "required_actions": req_acts,
            "detected_objects": req_objs[:1] if clip_similarity >= 52.0 else [],
            "detected_actions": [],
            "action_verified": False,
            "temporal_verified": False,
            "confidence": round(max(0.15, min(0.55, clip_similarity / 130.0)), 2),
            "evidence_frames": evidence_frames,
            "decision": "UNCERTAIN",
            "verification_backend": "openclip_only_unverified_action",
            "evidence": [
                f"Explicit action(s) {req_acts} could not be pixel-verified without VLM (OpenCLIP={clip_similarity:.1f}); escalate to human review."
            ],
        }

    approved = clip_similarity >= 48.0
    return {
        "visual_objective": visual_objective,
        "required_objects": req_objs,
        "required_actions": req_acts,
        "detected_objects": req_objs if approved else [],
        "detected_actions": [],
        "action_verified": approved and not has_explicit_action,
        "temporal_verified": approved and is_multi_frame and not has_explicit_action,
        "confidence": round(max(0.15, min(0.92, clip_similarity / 100.0)), 2),
        "evidence_frames": evidence_frames,
        "decision": "APPROVE" if approved else "REJECT",
        "verification_backend": "openclip_semantic_baseline",
        "evidence": [f"OpenCLIP semantic similarity={clip_similarity:.1f} ({len(evidence_frames)} frame(s))."],
    }
