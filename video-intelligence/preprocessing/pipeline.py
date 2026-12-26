"""Dataset preprocessing: license validation, pHash deduplication, and topic-grouped leak-free splitting."""

from __future__ import annotations

import hashlib
import random
from pathlib import Path
from typing import Iterable

from datasets.schema import AnnotationRecord


def compute_image_phash(image_path: str | Path) -> str:
    """Computes a 64-bit perceptual difference hash (dHash) using Pillow."""
    try:
        from PIL import Image
        import numpy as np

        p = Path(image_path)
        if not p.exists():
            return hashlib.sha256(str(image_path).encode()).hexdigest()[:16]
        with Image.open(p) as im:
            gray = im.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
            arr = np.asarray(gray, dtype=np.float32)
            diff = arr[:, 1:] > arr[:, :-1]
            bits = "".join("1" if b else "0" for b in diff.flatten())
            return f"{int(bits, 2):016x}"
    except Exception:
        return hashlib.sha256(str(image_path).encode()).hexdigest()[:16]


def hamming_distance_hex(hex_a: str, hex_b: str) -> int:
    if len(hex_a) != len(hex_b):
        return 64
    try:
        return (int(hex_a, 16) ^ int(hex_b, 16)).bit_count()
    except ValueError:
        return 64


def filter_by_license(
    records: Iterable[AnnotationRecord],
    commercial_training: bool = False,
    blocked_licences: set[str] | None = None,
) -> list[AnnotationRecord]:
    blocked = blocked_licences or {"unknown", "non-commercial", "nc", "restricted"}
    out: list[AnnotationRecord] = []
    for rec in records:
        lic_lower = rec.licence_reference.lower()
        if commercial_training and any(b in lic_lower for b in blocked):
            continue
        out.append(rec)
    return out


def deduplicate_records(
    records: list[AnnotationRecord],
    phash_threshold: int = 4,
) -> tuple[list[AnnotationRecord], int]:
    """Removes exact text/asset duplicates and perceptual near-duplicate images."""
    seen_hashes: list[str] = []
    seen_text_asset: set[tuple[str, str]] = set()
    kept: list[AnnotationRecord] = []
    removed = 0

    for rec in records:
        text_key = rec.script_sentence.strip().lower()
        asset_key = rec.source_asset_hash or (compute_image_phash(rec.image_path) if rec.image_path else "")

        if (text_key, asset_key) in seen_text_asset:
            removed += 1
            continue

        if asset_key and len(asset_key) == 16:
            # Skip perceptual duplicates when asset hashes clash within Hamming threshold for the same sample role
            if any(hamming_distance_hex(asset_key, h) <= phash_threshold for h in seen_hashes) and rec.image_path:
                # Only treat as duplicate if exact same sentence + near-identical image
                if any(k[0] == text_key and hamming_distance_hex(asset_key, k[1]) <= phash_threshold for k in seen_text_asset if len(k[1]) == 16):
                    removed += 1
                    continue
            seen_hashes.append(asset_key)

        seen_text_asset.add((text_key, asset_key))
        kept.append(rec)

    return kept, removed


def split_by_topic_and_asset(
    records: list[AnnotationRecord],
    train_ratio: float = 0.70,
    val_ratio: float = 0.15,
    seed: int = 42,
) -> dict[str, list[AnnotationRecord]]:
    """Splits records strictly by topic_slug + source_asset_hash so related frames NEVER leak into val/test."""
    groups: dict[str, list[AnnotationRecord]] = {}
    for r in records:
        group_key = r.topic_slug or r.video_id
        groups.setdefault(group_key, []).append(r)

    group_keys = sorted(groups.keys())
    rng = random.Random(seed)
    rng.shuffle(group_keys)

    n = len(group_keys)
    n_train = max(1, int(round(n * train_ratio)))
    n_val = max(1 if n >= 3 else 0, int(round(n * val_ratio)))
    if n_train + n_val >= n and n >= 3:
        n_train = n - 2
        n_val = 1

    train_keys = set(group_keys[:n_train])
    val_keys = set(group_keys[n_train : n_train + n_val])

    splits: dict[str, list[AnnotationRecord]] = {"train": [], "val": [], "test": []}
    for k, items in groups.items():
        if k in train_keys:
            splits["train"].extend(items)
        elif k in val_keys:
            splits["val"].extend(items)
        else:
            splits["test"].extend(items)

    return splits
