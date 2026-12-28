"""Production 1080x1920 @ 30 FPS H.264/AAC MP4 Renderer + Sub-Beat Cuts + Music/SFX + Temporal Verification.

Consumes the canonical timeline / scenes so browser preview and exported MP4 share
sub-beat timing, rich procedural diagrams, kinetic typography, word-highlighted captions,
music bed ducking, and transition SFX.
"""

from __future__ import annotations

import math
import os
import re
import subprocess
import tempfile
import textwrap
import threading
import wave
from pathlib import Path
from typing import Any

import cv2
import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from decision_engine.asset_inspector import extract_video_keyframe_stats
from decision_engine.resource_guard import ffmpeg_slot

_RENDER_LOCK = threading.Lock()
_ACTIVE_RENDER_PROCS: dict[str, set[subprocess.Popen[Any]]] = {}
_CANCELLED_RENDER_IDS: set[str] = set()

AUDIO_MIX_CONFIG: dict[str, float] = {
    "max_atempo": 1.14,
    "min_atempo": 0.88,
    "sidechain_threshold": 0.025,
    "sidechain_ratio": 6.0,
    "sidechain_attack_ms": 60.0,
    "sidechain_release_ms": 420.0,
    "target_lufs": -16.0,
    "fade_out_sec": 0.55,
}


def _probe_audio_duration(audio_path: Path) -> float | None:
    """Measure actual WAV/audio duration without trusting metadata alone."""
    try:
        if audio_path.suffix.lower() == ".wav":
            with wave.open(str(audio_path), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                if rate > 0:
                    return round(frames / float(rate), 3)
    except Exception:
        pass
    return None


class RenderCancelledError(RuntimeError):
    """Raised cleanly when a render job is cancelled mid-flight."""


def _is_render_cancelled(target_id: str) -> bool:
    with _RENDER_LOCK:
        return target_id in _CANCELLED_RENDER_IDS


def _run_tracked_ffmpeg(target_id: str, cmd: list[str], *, check: bool = True) -> int:
    if _is_render_cancelled(target_id):
        raise RenderCancelledError(f"Render {target_id} cancelled before ffmpeg invocation.")
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with _RENDER_LOCK:
        procs = _ACTIVE_RENDER_PROCS.setdefault(target_id, set())
        procs.add(proc)
    try:
        rc = proc.wait()
        if _is_render_cancelled(target_id):
            raise RenderCancelledError(f"Render {target_id} cancelled during ffmpeg.")
        if check and rc != 0:
            raise subprocess.CalledProcessError(rc, cmd)
        return rc
    finally:
        with _RENDER_LOCK:
            procs = _ACTIVE_RENDER_PROCS.get(target_id)
            if procs:
                procs.discard(proc)
                if not procs:
                    _ACTIVE_RENDER_PROCS.pop(target_id, None)


def cancel_render_processes(target_id: str) -> int:
    """Cooperatively terminates (and escalates SIGKILL if stuck) active FFmpeg subprocesses for a project/job ID."""
    with _RENDER_LOCK:
        _CANCELLED_RENDER_IDS.add(target_id)
        procs = list(_ACTIVE_RENDER_PROCS.get(target_id, set()))
    killed = 0
    for proc in procs:
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                killed += 1
        except Exception:
            pass
    return killed


def _read_live_env_branding(base_dir: Path, project: dict[str, Any]) -> dict[str, Any]:
    """Reads BRAND_COPYRIGHT_NAME, BRAND_INSTAGRAM_HANDLE, ENABLE_FORCED_OUTRO live from .env.local so changes take effect immediately."""
    env_vals: dict[str, str] = {}
    for env_path in (base_dir.parent / ".env.local", base_dir.parent / ".env", base_dir / ".env"):
        if not env_path.exists():
            continue
        try:
            for raw_line in env_path.read_text("utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in env_vals:
                    env_vals[k] = v
        except Exception:
            continue

    fallback = project.get("envBranding") or {}
    raw_copy = (
        env_vals.get("BRAND_COPYRIGHT_NAME")
        or os.environ.get("BRAND_COPYRIGHT_NAME")
        or str(fallback.get("copyrightName") or "ReelForge Studio")
    ).strip()
    copyright_label = raw_copy if raw_copy.startswith("©") else f"© {raw_copy}"

    raw_ig = (
        env_vals.get("BRAND_INSTAGRAM_HANDLE")
        or os.environ.get("BRAND_INSTAGRAM_HANDLE")
        or str(fallback.get("instagramHandle") or "@reelforge.ai")
    ).strip()
    ig_handle = (raw_ig if raw_ig.startswith("@") else f"@{raw_ig}") if raw_ig else "@reelforge.ai"

    raw_switch = (
        env_vals.get("ENABLE_FORCED_OUTRO")
        or os.environ.get("ENABLE_FORCED_OUTRO")
        or str(fallback.get("forcedOutroEnabled", "true"))
    ).strip().lower()
    ending_strategy = str((project.get("brandProfile") or {}).get("endingStrategy") or "branded_card").lower()
    forced_outro_enabled = raw_switch not in ("false", "0", "no", "off")
    if ending_strategy == "narrative_payoff" and "ENABLE_FORCED_OUTRO" not in env_vals:
        forced_outro_enabled = False
    outro_sec = 2.0 if ending_strategy == "direct_cta" else (2.4 if forced_outro_enabled else 0.0)
    return {
        "copyright_label": copyright_label,
        "instagram_handle": ig_handle,
        "forced_outro_enabled": forced_outro_enabled,
        "ending_strategy": ending_strategy,
        "outro_duration_sec": outro_sec,
    }


def _load_font(size: int) -> ImageFont.ImageFont | ImageFont.FreeTypeFont:
    for candidate in (
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ):
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def _resolve_public_path(base_dir: Path, maybe_url: str | None) -> Path | None:
    if not maybe_url:
        return None
    clean = maybe_url.split("?")[0].lstrip("/")
    if clean.startswith("api/media/"):
        sub = clean[len("api/media/"):]
        for cand in (base_dir.parent / "data" / "private_media" / sub, base_dir.parent / "public" / "generated" / sub):
            if cand.exists() and cand.is_file():
                return cand
    if clean.startswith("generated/"):
        sub = clean[len("generated/"):]
        priv = base_dir.parent / "data" / "private_media" / sub
        if priv.exists() and priv.is_file():
            return priv
    for root in (base_dir.parent / "public", base_dir):
        cand = root / clean
        if cand.exists() and cand.is_file():
            return cand
    p = Path(maybe_url)
    return p if p.exists() and p.is_file() else None


def _fit_cover(img: Image.Image, target_w: int, target_h: int) -> Image.Image:
    src_w, src_h = img.size
    scale = max(target_w / max(1, src_w), target_h / max(1, src_h))
    nw, nh = int(src_w * scale), int(src_h * scale)
    resized = img.resize((max(1, nw), max(1, nh)), Image.Resampling.BILINEAR)
    left = max(0, (nw - target_w) // 2)
    top = max(0, (nh - target_h) // 2)
    return resized.crop((left, top, left + target_w, top + target_h))


def _draw_procedural_explainer_backdrop(
    width: int,
    height: int,
    *,
    keywords: str,
    headline: str,
    motif: str,
    beat_type: str,
    end_screen: str,
) -> np.ndarray:
    """Renders structured procedural graphics (cards, neural nodes, CTA badge) instead of empty gradients."""
    bw, bh = int(width * 1.10), int(height * 1.10)
    grad = np.zeros((bh, bw, 3), dtype=np.uint8)
    y_ratio = np.linspace(0.0, 1.0, bh)[:, None, None]
    if beat_type == "cta":
        c_top = np.array([24, 34, 82], dtype=np.float32)
        c_bot = np.array([12, 16, 42], dtype=np.float32)
    elif "neural" in motif or "eye" in motif:
        c_top = np.array([16, 52, 92], dtype=np.float32)
        c_bot = np.array([10, 18, 36], dtype=np.float32)
    else:
        c_top = np.array([20, 44, 84], dtype=np.float32)
        c_bot = np.array([11, 20, 40], dtype=np.float32)
    grad[:] = (c_top * (1.0 - y_ratio) + c_bot * y_ratio).astype(np.uint8)

    pil = Image.fromarray(grad, mode="RGB")
    draw = ImageDraw.Draw(pil, "RGBA")
    cx, cy = bw // 2, int(bh * 0.46)

    # Subtle glowing backdrop rings + tech grid
    for r, alpha in ((340, 22), (240, 36), (150, 52)):
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(56, 189, 248, alpha), width=3)
    for gx in range(80, bw, 120):
        draw.line([(gx, 0), (gx, bh)], fill=(148, 163, 184, 14), width=1)
    for gy in range(80, bh, 120):
        draw.line([(0, gy), (bw, gy)], fill=(148, 163, 184, 14), width=1)

    font_card_title = _load_font(42)
    font_card_sub = _load_font(30)
    font_tag = _load_font(26)

    # Central focal visual card so every procedural scene or CTA ending carries strong visual hierarchy
    card_w, card_h = int(bw * 0.78), int(bh * 0.34)
    x0, y0 = cx - card_w // 2, cy - card_h // 2
    x1, y1 = cx + card_w // 2, cy + card_h // 2
    draw.rounded_rectangle(
        [x0, y0, x1, y1],
        radius=34,
        fill=(15, 23, 42, 220),
        outline=(56, 189, 248, 180) if beat_type != "cta" else (250, 204, 21, 220),
        width=4,
    )

    if "neural" in motif or "brain" in keywords.lower():
        # Draw illuminated connected node constellation inside card
        pts = [
            (cx - 190, cy - 70),
            (cx - 60, cy - 120),
            (cx + 95, cy - 85),
            (cx + 200, cy + 15),
            (cx - 120, cy + 75),
            (cx + 35, cy + 90),
        ]
        for i in range(len(pts)):
            for j in range(i + 1, len(pts)):
                draw.line([pts[i], pts[j]], fill=(56, 189, 248, 95), width=3)
        for px, py in pts:
            draw.ellipse([px - 18, py - 18, px + 18, py + 18], fill=(250, 204, 21, 235), outline=(255, 255, 255, 200), width=2)
    else:
        # Draw clean animated-style UI schema / dashboard bars
        for row_i, frac in enumerate((0.86, 0.68, 0.92)):
            ry = y0 + 55 + row_i * 68
            draw.rounded_rectangle([x0 + 48, ry, x1 - 48, ry + 42], radius=12, fill=(30, 41, 59, 220))
            bar_end = x0 + 48 + int((card_w - 96) * frac)
            col = (56, 189, 248, 220) if row_i != 1 else (250, 204, 21, 220)
            draw.rounded_rectangle([x0 + 48, ry, bar_end, ry + 42], radius=12, fill=col)

    label_text = (end_screen or headline or keywords or "KEY TAKEAWAY").upper()[:44]
    wrapped = textwrap.wrap(label_text, width=22)[:2]
    ty = y1 + 44
    for ln in wrapped:
        draw.text((cx, ty), ln, fill=(255, 255, 255, 245), font=font_card_title, anchor="mm", stroke_width=2, stroke_fill=(10, 14, 24))
        ty += 48

    if beat_type == "cta" and end_screen:
        pill_text = end_screen.upper()[:36]
        draw.rounded_rectangle(
            [cx - 320, ty + 14, cx + 320, ty + 82],
            radius=32,
            fill=(250, 204, 21, 245),
        )
        draw.text((cx, ty + 48), pill_text, fill=(15, 23, 42, 255), font=font_card_sub, anchor="mm")
    elif keywords:
        draw.text((cx, y0 - 30), keywords.upper()[:34], fill=(125, 211, 252, 220), font=font_tag, anchor="mm")

    return np.array(pil, dtype=np.uint8)


def _draw_copyright_watermark(
    frame_rgb: np.ndarray,
    copyright_label: str,
    width: int,
    height: int,
    font_copy: Any,
) -> np.ndarray:
    """Renders subtle translucent copyright watermark along upper-right safe margin matching Canvas preview (y = 0.075h)."""
    if not copyright_label:
        return frame_rgb
    pil_im = Image.fromarray(frame_rgb).convert("RGBA")
    overlay = Image.new("RGBA", pil_im.size, (0, 0, 0, 0))
    odraw = ImageDraw.Draw(overlay, "RGBA")
    x = max(24, width - 34)
    y = int(height * 0.075)
    odraw.text(
        (x, y),
        copyright_label,
        fill=(255, 255, 255, 118),
        font=font_copy,
        anchor="rm",
        stroke_width=2,
        stroke_fill=(0, 0, 0, 125),
    )
    composed = Image.alpha_composite(pil_im, overlay).convert("RGB")
    return np.array(composed, dtype=np.uint8)


def _draw_instagram_icon(im_rgba: Image.Image, cx: int, cy: int, size: int) -> None:
    """Draws a crisp Instagram gradient camera logo icon onto an RGBA Pillow canvas."""
    half = size // 2
    x0, y0, x1, y1 = cx - half, cy - half, cx + half, cy + half
    grad = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    g_arr = np.zeros((size, size, 4), dtype=np.uint8)
    for yy in range(size):
        for xx in range(size):
            t = ((size - 1 - yy) + xx) / max(1.0, 2.0 * (size - 1))
            if t < 0.38:
                u = t / 0.38
                r, g, b = int(245 + (221 - 245) * u), int(133 + (42 - 133) * u), int(41 + (123 - 41) * u)
            elif t < 0.72:
                u = (t - 0.38) / 0.34
                r, g, b = int(221 + (129 - 221) * u), int(42 + (52 - 42) * u), int(123 + (175 - 123) * u)
            else:
                u = (t - 0.72) / 0.28
                r, g, b = int(129 + (81 - 129) * u), int(52 + (91 - 52) * u), int(175 + (212 - 175) * u)
            g_arr[yy, xx] = [r, g, b, 255]
    grad = Image.fromarray(g_arr, mode="RGBA")
    mask = Image.new("L", (size, size), 0)
    mdraw = ImageDraw.Draw(mask)
    mdraw.rounded_rectangle([0, 0, size - 1, size - 1], radius=max(8, int(size * 0.26)), fill=255)
    im_rgba.paste(grad, (x0, y0), mask)

    draw = ImageDraw.Draw(im_rgba, "RGBA")
    pad = int(size * 0.17)
    lw = max(3, int(size * 0.085))
    draw.rounded_rectangle(
        [x0 + pad, y0 + pad, x1 - pad, y1 - pad],
        radius=max(6, int(size * 0.18)),
        outline=(255, 255, 255, 250),
        width=lw,
    )
    lr = int(size * 0.17)
    draw.ellipse([cx - lr, cy - lr, cx + lr, cy + lr], outline=(255, 255, 255, 250), width=lw)
    dot_r = max(3, int(size * 0.048))
    dot_x, dot_y = cx + int(size * 0.19), cy - int(size * 0.19)
    draw.ellipse([dot_x - dot_r, dot_y - dot_r, dot_x + dot_r, dot_y + dot_r], fill=(255, 255, 255, 255))


def _draw_forced_outro_frame(
    width: int,
    height: int,
    *,
    prog: float,
    total_scenes: int,
    instagram_handle: str,
    copyright_label: str,
    font_head: Any,
    font_cap: Any,
    font_badge: Any,
    font_copy: Any,
) -> np.ndarray:
    """Renders the branded 'Thank You for Watching • Like & Follow + Instagram Logo + Handle' final card."""
    grad = np.zeros((height, width, 3), dtype=np.uint8)
    y_ratio = np.linspace(0.0, 1.0, height)[:, None, None]
    c_top = np.array([11, 17, 36], dtype=np.float32)
    c_mid = np.array([23, 24, 60], dtype=np.float32)
    c_bot = np.array([9, 10, 22], dtype=np.float32)
    upper = y_ratio < 0.5
    grad[:] = np.where(
        upper,
        c_top * (1.0 - y_ratio * 2.0) + c_mid * (y_ratio * 2.0),
        c_mid * (1.0 - (y_ratio - 0.5) * 2.0) + c_bot * ((y_ratio - 0.5) * 2.0),
    ).astype(np.uint8)

    pil_im = Image.fromarray(grad, mode="RGB").convert("RGBA")
    draw = ImageDraw.Draw(pil_im, "RGBA")

    # Top full progress bars
    pad_x = 36
    gap = 10
    bar_w = (width - pad_x * 2 - gap * max(0, total_scenes - 1)) / max(1, total_scenes)
    for idx in range(total_scenes):
        x0 = pad_x + idx * (bar_w + gap)
        draw.rounded_rectangle([x0, 28, x0 + bar_w, 38], radius=4, fill=(255, 255, 255, 255))

    cx, cy = width // 2, int(height * 0.46)
    for r, col in ((360, (221, 42, 123, 35)), (260, (56, 189, 248, 45))):
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=col, width=4)

    font_big = _load_font(68)
    draw.text((cx, cy - 220), "THANK YOU", fill=(255, 255, 255, 255), font=font_big, anchor="mm")
    draw.text((cx, cy - 140), "FOR WATCHING", fill=(56, 189, 248, 255), font=font_big, anchor="mm")

    # Like & Follow pill
    draw.rounded_rectangle([cx - 230, cy - 66, cx + 230, cy + 16], radius=41, fill=(250, 204, 21, 250))
    draw.text((cx, cy - 25), "LIKE & FOLLOW", fill=(15, 23, 42, 255), font=font_badge, anchor="mm")

    # Instagram card with gradient logo + dynamic page handle
    handle = instagram_handle or "@reelforge.ai"
    card_w = min(width - 100, max(540, len(handle) * 32 + 220))
    card_y0, card_y1 = cy + 68, cy + 216
    draw.rounded_rectangle(
        [cx - card_w // 2, card_y0, cx + card_w // 2, card_y1],
        radius=34,
        fill=(15, 23, 42, 230),
        outline=(255, 255, 255, 80),
        width=3,
    )
    icon_sz = 84
    icon_cx = (cx - card_w // 2) + 84
    icon_cy = (card_y0 + card_y1) // 2
    _draw_instagram_icon(pil_im, icon_cx, icon_cy, icon_sz)

    draw = ImageDraw.Draw(pil_im, "RGBA")
    draw.text((icon_cx + 68, icon_cy), handle, fill=(255, 255, 255, 255), font=font_cap, anchor="lm")

    # Subtle bottom copyright line + subtle corner watermark
    draw.text((cx, height - 150), copyright_label, fill=(203, 213, 225, int(140 + 80 * prog)), font=font_copy, anchor="mm")
    rgb_arr = np.array(pil_im.convert("RGB"), dtype=np.uint8)
    return _draw_copyright_watermark(rgb_arr, copyright_label, width, height, font_copy)


def _ease_out_cubic(t: float) -> float:
    x = max(0.0, min(1.0, t))
    return 1.0 - pow(1.0 - x, 3)


def _prepare_visual_backdrop(
    base_dir: Path,
    *,
    image_url: str | None,
    keywords: str,
    headline: str,
    motif: str,
    beat_type: str,
    end_screen: str,
    width: int,
    height: int,
    image_fit_mode: str = "cover",
) -> np.ndarray:
    img_path = _resolve_public_path(base_dir, image_url)
    if img_path is not None:
        try:
            with Image.open(img_path) as im:
                rgb = im.convert("RGB")
                bw, bh = int(width * 1.12), int(height * 1.12)
                if image_fit_mode == "contain_ambient":
                    bg = _fit_cover(rgb, bw, bh)
                    from PIL import ImageFilter
                    bg = bg.filter(ImageFilter.GaussianBlur(radius=18))
                    src_w, src_h = rgb.size
                    box_w, box_h = int(bw * 0.94), int(bh * 0.64)
                    scale = min(box_w / max(1, src_w), box_h / max(1, src_h))
                    fg_w, fg_h = max(1, int(src_w * scale)), max(1, int(src_h * scale))
                    fg = rgb.resize((fg_w, fg_h), Image.Resampling.BILINEAR)
                    bg.paste(fg, ((bw - fg_w) // 2, int(bh * 0.17) + (box_h - fg_h) // 2))
                    return np.array(bg, dtype=np.uint8)
                canvas = _fit_cover(rgb, bw, bh)
                return np.array(canvas, dtype=np.uint8)
        except Exception:
            pass

    return _draw_procedural_explainer_backdrop(
        width,
        height,
        keywords=keywords,
        headline=headline,
        motif=motif,
        beat_type=beat_type,
        end_screen=end_screen,
    )


def _render_motion_crop(
    backdrop: np.ndarray,
    anim: str,
    prog: float,
    width: int,
    height: int,
    *,
    local_t: float = 0.0,
    scene_idx: int = 0,
    transition_in: str = "none",
) -> np.ndarray:
    bh, bw = backdrop.shape[:2]
    p = max(0.0, min(1.0, prog))
    eased = _ease_out_cubic(p)

    tx = 0.0
    ty = 0.0
    zoom = 1.02 + 0.08 * p

    if "pan_right" in anim:
        pan_frac = 0.2 + 0.6 * p
        dx_base = (bw - width) * pan_frac
        dy_base = (bh - height) * 0.5
        zoom = 1.06
        tx = dx_base - (bw - width) * 0.5
        ty = dy_base - (bh - height) * 0.5
    elif "pan_left" in anim:
        pan_frac = 0.8 - 0.6 * p
        dx_base = (bw - width) * pan_frac
        zoom = 1.06
        tx = dx_base - (bw - width) * 0.5
    elif anim == "whip_zoom_punch":
        enter = _ease_out_cubic(min(1.0, local_t / 0.45))
        zoom = 1.12 - enter * 0.06 + p * 0.04
    elif anim == "floating_3d_tilt":
        zoom = 1.04 + p * 0.06
        ty = math.sin(p * math.pi) * -12.0
    elif anim == "cinematic_push":
        zoom = 1.01 + eased * 0.09
    elif anim == "ken_burns_zoom":
        zoom = 1.02 + p * 0.09
        ty = -p * 12.0
    elif anim == "glitch_pulse":
        zoom = 1.02 + p * 0.08

    # Smooth scene boundary entry transition matching canvas-renderer.ts
    if local_t < 0.25 and scene_idx > 0:
        tr = _ease_out_cubic(local_t / 0.25)
        if transition_in == "slide_up":
            ty += (1.0 - tr) * 32.0
        elif transition_in == "whip_cut":
            tx += (1.0 - tr) * 36.0
        elif transition_in == "zoom_through":
            zoom *= 1.12 - tr * 0.12

    zw = max(64, min(bw, int(bw / max(1.0, zoom))))
    zh = max(64, min(bh, int(bh / max(1.0, zoom))))
    x0 = int(max(0, min(bw - zw, (bw - zw) * 0.5 + tx)))
    y0 = int(max(0, min(bh - zh, (bh - zh) * 0.5 + ty)))
    frame = cv2.resize(backdrop[y0 : y0 + zh, x0 : x0 + zw], (width, height), interpolation=cv2.INTER_LINEAR)

    if local_t < 0.14 and transition_in == "flash_fade" and scene_idx > 0:
        white_alpha = (1.0 - local_t / 0.14) * 0.42
        white = np.full_like(frame, 255)
        frame = cv2.addWeighted(frame, 1.0 - white_alpha, white, white_alpha, 0.0)
    return frame


def _layout_wrapped_text_to_width(
    draw: ImageDraw.ImageDraw,
    text: str,
    *,
    max_width_px: int,
    base_font_size: int,
    min_font_size: int = 18,
    max_lines: int = 3,
    wrap_chars: int = 22,
) -> tuple[list[str], Any, int]:
    """Shared layout helper so drawing & geometry measurement wrap and shrink-to-fit identically at any resolution."""
    clean = " ".join(text.split())
    if not clean:
        f = _load_font(base_font_size)
        return ([], f, base_font_size)

    size = max(min_font_size, base_font_size)
    while size >= min_font_size:
        fnt = _load_font(size)
        words = clean.split()
        lines: list[str] = []
        cur = ""
        for w in words:
            cand = f"{cur} {w}".strip()
            bb = draw.textbbox((0, 0), cand, font=fnt)
            if (bb[2] - bb[0]) > max_width_px and cur:
                lines.append(cur)
                cur = w
            else:
                cur = cand
        if cur:
            lines.append(cur)
        if not lines:
            lines = textwrap.wrap(clean, width=wrap_chars)[:max_lines]

        widest = max((draw.textbbox((0, 0), ln, font=fnt)[2] - draw.textbbox((0, 0), ln, font=fnt)[0]) for ln in lines)
        if len(lines) <= max_lines and widest <= max_width_px:
            return (lines, fnt, size)
        size -= 3

    fnt = _load_font(min_font_size)
    fallback_lines = textwrap.wrap(clean, width=max(12, wrap_chars))[:max_lines]
    return (fallback_lines, fnt, min_font_size)


def _clean_viewer_headline(headline: str) -> str:
    cleaned = re.sub(
        r"^\s*(?:\d{1,2}\s*[•.\-:]\s*)?(?:HOOK|BUILD|PROOF|REVEAL|TWIST|CTA|SCENE\s*\d+)\s*[•:\-]*\s*",
        "",
        headline,
        flags=re.I,
    ).strip()
    return cleaned or headline


def _draw_captions_and_hud(
    frame_rgb: np.ndarray,
    *,
    width: int,
    height: int,
    scene_idx: int,
    total_scenes: int,
    scene_progress: float,
    headline: str,
    beat_type: str,
    end_screen_text: str,
    voiceover: str,
    local_time: float,
    word_timings: list[dict[str, Any]],
    scene_start: float,
    font_head: Any,
    font_cap: Any,
    font_badge: Any,
    caption_position: str = "lower_safe",
    caption_size: str = "large",
) -> np.ndarray:
    pil_im = Image.fromarray(frame_rgb)
    draw = ImageDraw.Draw(pil_im, "RGBA")
    res_scale = width / 1080.0

    # Top and bottom contrast bands sized proportionally for 9:16 safe zones
    top_band_h = int(height * 0.14)
    bot_band_y = int(height * 0.72)
    draw.rectangle([0, 0, width, top_band_h], fill=(8, 12, 22, 155))
    draw.rectangle([0, bot_band_y, width, height], fill=(8, 12, 22, 175))

    # Top story progress bars
    pad_x = max(20, int(36 * res_scale))
    gap = max(6, int(10 * res_scale))
    bar_w = (width - pad_x * 2 - gap * max(0, total_scenes - 1)) / max(1, total_scenes)
    for idx in range(total_scenes):
        x0 = pad_x + idx * (bar_w + gap)
        x1 = x0 + bar_w
        draw.rounded_rectangle([x0, int(24 * res_scale), x1, int(34 * res_scale)], radius=4, fill=(255, 255, 255, 75))
        fill_frac = 1.0 if idx < scene_idx else (scene_progress if idx == scene_idx else 0.0)
        if fill_frac > 0:
            draw.rounded_rectangle([x0, int(24 * res_scale), x0 + bar_w * fill_frac, int(34 * res_scale)], radius=4, fill=(56, 189, 248, 245))

    # Clean top headline matching Canvas preview (`h * 0.13`, wrapped <= 3 lines inside 0.84*w)
    if headline:
        clean_headline = _clean_viewer_headline(headline).upper()
        base_head_sz = max(22, int(46 * res_scale))
        head_lines, fitted_head_font, fitted_head_sz = _layout_wrapped_text_to_width(
            draw,
            clean_headline,
            max_width_px=int(width * 0.84),
            base_font_size=base_head_sz,
            min_font_size=18,
            max_lines=3,
            wrap_chars=24,
        )
        y_h = max(int(height * 0.13), int(height * 0.095) + fitted_head_sz // 2)
        line_step = max(24, int(fitted_head_sz * 1.18))
        for line in head_lines:
            draw.text((width // 2, y_h), line, fill=(255, 255, 255, 255), font=fitted_head_font, anchor="mm", stroke_width=3, stroke_fill=(0, 0, 0))
            y_h += line_step

    # Synchronized 4-word chunk captions aligned with canvas-renderer.ts (2 lines max inside safe width)
    words = [w for w in voiceover.split() if w]
    active_word_idx = 0
    if word_timings:
        abs_t = scene_start + local_time
        for wi, wt in enumerate(word_timings):
            if float(wt.get("startSec", 0.0)) <= abs_t <= float(wt.get("endSec", 9999.0)):
                active_word_idx = wi
                break
            if float(wt.get("endSec", 0.0)) < abs_t:
                active_word_idx = wi
    elif words:
        active_word_idx = min(len(words) - 1, int(scene_progress * len(words)))

    if words:
        chunk_start = (active_word_idx // 4) * 4
        chunk = words[chunk_start : chunk_start + 4]
        center_y = int(height * 0.56) if caption_position == "center_punch" else int(height * 0.72)
        cta_guard_y = height - int(420 * (height / 1920.0))
        if beat_type == "cta" and end_screen_text and center_y > cta_guard_y:
            center_y = cta_guard_y
        base_cap_sz = max(20, int((48 if caption_size == "large" else 40) * res_scale))
        lines, cap_font_used, cap_sz = _layout_wrapped_text_to_width(
            draw,
            " ".join(chunk).upper(),
            max_width_px=int(width * 0.80),
            base_font_size=base_cap_sz,
            min_font_size=18,
            max_lines=2,
            wrap_chars=20,
        )
        line_gap = max(26, int(cap_sz * 1.3))
        box_h = max(int(110 * res_scale), len(lines) * line_gap + int(42 * res_scale))
        cap_box_top = max(int(height * 0.28), min(height - int(220 * (height / 1920.0)), center_y - box_h // 2))
        cap_box_bot = cap_box_top + box_h
        margin_x = int(width * 0.07)
        draw.rounded_rectangle(
            [margin_x, cap_box_top, width - margin_x, cap_box_bot],
            radius=max(14, int(24 * res_scale)),
            fill=(15, 23, 42, 218),
            outline=(56, 189, 248, 150),
            width=3,
        )
        yc = cap_box_top + (box_h - (len(lines) - 1) * line_gap) // 2
        local_active = active_word_idx - chunk_start
        rendered_word_pos = 0
        for line in lines:
            line_words = line.split()
            line_str = " ".join(line_words)
            has_active = rendered_word_pos <= local_active < rendered_word_pos + len(line_words)
            fill_col = (250, 204, 21, 255) if has_active else (248, 250, 252, 255)
            draw.text((width // 2, yc), line_str, fill=fill_col, font=cap_font_used, anchor="mm", stroke_width=3, stroke_fill=(0, 0, 0))
            yc += line_gap
            rendered_word_pos += len(line_words)

    if beat_type == "cta" and end_screen_text:
        pill_top = height - int(195 * (height / 1920.0))
        pill_bot = height - int(115 * (height / 1920.0))
        pill_mx = int(140 * res_scale)
        draw.rounded_rectangle([pill_mx, pill_top, width - pill_mx, pill_bot], radius=max(14, int(24 * res_scale)), fill=(250, 204, 21, 245))
        draw.text((width // 2, (pill_top + pill_bot) // 2), end_screen_text.upper()[:34], fill=(15, 23, 42, 255), font=font_badge, anchor="mm")

    return np.array(pil_im, dtype=np.uint8)


def _measure_scene_caption_geometry(
    *,
    width: int,
    height: int,
    headline: str,
    voiceover: str,
    beat_type: str,
    end_screen_text: str,
    copyright_label: str,
    font_head: Any,
    font_cap: Any,
    font_copy: Any,
    caption_position: str = "lower_safe",
) -> dict[str, Any]:
    """Computes real PIL text bounding boxes for rendered headline, caption container, and copyright watermark."""
    tmp = Image.new("RGB", (width, height), (0, 0, 0))
    draw = ImageDraw.Draw(tmp)
    res_scale = width / 1080.0
    head_box: list[int] | None = None
    if headline:
        clean_h = _clean_viewer_headline(headline).upper()
        base_head_sz = max(22, int(46 * res_scale))
        head_lines, fitted_head_font, fitted_head_sz = _layout_wrapped_text_to_width(
            draw,
            clean_h,
            max_width_px=int(width * 0.84),
            base_font_size=base_head_sz,
            min_font_size=18,
            max_lines=3,
            wrap_chars=24,
        )
        y_h = max(int(height * 0.13), int(height * 0.095) + fitted_head_sz // 2)
        line_step = max(24, int(fitted_head_sz * 1.18))
        boxes = [draw.textbbox((width // 2, y_h + idx * line_step), ln, font=fitted_head_font, anchor="mm") for idx, ln in enumerate(head_lines)]
        if boxes:
            head_box = [min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)]

    center_y = int(height * 0.56) if caption_position == "center_punch" else int(height * 0.72)
    cta_guard_y = height - int(420 * (height / 1920.0))
    if beat_type == "cta" and end_screen_text and center_y > cta_guard_y:
        center_y = cta_guard_y
    box_h = int(158 * res_scale)
    cap_top = max(int(height * 0.28), min(height - int(220 * (height / 1920.0)), center_y - box_h // 2))
    cap_bot = cap_top + box_h
    margin_x = int(width * 0.07)
    cap_box = [margin_x, cap_top, width - margin_x, cap_bot] if voiceover.strip() else None

    wm_box: list[int] | None = None
    if copyright_label:
        wb = draw.textbbox((max(24, width - 34), int(height * 0.075)), copyright_label, font=font_copy, anchor="rm")
        wm_box = [int(wb[0]), int(wb[1]), int(wb[2]), int(wb[3])]

    def _overlaps(a: list[int] | None, b: list[int] | None) -> bool:
        if not a or not b:
            return False
        return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])

    out_of_bounds = any(
        bx is not None and (bx[0] < 0 or bx[1] < 0 or bx[2] > width or bx[3] > height)
        for bx in (head_box, cap_box, wm_box)
    )
    has_overlap = _overlaps(head_box, wm_box) or _overlaps(head_box, cap_box) or _overlaps(cap_box, wm_box)
    return {
        "headline_bbox": head_box,
        "caption_bbox": cap_box,
        "watermark_bbox": wm_box,
        "out_of_bounds": out_of_bounds,
        "has_overlap": has_overlap,
    }


def _synthesize_music_and_sfx_wav(
    out_wav: Path,
    duration_sec: float,
    music_mood: str,
    sfx_events: list[tuple[float, str]],
    sample_rate: int = 44100,
) -> None:
    """Generates subtle ducked background music bed + transition SFX chimes into a stereo WAV."""
    total_samples = max(1, int(round(duration_sec * sample_rate)))
    t = np.arange(total_samples, dtype=np.float32) / float(sample_rate)
    bed = np.zeros(total_samples, dtype=np.float32)

    if music_mood != "none":
        roots = [110.0, 130.81, 146.83] if "suspense" in music_mood else [130.81, 164.81, 196.0]
        for idx, f0 in enumerate(roots):
            gate = 0.5 + 0.5 * np.sin(2.0 * math.pi * 0.25 * t + idx * 1.4)
            bed += 0.035 * gate * np.sin(2.0 * math.pi * f0 * t)
            bed += 0.015 * gate * np.sin(2.0 * math.pi * (f0 * 1.5) * t)

    for start_sec, cue in sfx_events:
        if not cue or cue == "none":
            continue
        i0 = max(0, int(start_sec * sample_rate))
        dur_s = 0.35 if cue in ("bass_drop", "riser") else 0.18
        n_s = min(total_samples - i0, int(dur_s * sample_rate))
        if n_s <= 16:
            continue
        lt = np.arange(n_s, dtype=np.float32) / float(sample_rate)
        env = np.exp(-lt * (7.5 if cue != "riser" else 3.0))
        if cue == "bass_drop":
            freq = 140.0 * np.exp(-lt * 4.0) + 42.0
            sig = 0.18 * env * np.sin(2.0 * math.pi * freq * lt)
        elif cue == "sparkle":
            sig = 0.09 * env * (np.sin(2.0 * math.pi * 880.0 * lt) + np.sin(2.0 * math.pi * 1320.0 * lt))
        elif cue == "pop":
            sig = 0.11 * env * np.sin(2.0 * math.pi * (420.0 - 200.0 * lt) * lt)
        else:  # whoosh / riser
            noise = np.random.default_rng(int(start_sec * 100) + 7).normal(0.0, 0.06, size=n_s).astype(np.float32)
            sig = noise * np.sin(math.pi * lt / dur_s)
        bed[i0 : i0 + n_s] += sig

    bed = np.clip(bed, -0.75, 0.75)
    pcm = (bed * 32767.0).astype(np.int16)
    stereo = np.column_stack([pcm, pcm]).ravel()
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(stereo.tobytes())


def render_project_to_mp4(
    base_dir: Path,
    project: dict[str, Any],
    output_path: Path,
    *,
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    crf: int = 20,
    preset: str = "fast",
) -> dict[str, Any]:
    """Renders multi-scene, multi-sub-beat 1080x1920 @ 30 FPS H.264/AAC MP4 with music + SFX + verified metrics."""
    target_cancel_id = str(project.get("id") or output_path.stem)
    with ffmpeg_slot(target_id=target_cancel_id):
        try:
            return _render_project_to_mp4_locked(
                base_dir,
                project,
                output_path,
                width=width,
                height=height,
                fps=fps,
                crf=crf,
                preset=preset,
            )
        finally:
            with _RENDER_LOCK:
                _CANCELLED_RENDER_IDS.discard(target_cancel_id)


def _render_project_to_mp4_locked(
    base_dir: Path,
    project: dict[str, Any],
    output_path: Path,
    *,
    width: int = 1080,
    height: int = 1920,
    fps: int = 30,
    crf: int = 20,
    preset: str = "fast",
) -> dict[str, Any]:
    ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    scenes = project.get("scenes") or []
    if not scenes:
        raise ValueError("Cannot render MP4 for project with zero scenes.")

    timeline = project.get("canonicalTimeline") or {}
    timeline_events = {str(ev.get("sceneId")): ev for ev in (timeline.get("events") or [])}
    music_mood = str(project.get("musicMood") or (project.get("brandProfile") or {}).get("preferredMusicMood") or "suspense_electronic")
    if (project.get("brandProfile") or {}).get("musicEnabled") is False:
        music_mood = "none"

    branding = _read_live_env_branding(base_dir, project)
    copyright_label = branding["copyright_label"]
    instagram_handle = branding["instagram_handle"]
    forced_outro_enabled = bool(branding["forced_outro_enabled"])
    outro_dur_sec = float(branding["outro_duration_sec"])

    res_scale = width / 1080.0
    font_head = _load_font(max(22, int(46 * res_scale)))
    font_cap = _load_font(max(24, int(50 * res_scale)))
    font_badge = _load_font(max(18, int(34 * res_scale)))
    font_copy = _load_font(max(16, int(24 * res_scale)))

    with tempfile.TemporaryDirectory() as tmp_dir_s:
        tmp_dir = Path(tmp_dir_s)
        raw_video_path = tmp_dir / "raw_video.mp4"
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(str(raw_video_path), fourcc, float(fps), (width, height))
        if not writer.isOpened():
            raise RuntimeError("Failed to open OpenCV VideoWriter for raw MP4 synthesis.")

        total_scenes = len(scenes)
        total_frames = 0
        sub_beats_rendered = 0
        caption_geometry: list[dict[str, Any]] = []
        target_cancel_id = str(project.get("id") or output_path.stem)
        audio_segments: list[Path] = []
        sfx_events: list[tuple[float, str]] = []
        cursor_sec = 0.0

        caption_position = str(project.get("captionPosition") or "lower_safe")
        caption_size = str(project.get("captionSize") or "large")
        scene_boundaries_sec: list[float] = []

        # Authoritative Total Duration Contract: keep total (scenes + forced outro) within targetDurationSec
        target_dur = float(project.get("targetDurationSec") or 0.0)
        raw_content_total = sum(max(1.5, float(sc.get("durationSec") or 4.0)) for sc in scenes)
        content_scale = 1.0
        if target_dur > 0.0 and raw_content_total + outro_dur_sec > target_dur:
            content_budget = max(4.0, target_dur - outro_dur_sec - 0.1)
            content_scale = max(0.72, min(1.0, content_budget / max(0.1, raw_content_total)))

        for idx, sc in enumerate(scenes):
            raw_dur = max(1.5, float(sc.get("durationSec") or 4.0))
            dur = max(1.5, round(raw_dur * content_scale, 3))
            # Never truncate spoken narration: probe actual audio duration before finalizing frame count
            audio_src_pre = _resolve_public_path(base_dir, sc.get("audioUrl"))
            scene_muted_pre = bool(sc.get("muted", False))
            if audio_src_pre is not None and not scene_muted_pre:
                actual_dur_pre = _probe_audio_duration(audio_src_pre)
                if actual_dur_pre is not None:
                    min_safe_dur = round(actual_dur_pre / AUDIO_MIX_CONFIG["max_atempo"] + 0.06, 3)
                    if min_safe_dur > dur:
                        dur = min_safe_dur
            n_frames = max(6, int(round(dur * fps)))
            dur = n_frames / float(fps)  # Quantize duration cleanly to exact frame count
            sc_id = str(sc.get("id") or f"scene_{idx}")
            headline = str(sc.get("headlineText") or "")
            voiceover = str(sc.get("voiceoverText") or "")
            beat_type = str(sc.get("beatType") or "build")
            end_screen_text = str(sc.get("endScreenText") or ("LIKE & FOLLOW FOR MORE" if idx == total_scenes - 1 and not forced_outro_enabled else ""))
            wt = sc.get("wordTimings") or []
            s_start = float(sc.get("startSec", cursor_sec))
            geom = _measure_scene_caption_geometry(
                width=width,
                height=height,
                headline=headline,
                voiceover=voiceover,
                beat_type=beat_type,
                end_screen_text=end_screen_text,
                copyright_label=copyright_label,
                font_head=font_head,
                font_cap=font_cap,
                font_copy=font_copy,
                caption_position=caption_position,
            )
            geom["scene_index"] = idx
            caption_geometry.append(geom)
            scene_boundaries_sec.append(round(cursor_sec, 3))
            image_fit_mode = str(sc.get("imageFitMode") or "cover")
            transition_in = str(sc.get("transitionIn") or "none")
            sfx_cue = str(sc.get("sfx") or "whoosh")
            if sfx_cue != "none":
                sfx_events.append((cursor_sec, sfx_cue))

            ev = timeline_events.get(sc_id)
            raw_sub_beats = (ev or {}).get("subBeats") or []
            if not raw_sub_beats:
                sc_imgs = sc.get("sceneImages") or [
                    {
                        "url": sc.get("generatedImageUrl") or "",
                        "keywords": sc.get("searchKeywords") or headline,
                        "motif": sc.get("motif") or "kinetic_explainer_stage",
                    }
                ]
                slot = dur / max(1, len(sc_imgs))
                raw_sub_beats = [
                    {
                        "subIndex": bi,
                        "startSec": s_start + bi * slot,
                        "endSec": s_start + (bi + 1) * slot,
                        "imageUrl": im.get("url") or "",
                        "keywords": im.get("keywords") or headline,
                        "motif": im.get("motif") or sc.get("motif") or "kinetic_explainer_stage",
                        "animation": sc.get("animation") or ("parallax_pan_right" if bi % 2 == 1 else "ken_burns_zoom"),
                    }
                    for bi, im in enumerate(sc_imgs)
                ]

            prepared_beats: list[tuple[float, float, str, np.ndarray]] = []
            for bi, sb in enumerate(raw_sub_beats):
                sb_start = max(0.0, float(sb.get("startSec", s_start)) - s_start)
                sb_end = min(dur, float(sb.get("endSec", s_start + dur)) - s_start)
                if bi == len(raw_sub_beats) - 1 or sb_end <= sb_start:
                    sb_end = dur
                backdrop = _prepare_visual_backdrop(
                    base_dir,
                    image_url=sb.get("imageUrl"),
                    keywords=str(sb.get("keywords") or headline),
                    headline=headline,
                    motif=str(sb.get("motif") or sc.get("motif") or "kinetic_explainer_stage"),
                    beat_type=beat_type,
                    end_screen=end_screen_text,
                    width=width,
                    height=height,
                    image_fit_mode=image_fit_mode,
                )
                prepared_beats.append((sb_start, sb_end, str(sb.get("animation") or sc.get("animation") or "ken_burns_zoom"), backdrop))
            sub_beats_rendered += len(prepared_beats)

            prev_beat_idx = -1
            prev_crop: np.ndarray | None = None
            for f_i in range(n_frames):
                if f_i % 12 == 0 and _is_render_cancelled(target_cancel_id):
                    writer.release()
                    raise RenderCancelledError(f"Render {target_cancel_id} cancelled cleanly during frame synthesis.")
                prog = f_i / max(1, n_frames - 1)
                local_t = prog * dur
                active_b = len(prepared_beats) - 1
                for bi, (b0, b1, _, _) in enumerate(prepared_beats):
                    if b0 <= local_t <= b1:
                        active_b = bi
                        break

                b0, b1, anim_b, backdrop_b = prepared_beats[active_b]
                b_prog = (local_t - b0) / max(0.1, b1 - b0)
                crop = _render_motion_crop(
                    backdrop_b,
                    anim_b,
                    max(0.0, min(1.0, b_prog)),
                    width,
                    height,
                    local_t=local_t,
                    scene_idx=idx,
                    transition_in=transition_in,
                )

                # Smooth crossfade across sub-beat cut boundary (0.16s)
                if prev_beat_idx != -1 and active_b != prev_beat_idx and prev_crop is not None and (local_t - b0) < 0.16:
                    alpha = max(0.0, min(1.0, (local_t - b0) / 0.16))
                    crop = cv2.addWeighted(prev_crop, 1.0 - alpha, crop, alpha, 0.0)
                prev_beat_idx = active_b
                prev_crop = crop

                hud_rgb = _draw_captions_and_hud(
                    crop,
                    width=width,
                    height=height,
                    scene_idx=idx,
                    total_scenes=total_scenes,
                    scene_progress=prog,
                    headline=headline,
                    beat_type=beat_type,
                    end_screen_text=end_screen_text,
                    voiceover=voiceover,
                    local_time=local_t,
                    word_timings=wt,
                    scene_start=s_start,
                    font_head=font_head,
                    font_cap=font_cap,
                    font_badge=font_badge,
                    caption_position=caption_position,
                    caption_size=caption_size,
                )
                hud_rgb = _draw_copyright_watermark(hud_rgb, copyright_label, width, height, font_copy)
                writer.write(cv2.cvtColor(hud_rgb, cv2.COLOR_RGB2BGR))
                total_frames += 1

            # Build normalized per-scene vocal chunk matching exact scene duration `dur` without truncating speech
            audio_src = _resolve_public_path(base_dir, sc.get("audioUrl"))
            scene_muted = bool(sc.get("muted", False))
            scene_vol = max(0.0, min(1.5, float(sc.get("volume", 1.0) or 1.0)))
            seg_wav = tmp_dir / f"seg_{idx:03d}.wav"
            if audio_src is not None and not scene_muted:
                actual_audio_dur = _probe_audio_duration(audio_src)
                tempo_filter = ""
                if actual_audio_dur is not None and actual_audio_dur > dur:
                    needed_ratio = actual_audio_dur / max(0.5, dur)
                    atempo_val = min(AUDIO_MIX_CONFIG["max_atempo"], max(AUDIO_MIX_CONFIG["min_atempo"], needed_ratio))
                    tempo_filter = f"atempo={atempo_val:.4f},"
                elif content_scale < 0.99:
                    atempo_val = min(AUDIO_MIX_CONFIG["max_atempo"], max(AUDIO_MIX_CONFIG["min_atempo"], 1.0 / content_scale))
                    tempo_filter = f"atempo={atempo_val:.4f},"
                vol_filter = f"volume={scene_vol:.2f}," if abs(scene_vol - 1.0) > 0.01 else ""
                subprocess.run(
                    [
                        ffmpeg_exe, "-y", "-i", str(audio_src),
                        "-af", f"{tempo_filter}{vol_filter}apad=whole_dur={dur:.3f},loudnorm=I=-16:TP=-1.5:LRA=9",
                        "-t", f"{dur:.3f}",
                        "-ar", "44100", "-ac", "2", str(seg_wav),
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            if not seg_wav.exists():
                subprocess.run(
                    [
                        ffmpeg_exe, "-y", "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={dur:.3f}",
                        "-t", f"{dur:.3f}", str(seg_wav),
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=True,
                )
            audio_segments.append(seg_wav)
            cursor_sec += dur

        # Append forced Thank You / Like & Follow + Instagram Handle outro screen when ENABLE_FORCED_OUTRO=true
        if forced_outro_enabled and outro_dur_sec > 0.2:
            outro_frames = max(6, int(round(outro_dur_sec * fps)))
            sfx_events.append((cursor_sec, "sparkle"))
            for f_i in range(outro_frames):
                prog = f_i / max(1, outro_frames - 1)
                outro_rgb = _draw_forced_outro_frame(
                    width,
                    height,
                    prog=prog,
                    total_scenes=total_scenes,
                    instagram_handle=instagram_handle,
                    copyright_label=copyright_label,
                    font_head=font_head,
                    font_cap=font_cap,
                    font_badge=font_badge,
                    font_copy=font_copy,
                )
                writer.write(cv2.cvtColor(outro_rgb, cv2.COLOR_RGB2BGR))
                total_frames += 1
            outro_wav = tmp_dir / "seg_outro.wav"
            subprocess.run(
                [
                    ffmpeg_exe, "-y", "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={outro_dur_sec:.3f}",
                    "-t", f"{outro_dur_sec:.3f}", str(outro_wav),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            audio_segments.append(outro_wav)
            cursor_sec += outro_dur_sec

        writer.release()

        # Concat normalized scene WAVs into voice track
        concat_txt = tmp_dir / "concat.txt"
        concat_txt.write_text("\n".join(f"file '{p}'" for p in audio_segments), encoding="utf-8")
        voice_wav = tmp_dir / "voice_track.wav"
        subprocess.run(
            [ffmpeg_exe, "-y", "-f", "concat", "-safe", "0", "-i", str(concat_txt), "-c", "copy", str(voice_wav)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
        )

        # Synthesize background music bed + transition SFX track, mix & master to -16 LUFS
        bed_wav = tmp_dir / "music_sfx_bed.wav"
        _synthesize_music_and_sfx_wav(bed_wav, cursor_sec, music_mood, sfx_events)
        mixed_raw_wav = tmp_dir / "mixed_raw.wav"
        mixed_wav = tmp_dir / "mixed_audio.wav"
        # Voice-driven sidechain ducking: music lowers automatically during speech and rises during pauses
        sc_filter = (
            "[0:a]asplit=2[v_sc][v_mix];"
            f"[1:a][v_sc]sidechaincompress=threshold={AUDIO_MIX_CONFIG['sidechain_threshold']:.3f}"
            f":ratio={AUDIO_MIX_CONFIG['sidechain_ratio']:.1f}"
            f":attack={AUDIO_MIX_CONFIG['sidechain_attack_ms']:.0f}"
            f":release={AUDIO_MIX_CONFIG['sidechain_release_ms']:.0f}:makeup=1[bg_ducked];"
            "[v_mix][bg_ducked]amix=inputs=2:duration=first:dropout_transition=2[out]"
        )
        sc_res = subprocess.run(
            [
                ffmpeg_exe, "-y",
                "-i", str(voice_wav),
                "-i", str(bed_wav),
                "-filter_complex",
                sc_filter,
                "-map", "[out]", "-ar", "44100", "-ac", "2", str(mixed_raw_wav),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if sc_res.returncode != 0 or not mixed_raw_wav.exists():
            subprocess.run(
                [
                    ffmpeg_exe, "-y",
                    "-i", str(voice_wav),
                    "-i", str(bed_wav),
                    "-filter_complex", "[0:a]volume=1.0[v];[1:a]volume=0.72[b];[v][b]amix=inputs=2:duration=first:dropout_transition=2[out]",
                    "-map", "[out]", "-ar", "44100", "-ac", "2", str(mixed_raw_wav),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
        fade_start = max(0.1, round(cursor_sec - 0.55, 2))
        subprocess.run(
            [
                ffmpeg_exe, "-y",
                "-i", str(mixed_raw_wav),
                "-af", f"afade=t=out:st={fade_start:.2f}:d=0.55,loudnorm=I=-16:TP=-1.5:LRA=9",
                "-ar", "44100", "-ac", "2", str(mixed_wav),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if not mixed_wav.exists() or mixed_wav.stat().st_size < 1024:
            mixed_wav = mixed_raw_wav

        _run_tracked_ffmpeg(
            target_cancel_id,
            [
                ffmpeg_exe, "-y",
                "-i", str(raw_video_path),
                "-i", str(mixed_wav),
                "-c:v", "libx264", "-preset", preset, "-crf", str(crf), "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart",
                "-shortest", str(output_path),
            ],
            check=True,
        )

    vstats = extract_video_keyframe_stats(output_path)
    return {
        "mp4_path": str(output_path),
        "width": width,
        "height": height,
        "fps": fps,
        "crf": crf,
        "total_frames": total_frames,
        "sub_beats_rendered": sub_beats_rendered,
        "caption_geometry": caption_geometry,
        "duration_sec": round(cursor_sec, 2),
        "file_size_bytes": output_path.stat().st_size if output_path.exists() else 0,
        "has_audio": full_wav_exists(output_path, ffmpeg_exe),
        "has_music": music_mood != "none",
        "sfx_count": len(sfx_events),
        "forced_outro_rendered": forced_outro_enabled,
        "outro_duration_sec": outro_dur_sec if forced_outro_enabled else 0.0,
        "copyright_label": copyright_label,
        "instagram_handle": instagram_handle,
        "caption_position": caption_position,
        "caption_size": caption_size,
        "scene_boundaries_sec": scene_boundaries_sec,
        "fade_out_start_sec": fade_start,
        "watermark_y_ratio": 0.075,
        "temporal_verification": {
            "valid_video": bool(vstats.get("valid_video")),
            "sampled_frames": int(vstats.get("frame_count", 0)),
            "motion_smoothness": vstats.get("motion_smoothness", 0.0),
            "temporal_flickering_penalty": vstats.get("temporal_flickering_penalty", 0.0),
            "dynamic_degree": vstats.get("dynamic_degree", 0.0),
            "subject_consistency": vstats.get("subject_consistency", 0.0),
        },
    }


def full_wav_exists(mp4_path: Path, ffmpeg_exe: str) -> bool:
    proc = subprocess.run(
        [ffmpeg_exe, "-i", str(mp4_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    return "Audio:" in (proc.stderr or "")
