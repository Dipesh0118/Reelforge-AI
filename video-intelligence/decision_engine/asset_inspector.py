"""Asset Resolver + Video Frame Sampling + Phase 2 Operation Decision Helpers."""

from __future__ import annotations

import base64
import ipaddress
import socket
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import cv2
import httpx
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = 40_000_000  # Decompression-bomb guard

_MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024
_MAX_BASE64_BYTES = 5 * 1024 * 1024


def _is_ip_public_and_safe(ip_str: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip_obj = ipaddress.ip_address(ip_str.split("%", 1)[0])
    except ValueError:
        return None
    mapped = getattr(ip_obj, "ipv4_mapped", None)
    if mapped is not None:
        if (
            mapped.is_private
            or mapped.is_loopback
            or mapped.is_link_local
            or mapped.is_multicast
            or mapped.is_reserved
            or mapped.is_unspecified
            or not mapped.is_global
        ):
            return None
    if (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    ):
        return None
    return ip_obj


def _resolve_validated_public_target(raw_url: str) -> tuple[bool, str | None, str | None, int | None, str | None]:
    """Resolves & validates public HTTP(S) target once so connect reuses the validated IP (anti-DNS-rebinding)."""
    try:
        parsed = urlparse(raw_url)
    except Exception:
        return False, None, None, None, None
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False, None, None, None, None
    if parsed.username is not None or parsed.password is not None:
        return False, None, None, None, None
    host = parsed.hostname.strip().lower().rstrip(".")
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        return False, None, None, None, None
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except Exception:
        return False, None, None, None, None
    if not infos:
        return False, None, None, None, None
    selected_ip: str | None = None
    for info in infos:
        ip_raw = info[4][0].split("%", 1)[0]
        ip_obj = _is_ip_public_and_safe(ip_raw)
        if ip_obj is None:
            return False, None, None, None, None
        if selected_ip is None:
            selected_ip = str(ip_obj)
    if selected_ip is None:
        return False, None, None, None, None
    path_qs = parsed.path or "/"
    if parsed.query:
        path_qs = f"{path_qs}?{parsed.query}"
    return True, selected_ip, host, port, path_qs


def _is_public_url_safe(raw_url: str) -> bool:
    """Blocks SSRF targets: non-HTTP(S), localhost, private, loopback, IPv4-mapped IPv6, link-local, or metadata IPs."""
    ok, *_ = _resolve_validated_public_target(raw_url)
    return ok


def _validate_image_file(path: Path) -> bool:
    try:
        with Image.open(path) as im:
            im.verify()
        with Image.open(path) as im2:
            w, h = im2.size
            if w <= 0 or h <= 0 or w * h > Image.MAX_IMAGE_PIXELS:
                return False
        return True
    except Exception:
        return False


def resolve_asset_to_local_temp(
    storage_uri: str,
    image_base64: str | None = None,
    allowed_roots: list[Path] | None = None,
) -> tuple[Path | None, bool]:
    """Resolves HTTP/HTTPS/data/base64/verified local URIs safely with SSRF & path-traversal guards.

    Returns `(local_path, is_temp_file)` so callers never blindly assume shared disk.
    """
    if image_base64:
        try:
            raw_b64 = image_base64.split(",", 1)[1] if "," in image_base64 else image_base64
            if len(raw_b64) > (_MAX_BASE64_BYTES * 4) // 3 + 64:
                return None, False
            data = base64.b64decode(raw_b64, validate=True)
            if len(data) > _MAX_BASE64_BYTES or len(data) < 32:
                return None, False
            tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".jpg")
            tmp.write(data)
            tmp.close()
            tmp_path = Path(tmp.name)
            if not _validate_image_file(tmp_path):
                tmp_path.unlink(missing_ok=True)
                return None, False
            return tmp_path, True
        except Exception:
            return None, False

    if not storage_uri:
        return None, False

    if storage_uri.startswith(("http://", "https://")):
        current_url = storage_uri
        try:
            with httpx.Client(timeout=6.0, follow_redirects=False) as client:
                resp: httpx.Response | None = None
                for _ in range(4):
                    parsed_cur = urlparse(current_url)
                    if parsed_cur.scheme not in ("http", "https"):
                        return None, False
                    ok, connect_ip, orig_host, port, path_qs = _resolve_validated_public_target(current_url)
                    if not ok or not connect_ip or not orig_host or port is None or path_qs is None:
                        return None, False
                    ip_bracket = f"[{connect_ip}]" if ":" in connect_ip else connect_ip
                    pinned_url = f"{parsed_cur.scheme}://{ip_bracket}:{port}{path_qs}"
                    host_header = f"{orig_host}:{port}" if parsed_cur.port else orig_host
                    req_ext = {"sni_hostname": orig_host} if parsed_cur.scheme == "https" else {}
                    resp = client.get(pinned_url, headers={"Host": host_header}, extensions=req_ext)
                    if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
                        next_url = urljoin(current_url, resp.headers["location"])
                        next_parsed = urlparse(next_url)
                        if next_parsed.scheme not in ("http", "https"):
                            return None, False
                        current_url = next_url
                        continue
                    break
                if resp is None or resp.status_code != 200 or not resp.content:
                    return None, False
                if len(resp.content) > _MAX_DOWNLOAD_BYTES:
                    return None, False
                ct = resp.headers.get("content-type", "").lower()
                is_video = ".mp4" in current_url.lower() or "video/" in ct
                is_image = "image/" in ct or any(ext in current_url.lower() for ext in (".jpg", ".jpeg", ".png", ".webp"))
                if not is_video and not is_image:
                    return None, False
                suffix = ".mp4" if is_video else ".jpg"
                tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
                tmp.write(resp.content)
                tmp.close()
                tmp_path = Path(tmp.name)
                if not is_video and not _validate_image_file(tmp_path):
                    tmp_path.unlink(missing_ok=True)
                    return None, False
                return tmp_path, True
        except Exception:
            return None, False

    # Strict path containment: only allow real files strictly inside allowlisted root directories
    try:
        p = Path(storage_uri)
        if not p.exists() or not p.is_file():
            return None, False
        resolved = p.resolve()
        if allowed_roots:
            contained = False
            for root in allowed_roots:
                try:
                    resolved.relative_to(root.resolve())
                    contained = True
                    break
                except ValueError:
                    continue
            if not contained:
                return None, False
        return resolved, False
    except Exception:
        return None, False


def extract_video_keyframe_stats(video_path: Path, *, action_dense: bool = False) -> dict[str, Any]:
    """Samples multi-window consecutive frame triplets from real MP4/WebM assets.

    Distinguishes intentional scene transitions (one-way content jumps) from real
    intra-scene temporal flicker/strobe (A -> B -> A alternating reversals).
    When action_dense=True (explicit physical/UI action required), adaptively samples
    up to 6 evenly distributed RGB keyframes so brief sub-second actions are inspected.
    """
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        return {"valid_video": False, "frame_count": 0}

    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    frames: list[np.ndarray] = []
    first_frame_rgb: Image.Image | None = None
    sampled_frames_rgb: list[Image.Image] = []
    target_rgb_count = 6 if action_dense else 3
    if total >= target_rgb_count:
        rgb_anchors = [int(round(k * (max(1, total - 2)) / max(1, target_rgb_count - 1))) for k in range(target_rgb_count)]
    elif total >= 3:
        rgb_anchors = [0, max(0, total // 2), max(0, total - 2)]
    else:
        rgb_anchors = [0]
    rgb_anchor_set = set(rgb_anchors)

    if total <= 36:
        while len(frames) < 36:
            ok, frame = cap.read()
            if not ok:
                break
            if first_frame_rgb is None:
                first_frame_rgb = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            frames.append(cv2.cvtColor(cv2.resize(frame, (128, 224)), cv2.COLOR_BGR2GRAY))
    else:
        # Sample 8 local bursts of 3 consecutive frames evenly across the timeline so we measure true frame-to-frame smoothness inside scenes
        anchors = [int((total - 4) * (k / 7.0)) for k in range(8)]
        wanted = set()
        for a in anchors:
            wanted.update([a, a + 1, a + 2])
        max_idx = max(max(wanted), max(rgb_anchor_set))
        idx = 0
        while idx <= max_idx:
            ok, frame = cap.read()
            if not ok:
                break
            if idx == 0 and first_frame_rgb is None:
                first_frame_rgb = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            if idx in wanted:
                if first_frame_rgb is None:
                    first_frame_rgb = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                frames.append(cv2.cvtColor(cv2.resize(frame, (128, 224)), cv2.COLOR_BGR2GRAY))
            if idx in rgb_anchor_set and len(sampled_frames_rgb) < target_rgb_count:
                sampled_frames_rgb.append(Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)))
            idx += 1
    cap.release()
    if not sampled_frames_rgb and first_frame_rgb is not None:
        sampled_frames_rgb = [first_frame_rgb]

    if len(frames) < 2:
        return {"valid_video": len(frames) == 1, "frame_count": len(frames), "first_frame_rgb": first_frame_rgb}

    # If sampled in bursts of 3, keep triplet diffs intra-burst rather than across distant bursts
    burst_mode = total > 36 and len(frames) >= 6
    diffs: list[float] = []
    reversals: list[float] = []
    scene_cuts = 0

    if burst_mode:
        for b in range(0, len(frames) - 2, 3):
            f0, f1, f2 = frames[b].astype(np.float32), frames[b + 1].astype(np.float32), frames[b + 2].astype(np.float32)
            d1 = float(np.abs(f1 - f0).mean())
            d2 = float(np.abs(f2 - f1).mean())
            d02 = float(np.abs(f2 - f0).mean())
            # One-way scene cut inside triplet: large jump followed by small diff or no bounce-back
            if max(d1, d2) > 22.0 and d02 > 0.65 * max(d1, d2):
                scene_cuts += 1
                diffs.append(min(d1, d2))
                reversals.append(0.0)
            else:
                diffs.extend([d1, d2])
                # True flicker bounces back toward f0 so (d1 + d2) >> d02
                reversals.append(float(np.abs(f2 - 2.0 * f1 + f0).mean()))
    else:
        for i in range(1, len(frames)):
            diffs.append(float(np.abs(frames[i].astype(np.float32) - frames[i - 1].astype(np.float32)).mean()))
        for i in range(1, len(frames) - 1):
            f0, f1, f2 = frames[i - 1].astype(np.float32), frames[i].astype(np.float32), frames[i + 1].astype(np.float32)
            d1, d2 = float(np.abs(f1 - f0).mean()), float(np.abs(f2 - f1).mean())
            d02 = float(np.abs(f2 - f0).mean())
            if max(d1, d2) > 22.0 and d02 > 0.65 * max(d1, d2):
                scene_cuts += 1
                reversals.append(0.0)
            else:
                reversals.append(float(np.abs(f2 - 2.0 * f1 + f0).mean()))

    flicker = float(np.std(diffs)) if diffs else 0.0
    strobe = float(np.mean(reversals)) if reversals else 0.0
    mean_motion = float(np.mean(diffs)) if diffs else 0.0
    flicker_penalty = min(100.0, max(flicker * 2.5, strobe * 1.4))
    smoothness = max(15.0, min(98.0, 96.0 - flicker * 1.8 - strobe * 0.65 - max(0.0, 0.8 - mean_motion) * 2.5))
    return {
        "valid_video": True,
        "frame_count": len(frames),
        "scene_cuts_detected": scene_cuts,
        "first_frame_rgb": first_frame_rgb,
        "sampled_frames_rgb": sampled_frames_rgb,
        "motion_smoothness": round(smoothness, 2),
        "temporal_flickering_penalty": round(flicker_penalty, 2),
        "dynamic_degree": round(min(100.0, mean_motion * 8.0), 2),
        "subject_consistency": round(max(35.0, 95.0 - strobe * 0.8), 2),
    }


def compute_reference_color_similarity(asset_path: Path | None, reference_path: Path | None) -> float:
    """Computes RGB histogram cosine similarity (0-100) between generated visual and character/product reference."""
    if not asset_path or not reference_path or not asset_path.exists() or not reference_path.exists():
        return 80.0
    try:
        im1 = cv2.imread(str(asset_path))
        im2 = cv2.imread(str(reference_path))
        if im1 is None or im2 is None:
            return 80.0
        h1 = cv2.calcHist([im1], [0, 1, 2], None, [8, 8, 8], [0, 256, 0, 256, 0, 256]).flatten()
        h2 = cv2.calcHist([im2], [0, 1, 2], None, [8, 8, 8], [0, 256, 0, 256, 0, 256]).flatten()
        denom = float(np.linalg.norm(h1) * np.linalg.norm(h2)) + 1e-9
        sim = float(np.dot(h1, h2) / denom)
        return round(max(0.0, min(100.0, sim * 100.0)), 2)
    except Exception:
        return 80.0
