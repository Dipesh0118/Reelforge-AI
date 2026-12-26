"""Visual & 9:16 composition/saliency feature extraction using OpenCV & Pillow."""

from __future__ import annotations

import hashlib
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image


@dataclass
class ImageFeatureVector:
    width: int
    height: int
    aspect_ratio: float
    portrait_fit_score: float  # 0-100 for 9:16 vertical video
    sharpness_laplacian: float  # 0-100 normalized
    brightness_mean: float  # 0-100
    contrast_std: float  # 0-100
    colorfulness: float  # 0-100
    edge_clutter_score: float  # 0-100 (higher = more cluttered)
    saliency_center_x: float  # 0-1
    saliency_center_y: float  # 0-1
    focal_safe_area_ratio: float  # fraction of high-saliency mass inside 9:16 center safe box
    dominant_rgb: list[int]
    luminance_theme: str  # "bright" | "balanced" | "dark"
    suspected_text_overlay_ratio: float  # 0-1 high-frequency edge density in top/bottom bands

    def to_numeric_array(self) -> np.ndarray:
        return np.array(
            [
                float(self.width),
                float(self.height),
                self.aspect_ratio,
                self.portrait_fit_score / 100.0,
                self.sharpness_laplacian / 100.0,
                self.brightness_mean / 100.0,
                self.contrast_std / 100.0,
                self.colorfulness / 100.0,
                self.edge_clutter_score / 100.0,
                self.saliency_center_x,
                self.saliency_center_y,
                self.focal_safe_area_ratio,
                self.suspected_text_overlay_ratio,
            ],
            dtype=np.float32,
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def extract_image_features(image_path: str | Path | None = None, description_hint: str = "") -> ImageFeatureVector:
    """Extracts deterministic computer-vision + 9:16 crop saliency features from an image file or fallback seed."""
    p = Path(image_path) if image_path else None
    if p is not None and p.exists():
        with Image.open(p) as pil_im:
            rgb_im = pil_im.convert("RGB")
            w, h = rgb_im.size
            # Downsample for consistent fast feature extraction
            resized = rgb_im.resize((256, 256), Image.Resampling.BILINEAR)
            arr = np.asarray(resized, dtype=np.uint8)

        bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)

        aspect = round(w / max(1, h), 4)
        # 9:16 = 0.5625; portrait and square images adapt more cleanly than ultra-wide panos
        ratio_diff = abs(aspect - 0.5625)
        portrait_fit = max(15.0, min(100.0, 100.0 - ratio_diff * 58.0))

        lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        sharpness = float(min(100.0, (np.log1p(lap_var) / np.log1p(1800.0)) * 100.0))

        brightness = float((gray.mean() / 255.0) * 100.0)
        contrast = float(min(100.0, (gray.std() / 80.0) * 100.0))

        r, g, b = arr[:, :, 0].astype(np.float32), arr[:, :, 1].astype(np.float32), arr[:, :, 2].astype(np.float32)
        rg = r - g
        yb = 0.5 * (r + g) - b
        std_rgyb = float(np.sqrt(rg.std() ** 2 + yb.std() ** 2) + 0.3 * np.sqrt(rg.mean() ** 2 + yb.mean() ** 2))
        colorfulness = float(min(100.0, (std_rgyb / 95.0) * 100.0))

        edges = cv2.Canny(gray, 80, 180)
        edge_density = float(edges.mean() / 255.0)
        clutter = float(min(100.0, edge_density * 420.0))

        # Saliency proxy: spectral residual / center-weighted gradient energy
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        sal = np.sqrt(gx**2 + gy**2)
        sal = cv2.GaussianBlur(sal, (21, 21), 0)
        total_sal = float(sal.sum()) + 1e-6

        ys, xs = np.mgrid[0:256, 0:256]
        cx = float((sal * xs).sum() / total_sal) / 256.0
        cy = float((sal * ys).sum() / total_sal) / 256.0

        # Mobile 9:16 safe area: x in [0.12, 0.88], y in [0.18, 0.76]
        safe_mask = np.zeros_like(sal)
        safe_mask[46:195, 31:225] = 1.0
        focal_safe_ratio = float((sal * safe_mask).sum() / total_sal)

        # Edge-dense bands at extreme top/bottom often indicate embedded captions/watermarks
        border_edges = (edges[:32, :].mean() + edges[224:, :].mean()) / (2.0 * 255.0)
        suspected_text_ratio = float(min(1.0, border_edges * 3.5))

        dom_rgb = [int(arr[:, :, 0].mean()), int(arr[:, :, 1].mean()), int(arr[:, :, 2].mean())]
        theme = "bright" if brightness >= 62.0 else "dark" if brightness <= 34.0 else "balanced"

        return ImageFeatureVector(
            width=w,
            height=h,
            aspect_ratio=aspect,
            portrait_fit_score=round(portrait_fit, 2),
            sharpness_laplacian=round(sharpness, 2),
            brightness_mean=round(brightness, 2),
            contrast_std=round(contrast, 2),
            colorfulness=round(colorfulness, 2),
            edge_clutter_score=round(clutter, 2),
            saliency_center_x=round(cx, 3),
            saliency_center_y=round(cy, 3),
            focal_safe_area_ratio=round(focal_safe_ratio, 3),
            dominant_rgb=dom_rgb,
            luminance_theme=theme,
            suspected_text_overlay_ratio=round(suspected_text_ratio, 3),
        )

    # Deterministic fallback when scoring metadata-only candidates without local image binary
    digest = hashlib.sha256(description_hint.encode("utf-8")).digest()
    is_portrait_hint = any(k in description_hint.lower() for k in ("9:16", "vertical", "portrait"))
    portrait_fit = 88.0 if is_portrait_hint else 72.0
    brightness = 40.0 + (digest[0] % 40)
    return ImageFeatureVector(
        width=1080 if is_portrait_hint else 1024,
        height=1920 if is_portrait_hint else 1024,
        aspect_ratio=0.5625 if is_portrait_hint else 1.0,
        portrait_fit_score=portrait_fit,
        sharpness_laplacian=68.0 + (digest[1] % 20),
        brightness_mean=round(brightness, 2),
        contrast_std=64.0 + (digest[2] % 22),
        colorfulness=58.0 + (digest[3] % 28),
        edge_clutter_score=24.0 + (digest[4] % 25),
        saliency_center_x=0.5,
        saliency_center_y=0.46,
        focal_safe_area_ratio=0.76,
        dominant_rgb=[int(digest[5]), int(digest[6]), int(digest[7])],
        luminance_theme="bright" if brightness >= 62 else "balanced",
        suspected_text_overlay_ratio=0.05,
    )
