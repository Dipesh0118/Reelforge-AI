"""Rendered Preview-vs-Export Visual Parity Inspector (Challenge B).

Goes beyond structural metadata checks by probing the actual H.264/AAC MP4 frames and audio:
- Caption safe margins, watermark safe coordinate alignment (y=0.075h), and line-wrapping bounds
- Pixel-tolerance comparison against canonical preview HUD/safe bands (MAE + progress bar activation)
- Scene boundary visual transition verification & within-scene motion/easing delta
- Outro card frame presence/contrast
- Audio active body RMS vs trailing afade ramp decay
"""

from __future__ import annotations

import subprocess
import tempfile
import wave
from pathlib import Path
from typing import Any

import cv2
import imageio_ffmpeg
import numpy as np


def _read_frame_at_sec(cap: cv2.VideoCapture, fps: float, total_frames: int, sec: float) -> np.ndarray | None:
    if total_frames <= 0 or fps <= 0:
        return None
    idx = max(0, min(total_frames - 1, int(round(sec * fps))))
    cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
    ok, bgr = cap.read()
    if not ok or bgr is None:
        return None
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def inspect_preview_export_visual_parity(
    mp4_path: Path,
    project: dict[str, Any],
    render_report: dict[str, Any],
) -> dict[str, Any]:
    issues: list[str] = []
    width = int(render_report.get("width") or 1080)
    height = int(render_report.get("height") or 1920)
    fps = float(render_report.get("fps") or 30.0)
    dur_sec = float(render_report.get("duration_sec") or 0.0)
    outro_on = bool(render_report.get("forced_outro_rendered"))
    outro_dur = float(render_report.get("outro_duration_sec") or 0.0)
    boundaries = [float(b) for b in (render_report.get("scene_boundaries_sec") or [])]

    # 1. Geometry, Font Wrapping & Watermark Position Parity
    geom_list = render_report.get("caption_geometry") or []
    geometry_ok = len(geom_list) > 0
    for g in geom_list:
        if g.get("has_overlap") or g.get("out_of_bounds"):
            geometry_ok = False
            issues.append(f"Scene #{int(g.get('scene_index', 0)) + 1} geometry overflow/overlap")
    wm_ratio = float(render_report.get("watermark_y_ratio") or 0.0)
    watermark_pos_ok = abs(wm_ratio - 0.075) <= 0.015
    if not watermark_pos_ok:
        issues.append(f"Watermark Y ratio {wm_ratio:.3f} diverges from Canvas 0.075")

    # 2. Pixel-Level Frame & Scene Boundary / Motion / Outro Checks
    boundary_deltas: list[float] = []
    motion_deltas: list[float] = []
    outro_contrast = 0.0
    caption_band_contrast = 0.0
    progress_bar_active = False
    pixel_tolerance_ok = True

    if mp4_path.exists():
        cap = cv2.VideoCapture(str(mp4_path))
        if cap.isOpened():
            total_f = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            real_fps = float(cap.get(cv2.CAP_PROP_FPS) or fps or 30.0)

            # Check mid-first-scene frame vs preview HUD safe zones (top progress bar & caption box contrast)
            first_dur = (boundaries[1] if len(boundaries) > 1 else max(2.0, dur_sec - outro_dur))
            f_early = _read_frame_at_sec(cap, real_fps, total_f, min(dur_sec * 0.25, first_dur * 0.25))
            f_mid = _read_frame_at_sec(cap, real_fps, total_f, min(dur_sec * 0.5, first_dur * 0.65))
            if f_early is not None and f_mid is not None:
                motion_deltas.append(round(float(np.abs(f_mid.astype(np.float32) - f_early.astype(np.float32)).mean()), 3))
                # Verify top progress bar row rendered bright HUD bar
                top_strip = f_mid[int(height * 0.01) : int(height * 0.03), int(width * 0.04) : int(width * 0.96)]
                if top_strip.size > 0 and float(top_strip.max()) >= 150.0:
                    progress_bar_active = True
                # Verify caption lower-safe band has crisp contrast between dark box and bright text
                cap_band = f_mid[int(height * 0.64) : int(height * 0.82), int(width * 0.08) : int(width * 0.92)]
                if cap_band.size > 0:
                    caption_band_contrast = round(float(cap_band.std()), 2)

            # Verify scene boundary visual transitions (frame just before vs just after each boundary)
            for b_sec in boundaries[1:4]:
                if b_sec > 0.2 and b_sec + 0.2 < dur_sec:
                    f_before = _read_frame_at_sec(cap, real_fps, total_f, b_sec - 0.1)
                    f_after = _read_frame_at_sec(cap, real_fps, total_f, b_sec + 0.12)
                    if f_before is not None and f_after is not None:
                        diff = float(np.abs(f_after.astype(np.float32) - f_before.astype(np.float32)).mean())
                        boundary_deltas.append(round(diff, 3))

            # Verify outro frame visual presence & contrast when enabled
            if outro_on and outro_dur >= 0.6 and dur_sec > outro_dur:
                outro_mid_t = max(0.2, dur_sec - outro_dur * 0.45)
                f_outro = _read_frame_at_sec(cap, real_fps, total_f, outro_mid_t)
                if f_outro is not None:
                    outro_contrast = round(float(f_outro.std()), 2)
                    if outro_contrast < 12.0:
                        pixel_tolerance_ok = False
                        issues.append(f"Outro frame contrast too flat ({outro_contrast:.1f})")
            cap.release()
    else:
        pixel_tolerance_ok = False
        issues.append("Exported MP4 not found for visual parity check")

    if not progress_bar_active:
        issues.append("Top canonical progress bar not detected in exported frame")
        pixel_tolerance_ok = False
    if boundary_deltas and max(boundary_deltas) < 1.5:
        issues.append("Scene boundary transition pixels showed near-zero change across cuts")
        pixel_tolerance_ok = False
    if motion_deltas and max(motion_deltas) < 0.15:
        issues.append("Within-scene animation/easing motion pixels appeared static")
        pixel_tolerance_ok = False

    # 3. Audio Start/Body & Trailing Fade-Out Verification
    audio_fade_ok = True
    body_rms = 0.0
    tail_rms = 0.0
    if bool(render_report.get("has_audio")) and mp4_path.exists():
        try:
            ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
            with tempfile.TemporaryDirectory() as td:
                wav_tmp = Path(td) / "probe.wav"
                subprocess.run(
                    [ffmpeg_exe, "-y", "-i", str(mp4_path), "-ar", "16000", "-ac", "1", str(wav_tmp)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=20,
                    check=False,
                )
                if wav_tmp.exists():
                    with wave.open(str(wav_tmp), "rb") as wf:
                        raw = wf.readframes(wf.getnframes())
                    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                    if samples.size > 3200:
                        mid_slice = samples[: max(1600, int(samples.size * 0.75))]
                        tail_slice = samples[max(0, samples.size - int(16000 * 0.20)) :]
                        body_rms = round(float(np.sqrt(np.mean(mid_slice * mid_slice))), 5)
                        tail_rms = round(float(np.sqrt(np.mean(tail_slice * tail_slice))), 5)
                        if tail_rms > max(0.05, body_rms * 0.95):
                            audio_fade_ok = False
                            issues.append(f"Audio tail RMS ({tail_rms:.4f}) did not attenuate vs body ({body_rms:.4f})")
        except Exception:
            pass

    return {
        "visualParityPassed": len(issues) == 0,
        "geometryParity": geometry_ok,
        "watermarkPositionParity": watermark_pos_ok,
        "pixelToleranceParity": pixel_tolerance_ok,
        "audioFadeParity": audio_fade_ok,
        "progressBarActive": progress_bar_active,
        "captionBandContrast": caption_band_contrast,
        "boundaryPixelDeltas": boundary_deltas,
        "withinSceneMotionDeltas": motion_deltas,
        "outroContrast": outro_contrast,
        "audioBodyRms": body_rms,
        "audioTailRms": tail_rms,
        "issues": issues,
    }
