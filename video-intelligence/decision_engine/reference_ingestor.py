"""Secure Reference Visuals Ingestion & 9:16 Normalization (reuses SSRF-safe asset_inspector)."""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from PIL import Image, ImageEnhance, ImageFilter, ImageOps

from decision_engine.asset_inspector import resolve_asset_to_local_temp


def _laplacian_sharpness(im: Image.Image) -> float:
    """Compute Laplacian variance as a sharpness metric on grayscale pixels."""
    import numpy as np

    gray = np.asarray(im.convert("L"), dtype=np.float32)
    try:
        import cv2

        return float(cv2.Laplacian(gray, cv2.CV_32F).var())
    except Exception:
        if gray.shape[0] < 3 or gray.shape[1] < 3:
            return 0.0
        lap = (
            gray[:-2, 1:-1]
            + gray[2:, 1:-1]
            + gray[1:-1, :-2]
            + gray[1:-1, 2:]
            - 4.0 * gray[1:-1, 1:-1]
        )
        return float(np.var(lap))


def _normalize_to_9_16(im: Image.Image, target_w: int = 1080, target_h: int = 1920) -> tuple[Image.Image, str]:
    """Least-destructive 9:16 normalization without non-uniform stretching."""
    w, h = im.size
    ratio = w / float(max(1, h))
    target_ratio = target_w / float(target_h)  # 0.5625

    if 0.46 <= ratio <= 0.68:
        # Close to portrait 9:16: smart center-upper crop (preserves faces/subjects near upper-middle)
        if ratio > target_ratio:
            new_w = int(round(h * target_ratio))
            left = max(0, (w - new_w) // 2)
            cropped = im.crop((left, 0, left + new_w, h))
        else:
            new_h = int(round(w / target_ratio))
            top = max(0, int((h - new_h) * 0.35))
            cropped = im.crop((0, top, w, min(h, top + new_h)))
        return cropped.resize((target_w, target_h), Image.Resampling.LANCZOS), "smart_portrait_crop"

    # Landscape / square / extreme aspect ratio: blurred-backdrop extension (zero subject loss or stretching)
    bg = im.copy().resize((target_w, target_h), Image.Resampling.BILINEAR)
    bg = bg.filter(ImageFilter.GaussianBlur(radius=28))
    bg = ImageEnhance.Brightness(bg).enhance(0.55)

    fg_scale = min((target_w * 0.94) / float(w), (target_h * 0.72) / float(h))
    fg_w = max(1, int(round(w * fg_scale)))
    fg_h = max(1, int(round(h * fg_scale)))
    fg = im.resize((fg_w, fg_h), Image.Resampling.LANCZOS)

    x_off = (target_w - fg_w) // 2
    y_off = (target_h - fg_h) // 2
    bg.paste(fg, (x_off, y_off))
    return bg, "blurred_backdrop_extend"


def ingest_reference_visual(
    *,
    ref_id: str,
    base_dir: Path,
    source_type: str,
    source_url: str | None = None,
    data_url: str | None = None,
) -> dict[str, Any]:
    """Ingests a URL or uploaded dataUrl safely, validates format/dimensions, hashes bytes, and normalizes to 9:16."""
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "", ref_id) or "ref_unknown"
    refs_dir = base_dir.parent / "data" / "private_media" / "references"
    refs_dir.mkdir(parents=True, exist_ok=True)

    if source_type.upper() == "URL":
        url = (source_url or "").strip()
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return {
                "processingStatus": "NOT_READABLE",
                "failureReason": "Only valid http:// or https:// image URLs are supported.",
                "validationResult": {
                    "accessible": False,
                    "validFormat": False,
                    "validDimensions": False,
                    "normalized": False,
                    "relevant": False,
                    "evaluationApproved": False,
                },
            }
        local_tmp, is_tmp = resolve_asset_to_local_temp(url, None)
    else:
        local_tmp, is_tmp = resolve_asset_to_local_temp("", data_url)

    if local_tmp is None or not local_tmp.exists():
        return {
            "processingStatus": "NOT_READABLE",
            "failureReason": (
                "Remote URL was inaccessible, blocked by SSRF guard, timed out, or returned invalid image bytes."
                if source_type.upper() == "URL"
                else "Uploaded image could not be decoded or exceeded size limits."
            ),
            "validationResult": {
                "accessible": False,
                "validFormat": False,
                "validDimensions": False,
                "normalized": False,
                "relevant": False,
                "evaluationApproved": False,
            },
        }

    try:
        raw_bytes = local_tmp.read_bytes()
        content_hash = hashlib.sha256(raw_bytes).hexdigest()

        with Image.open(local_tmp) as raw_im:
            raw_im.verify()
        with Image.open(local_tmp) as im_open:
            im_oriented = ImageOps.exif_transpose(im_open)
            im_rgb = im_oriented.convert("RGB")
            orig_w, orig_h = im_rgb.size

        fix_enabled = os.environ.get("FIX_UPLOADED_IMG", "false").strip().lower() == "true"
        repaired = False
        aspect = orig_w / float(max(1, orig_h))
        if aspect < 0.15 or aspect > 6.0:
            return {
                "processingStatus": "REJECTED",
                "failureReason": f"Image aspect ratio {orig_w}x{orig_h} is too extreme for 9:16 normalization.",
                "contentHash": content_hash,
                "originalDimensions": {"width": orig_w, "height": orig_h},
                "validationResult": {
                    "accessible": True,
                    "validFormat": True,
                    "validDimensions": False,
                    "normalized": False,
                    "relevant": False,
                    "evaluationApproved": False,
                },
            }

        if orig_w < 240 or orig_h < 240:
            if fix_enabled and orig_w >= 64 and orig_h >= 64:
                scale = max(480.0 / min(orig_w, orig_h), 240.0 / orig_w, 240.0 / orig_h)
                new_w = max(240, int(round(orig_w * scale)))
                new_h = max(240, int(round(orig_h * scale)))
                im_rgb = im_rgb.resize((new_w, new_h), Image.Resampling.LANCZOS)
                im_rgb = ImageOps.autocontrast(im_rgb, cutoff=1)
                im_rgb = im_rgb.filter(ImageFilter.UnsharpMask(radius=1.2, percent=120, threshold=3))
                repaired = True
            else:
                reason = (
                    f"Image resolution {orig_w}x{orig_h} is below minimum 64x64 repair threshold."
                    if fix_enabled
                    else f"Image resolution {orig_w}x{orig_h} is below minimum 240x240."
                )
                return {
                    "processingStatus": "REJECTED",
                    "failureReason": reason,
                    "contentHash": content_hash,
                    "originalDimensions": {"width": orig_w, "height": orig_h},
                    "validationResult": {
                        "accessible": True,
                        "validFormat": True,
                        "validDimensions": False,
                        "normalized": False,
                        "relevant": False,
                        "evaluationApproved": False,
                    },
                }
        elif fix_enabled and _laplacian_sharpness(im_rgb) < 18.0:
            im_rgb = ImageOps.autocontrast(im_rgb, cutoff=1)
            im_rgb = im_rgb.filter(ImageFilter.UnsharpMask(radius=1.5, percent=140, threshold=2))
            repaired = True

        orig_path = refs_dir / f"{safe_id}_orig.jpg"
        norm_path = refs_dir / f"{safe_id}_norm.jpg"

        import numpy as np

        orig_sharpness = _laplacian_sharpness(im_rgb)
        orig_tonal_std = float(np.std(np.asarray(im_rgb.convert("L"), dtype=np.float32)))
        if (orig_sharpness < 12.0 and orig_tonal_std < 8.0) or orig_sharpness < 2.0:
            return {
                "processingStatus": "REJECTED",
                "failureReason": (
                    f"Image failed quality check (sharpness={orig_sharpness:.1f}, tonalStd={orig_tonal_std:.1f})."
                ),
                "contentHash": content_hash,
                "originalDimensions": {"width": orig_w, "height": orig_h},
                "validationResult": {
                    "accessible": True,
                    "validFormat": True,
                    "validDimensions": True,
                    "normalized": False,
                    "relevant": False,
                    "evaluationApproved": False,
                },
            }

        norm_im, norm_method = _normalize_to_9_16(im_rgb, 1080, 1920)
        sharpness = _laplacian_sharpness(norm_im)
        tonal_std = float(np.std(np.asarray(norm_im.convert("L"), dtype=np.float32)))
        is_truly_flat_or_corrupt = (sharpness < 18.0 and tonal_std < 12.0) or sharpness < 5.0
        if norm_im.size != (1080, 1920) or is_truly_flat_or_corrupt:
            return {
                "processingStatus": "REJECTED",
                "failureReason": (
                    f"Normalized image failed quality check (size={norm_im.size}, sharpness={sharpness:.1f}, tonalStd={tonal_std:.1f})."
                ),
                "contentHash": content_hash,
                "originalDimensions": {"width": orig_w, "height": orig_h},
                "validationResult": {
                    "accessible": True,
                    "validFormat": True,
                    "validDimensions": True,
                    "normalized": False,
                    "relevant": False,
                    "evaluationApproved": False,
                },
            }

        im_rgb.save(orig_path, format="JPEG", quality=92)
        norm_im.save(norm_path, format="JPEG", quality=92)

        upscale_factor = round(max(1.0, 1080.0 / float(max(1, orig_w)), 1920.0 / float(max(1, orig_h))), 2)
        upscale_severity = "severe" if min(orig_w, orig_h) < 240 else ("moderate" if min(orig_w, orig_h) < 480 else "none")
        low_res_warning = (
            f"Original resolution {orig_w}x{orig_h} is low; upscaled {upscale_factor}x (cannot restore missing fine detail)."
            if min(orig_w, orig_h) < 480
            else None
        )
        low_sharpness_warning = (
            f"Soft/smooth visual (laplacian={sharpness:.1f} < 18.0, tonalStd={tonal_std:.1f})."
            if sharpness < 18.0
            else None
        )

        return {
            "processingStatus": "READY",
            "contentHash": content_hash,
            "originalAssetUrl": f"/api/media/references/{safe_id}_orig.jpg",
            "normalizedAssetUrl": f"/api/media/references/{safe_id}_norm.jpg",
            "normalizationMethod": f"{norm_method}_repaired" if repaired else norm_method,
            "repaired": repaired,
            "sharpnessScore": round(sharpness, 2),
            "tonalStd": round(tonal_std, 2),
            "upscaleFactor": upscale_factor,
            "upscaleSeverity": upscale_severity,
            "lowResolutionWarning": low_res_warning,
            "lowSharpnessWarning": low_sharpness_warning,
            "originalDimensions": {"width": orig_w, "height": orig_h},
            "normalizedDimensions": {"width": 1080, "height": 1920},
            "validationResult": {
                "accessible": True,
                "validFormat": True,
                "validDimensions": True,
                "normalized": True,
                "relevant": False,
                "evaluationApproved": False,
            },
        }
    except Exception as exc:
        return {
            "processingStatus": "REJECTED",
            "failureReason": f"Image decode/normalization failed: {str(exc)[:140]}",
            "validationResult": {
                "accessible": True,
                "validFormat": False,
                "validDimensions": False,
                "normalized": False,
                "relevant": False,
                "evaluationApproved": False,
            },
        }
    finally:
        if is_tmp and local_tmp is not None:
            local_tmp.unlink(missing_ok=True)
