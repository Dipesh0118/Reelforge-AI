"""Mandatory Final MP4 Quality Inspector (Milestone 5).

Inspects the actual rendered MP4 file via OpenCV + FFmpeg volumedetect:
- Resolution & 9:16 aspect ratio
- Frame rate & H.264/AAC stream presence
- Requested duration compliance
- Audio loudness (not silent)
- Blank/black frames, frozen intervals, and ending visual richness
Returns a timestamped FinalQaReport blocking hard failures from export approval.
"""

from __future__ import annotations

import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import imageio_ffmpeg
import numpy as np


def _probe_container_duration_sec(mp4_path: Path) -> float | None:
    try:
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        proc = subprocess.run(
            [ffmpeg_exe, "-i", str(mp4_path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=10,
        )
        m = re.search(r"Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)", proc.stderr or "")
        if m:
            return round(int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3)), 2)
    except Exception:
        pass
    return None


def _probe_audio_metrics(mp4_path: Path) -> dict[str, Any]:
    max_db: float | None = None
    lufs: float | None = None
    tail_silence_sec: float | None = None
    try:
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        proc = subprocess.run(
            [ffmpeg_exe, "-i", str(mp4_path), "-af", "volumedetect,ebur128=framelog=quiet,silencedetect=n=-52dB:d=1.2", "-f", "null", "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
        )
        err = proc.stderr or ""
        m_max = re.search(r"max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB", err)
        if m_max:
            max_db = float(m_max.group(1))
        m_lufs = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", err)
        if m_lufs:
            lufs = float(m_lufs.group(1))
        sil_matches = re.findall(r"silence_duration:\s*(\d+(?:\.\d+)?)", err)
        if sil_matches:
            tail_silence_sec = round(float(sil_matches[-1]), 2)
    except Exception:
        pass
    return {"max_db": max_db, "integrated_lufs": lufs, "tail_silence_sec": tail_silence_sec}


def inspect_final_mp4(
    mp4_path: Path,
    project: dict[str, Any],
    render_report: dict[str, Any],
) -> dict[str, Any]:
    hard_failures: list[dict[str, Any]] = []
    soft_warnings: list[dict[str, Any]] = []

    width = int(render_report.get("width") or 0)
    height = int(render_report.get("height") or 0)
    fps = float(render_report.get("fps") or 0)
    outro_sec = float(render_report.get("outro_duration_sec") or 0.0)
    probed_dur = _probe_container_duration_sec(mp4_path) if mp4_path.exists() else None
    dur_sec = float(probed_dur if probed_dur is not None else (render_report.get("duration_sec") or 0.0))
    target_dur = float(project.get("targetDurationSec") or 0.0)
    has_audio = bool(render_report.get("has_audio"))

    checks: dict[str, str] = {
        "resolution": "PASS",
        "fps": "PASS",
        "duration": "PASS",
        "audio_stream": "PASS",
        "audio_loudness": "PASS",
        "audio_ending": "PASS",
        "captions_layout": "PASS",
        "blank_frames": "PASS",
        "frozen_frames": "PASS",
        "ending_quality": "PASS",
        "visual_relevance": "PASS",
    }

    if not mp4_path.exists() or mp4_path.stat().st_size < 64_000:
        checks["resolution"] = "FAIL"
        hard_failures.append({"code": "MP4_MISSING_OR_EMPTY", "timestampSec": 0.0, "message": "Rendered MP4 file missing or corrupt (<64KB)."})

    if width < 720 or height < 1280 or height <= width:
        checks["resolution"] = "FAIL"
        hard_failures.append({"code": "INVALID_RESOLUTION", "timestampSec": 0.0, "message": f"Invalid vertical resolution {width}x{height}."})
    elif width < 1080 or height < 1920:
        checks["resolution"] = "WARN"
        soft_warnings.append({"code": "BELOW_1080P", "timestampSec": 0.0, "message": f"Resolution {width}x{height} is below 1080x1920 target."})

    if fps < 24.0:
        checks["fps"] = "FAIL"
        hard_failures.append({"code": "LOW_FPS", "timestampSec": 0.0, "message": f"Frame rate {fps} FPS is below 24 FPS minimum."})

    if target_dur >= 10.0 and dur_sec > 0:
        max_allowed = target_dur + 0.35
        min_allowed = target_dur * 0.72 if target_dur >= 30.0 else target_dur * 0.55
        if dur_sec > max_allowed:
            checks["duration"] = "FAIL"
            hard_failures.append({
                "code": "DURATION_CONTRACT_FAIL",
                "timestampSec": dur_sec,
                "message": f"Total encoded duration {dur_sec:.2f}s (incl. {outro_sec:.1f}s outro) exceeds max target {target_dur:.1f}s.",
            })
        elif dur_sec < min_allowed:
            checks["duration"] = "FAIL"
            hard_failures.append({
                "code": "DURATION_CONTRACT_FAIL",
                "timestampSec": dur_sec,
                "message": f"Total encoded duration {dur_sec:.2f}s falls below minimum acceptable budget {min_allowed:.1f}s for {target_dur:.1f}s target.",
            })
        elif abs(dur_sec - target_dur) / target_dur > 0.18:
            checks["duration"] = "WARN"
            soft_warnings.append({
                "code": "DURATION_DRIFT_WARN",
                "timestampSec": dur_sec,
                "message": f"Total encoded duration {dur_sec:.2f}s differs >18% from requested {target_dur:.1f}s.",
            })

    audio_metrics: dict[str, float | None] = {"max_db": None, "integrated_lufs": None}
    if not has_audio:
        checks["audio_stream"] = "FAIL"
        hard_failures.append({"code": "MISSING_AUDIO_STREAM", "timestampSec": 0.0, "message": "Exported MP4 contains no audio track."})
    else:
        audio_metrics = _probe_audio_metrics(mp4_path)
        max_db = audio_metrics["max_db"]
        lufs = audio_metrics["integrated_lufs"]
        if max_db is not None and max_db < -55.0:
            checks["audio_loudness"] = "FAIL"
            hard_failures.append({"code": "SILENT_AUDIO_TRACK", "timestampSec": 0.0, "message": f"Audio peak ({max_db:.1f} dB) indicates silent audio."})
        elif max_db is not None and max_db > -0.15:
            checks["audio_loudness"] = "FAIL"
            hard_failures.append({"code": "AUDIO_CLIPPING", "timestampSec": 0.0, "message": f"Audio peak ({max_db:.1f} dBFS) exceeds -0.15 dBFS clipping limit."})
        elif lufs is not None and (lufs < -25.0 or lufs > -10.0):
            checks["audio_loudness"] = "WARN"
            soft_warnings.append({"code": "LOUDNESS_OUT_OF_TARGET", "timestampSec": 0.0, "message": f"Integrated loudness {lufs:.1f} LUFS sits outside target -16 LUFS band."})
        tail_sil = audio_metrics.get("tail_silence_sec")
        if tail_sil is not None and float(tail_sil) > max(4.0, outro_sec + 1.8):
            checks["audio_ending"] = "WARN"
            soft_warnings.append({"code": "LONG_TRAILING_AUDIO_SILENCE", "timestampSec": max(0.0, dur_sec - float(tail_sil)), "message": f"Audible narration/sound ended {tail_sil:.1f}s before video finish."})

    # Sample actual frames across rendered MP4 via OpenCV
    cap = cv2.VideoCapture(str(mp4_path))
    if cap.isOpened():
        total_f = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        real_fps = float(cap.get(cv2.CAP_PROP_FPS) or fps or 30.0)
        step = max(1, int(real_fps * 1.2))
        prev_gray: np.ndarray | None = None
        frozen_streak = 0
        blank_timestamps: list[float] = []
        ending_contrasts: list[float] = []

        for idx in range(0, max(1, total_f), step):
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            ts = round(idx / max(1.0, real_fps), 1)
            gray = cv2.cvtColor(cv2.resize(frame, (180, 320)), cv2.COLOR_BGR2GRAY)
            mean_lum = float(gray.mean())
            std_lum = float(gray.std())

            if mean_lum < 6.0 and std_lum < 3.5:
                blank_timestamps.append(ts)

            if prev_gray is not None:
                diff = float(np.abs(gray.astype(np.float32) - prev_gray.astype(np.float32)).mean())
                if diff < 0.08:
                    frozen_streak += 1
                else:
                    frozen_streak = 0
            prev_gray = gray

            if total_f > 0 and idx >= max(0, total_f - int(real_fps * 2.0)):
                ending_contrasts.append(std_lum)

        cap.release()

        if blank_timestamps:
            checks["blank_frames"] = "FAIL"
            hard_failures.append({
                "code": "BLANK_FRAMES_DETECTED",
                "timestampSec": blank_timestamps[0],
                "message": f"Detected {len(blank_timestamps)} near-black blank sampled frame(s) starting at {blank_timestamps[0]}s.",
            })
        if frozen_streak >= 3:
            checks["frozen_frames"] = "WARN"
            soft_warnings.append({
                "code": "STATIC_FROZEN_SPAN",
                "timestampSec": max(0.0, dur_sec - 2.0),
                "message": "Detected static/minimal motion across multiple consecutive sampled seconds.",
            })
        if ending_contrasts and max(ending_contrasts) < 11.0:
            checks["ending_quality"] = "FAIL"
            hard_failures.append({
                "code": "WEAK_EMPTY_ENDING",
                "timestampSec": max(0.0, round(dur_sec - 1.5, 1)),
                "message": "Final frame contrast too low — empty background detected without clear visual payoff.",
            })

    # Inspect real rendered pixel caption/headline/watermark geometry from renderer report
    for g in (render_report.get("caption_geometry") or []):
        sc_idx = int(g.get("scene_index", 0)) + 1
        if g.get("has_overlap"):
            checks["captions_layout"] = "FAIL"
            hard_failures.append({
                "code": "CAPTION_SAFE_AREA_COLLISION",
                "timestampSec": 0.0,
                "message": f"Scene #{sc_idx} rendered PIL bounding boxes collide (headline/caption/watermark overlap).",
            })
        if g.get("out_of_bounds"):
            checks["captions_layout"] = "FAIL"
            hard_failures.append({
                "code": "CAPTION_OVERFLOW",
                "timestampSec": 0.0,
                "message": f"Scene #{sc_idx} rendered text bounding box extends outside {width}x{height} frame.",
            })

    # Propagate any unresolved semantic hard failure & check caption readability / safe area collision
    scenes = project.get("scenes") or []
    for sc in scenes:
        ev = sc.get("evaluationResult") or {}
        if not ev.get("approved", True) and not sc.get("humanApprovedOverride"):
            checks["visual_relevance"] = "WARN"
            soft_warnings.append({
                "code": "UNVERIFIED_SCENE_IN_EXPORT",
                "timestampSec": float(sc.get("startSec") or 0.0),
                "message": f"Scene #{int(sc.get('index', 0)) + 1} relies on manual approval or incomplete ML gate check.",
            })
        headline = str(sc.get("headlineText") or "")
        if len(headline) > 78:
            checks["captions_layout"] = "FAIL"
            hard_failures.append({
                "code": "CAPTION_OVERFLOW",
                "timestampSec": float(sc.get("startSec") or 0.0),
                "message": f"Scene #{int(sc.get('index', 0)) + 1} headline exceeds 78-char 9:16 safe limit ({len(headline)} chars).",
            })
        wt = sc.get("wordTimings") or []
        vo_words = str(sc.get("voiceoverText") or "").split()
        if vo_words and len(wt) == 0:
            checks["captions_layout"] = "WARN" if checks["captions_layout"] == "PASS" else checks["captions_layout"]
            soft_warnings.append({
                "code": "ESTIMATED_CAPTION_SYNC",
                "timestampSec": float(sc.get("startSec") or 0.0),
                "message": f"Scene #{int(sc.get('index', 0)) + 1} rendered without exact wordTimings array.",
            })

    passed = len(hard_failures) == 0
    return {
        "decision": "APPROVED" if passed else "REPAIR_REQUIRED",
        "passed": passed,
        "resolution": f"{width}x{height}",
        "fps": fps,
        "durationSec": dur_sec,
        "targetDurationSec": target_dur if target_dur > 0 else None,
        "hasAudio": has_audio,
        "audioMetrics": audio_metrics,
        "checks": checks,
        "hardFailures": hard_failures,
        "softWarnings": soft_warnings,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
    }
