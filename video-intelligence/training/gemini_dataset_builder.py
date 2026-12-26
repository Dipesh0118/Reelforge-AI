"""Gemini-powered synthetic training dataset builder for strengthening M1-M6 & M9.

Generates diverse labeled scene representations and positive/negative visual candidates
using the configured GEMINI_API_KEY + GEMINI_API_BASE_URL from environment variables.
Strictly labels provenance as `annotation_source="gemini_synthetic"` (`verified_label=False`)
so human VDPD ground truth (`human_verified`) remains isolated.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

import httpx

from datasets.schema import AnnotationRecord, EmotionLabel, VisualCategory
from preprocessing.pipeline import compute_image_phash
from training.bootstrap_corpus import _make_seed_png


_VALID_VISUAL_TYPES = [v.value for v in VisualCategory if v != VisualCategory.SPLIT_SCREEN]
_VALID_EMOTIONS = [e.value for e in EmotionLabel]
_VALID_ROLES = ["hook", "setup", "build", "proof", "twist", "reveal", "scientific_explanation", "cta"]

_TOPIC_BANK = [
    "Why deep work triples productivity without working longer hours",
    "What happens to your body 24 hours after quitting sugar",
    "How high-frequency algorithms spot market crashes milliseconds early",
    "Why airplane windows are round instead of square",
    "How quantum encryption stops eavesdropping using photon physics",
    "Why memories change every single time you recall them",
    "How desert beetles harvest drinking water out of thin air",
    "Why smartphone blue light delays melatonin release by 90 minutes",
    "How dark patterns inside checkout apps trick impulsive spending",
    "Why astronauts grow two inches taller in microgravity orbit",
    "How neural networks compress millions of images into geometry",
    "Why compound interest explodes only in the final decade",
]


def _load_env(base_dir: Path) -> None:
    for env_path in (base_dir.parent / ".env.local", base_dir.parent / ".env", base_dir / ".env"):
        if not env_path.exists():
            continue
        for raw in env_path.read_text("utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


def _slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")[:44] or "gemini_topic"


def _extract_json_array(raw_text: str) -> list[dict[str, Any]]:
    raw_text = raw_text.strip()
    try:
        parsed = json.loads(raw_text)
        return parsed if isinstance(parsed, list) else []
    except Exception:
        pass
    start = raw_text.find("[")
    end = raw_text.rfind("]")
    if start >= 0 and end > start:
        try:
            parsed = json.loads(raw_text[start : end + 1])
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return []
    return []


def enrich_dataset_with_gemini(base_dir: Path, topics_count: int = 6) -> dict[str, Any]:
    """Calls Gemini Flash to synthesize labeled scene samples and negative distractors."""
    _load_env(base_dir)
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    base_url = os.environ.get("GEMINI_API_BASE_URL", "").strip().rstrip("/")
    model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()

    if not api_key or not base_url:
        return {
            "ok": False,
            "added_records": 0,
            "error": "GEMINI_API_KEY or GEMINI_API_BASE_URL missing in environment.",
        }

    out_dir = base_dir / "data" / "gemini_enriched"
    out_dir.mkdir(parents=True, exist_ok=True)
    jsonl_path = out_dir / "annotations.jsonl"
    existing_ids: set[str] = set()
    if jsonl_path.exists():
        for line in jsonl_path.read_text("utf-8").splitlines():
            if not line.strip():
                continue
            try:
                existing_ids.add(json.loads(line)["sample_id"])
            except Exception:
                continue

    selected_topics = _TOPIC_BANK[: max(1, min(len(_TOPIC_BANK), topics_count))]
    chunk_size = 3
    all_items: list[dict[str, Any]] = []
    errors: list[str] = []
    endpoint = f"{base_url}/{model}:generateContent"

    for c_start in range(0, len(selected_topics), chunk_size):
        chunk_topics = selected_topics[c_start : c_start + chunk_size]
        target_items = len(chunk_topics) * 2
        prompt = (
            f"Generate a JSON array of {target_items} short-form Reels/Shorts scene training items across:\n"
            + "\n".join(f"- {t}" for t in chunk_topics)
            + "\nSpread visual_type evenly across: "
            + ", ".join(_VALID_VISUAL_TYPES)
            + "\nSpread emotion evenly across: "
            + ", ".join(_VALID_EMOTIONS)
            + "\nEach JSON object must contain ONLY keys:\n"
            + '{"topic":str,"scene_role":one of ' + json.dumps(_VALID_ROLES) + ','
            + '"emotion":one of ' + json.dumps(_VALID_EMOTIONS) + ','
            + '"visual_type":one of ' + json.dumps(_VALID_VISUAL_TYPES) + ','
            + '"script_sentence":str (10-20 words),'
            + '"good_visual_desc":str (clear vertical 9:16 subject+lighting),'
            + '"bad_visual_desc":str (off-topic blurry watermarked mismatch),'
            + '"relevance_score":number (84-96),'
            + '"aesthetic_score":number (82-95),'
            + '"composition_score":number (84-96)}'
            + "\nReturn ONLY valid JSON array, zero markdown fences."
        )
        try:
            resp = httpx.post(
                endpoint,
                headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
                json={
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"temperature": 0.4, "maxOutputTokens": 1800},
                },
                timeout=45.0,
            )
            if resp.status_code != 200:
                errors.append(f"Gemini HTTP {resp.status_code}: {resp.text[:160]}")
                continue
            data = resp.json()
            raw_text = (
                data.get("candidates", [{}])[0]
                .get("content", {})
                .get("parts", [{}])[0]
                .get("text", "")
            )
            parsed = _extract_json_array(raw_text)
            if parsed:
                all_items.extend(parsed)
        except Exception as exc:
            errors.append(str(exc))

    items = all_items
    if not items:
        return {"ok": False, "added_records": 0, "error": "; ".join(errors) or "Gemini returned empty JSON."}

    added_lines: list[str] = []
    added_count = 0
    fixtures_dir = out_dir / "fixtures"

    for idx, item in enumerate(items):
        try:
            topic = str(item.get("topic") or selected_topics[idx % len(selected_topics)]).strip()
            slug = f"gem_{_slugify(topic)}"
            sentence = str(item.get("script_sentence") or "").strip()
            good_desc = str(item.get("good_visual_desc") or "").strip()
            bad_desc = str(item.get("bad_visual_desc") or "unrelated stock blur watermark").strip()
            if len(sentence) < 12 or len(good_desc) < 8:
                continue

            vt_raw = str(item.get("visual_type") or "cinematic_3d")
            vt = vt_raw if vt_raw in _VALID_VISUAL_TYPES else "cinematic_3d"
            em_raw = str(item.get("emotion") or "curiosity")
            em = em_raw if em_raw in _VALID_EMOTIONS else "curiosity"
            role = str(item.get("scene_role") or "build")
            if role not in _VALID_ROLES:
                role = "build"

            uid = hashlib.sha256(f"{slug}:{sentence}".encode("utf-8")).hexdigest()[:10]
            pos_id = f"gem_{uid}_pos"
            neg_id = f"gem_{uid}_neg"
            if pos_id in existing_ids:
                continue
            existing_ids.add(pos_id)

            good_img = fixtures_dir / f"{pos_id}.png"
            bad_img = fixtures_dir / f"{neg_id}.png"
            _make_seed_png(good_img, mode="bright_vertical_clean", size=(360, 640), seed_val=idx + 100)
            _make_seed_png(bad_img, mode="cluttered_blurry_landscape", size=(480, 270), seed_val=idx + 200)

            good_hash = compute_image_phash(good_img) or f"gem_g_{uid}"
            bad_hash = compute_image_phash(bad_img) or f"gem_b_{uid}"

            rel = max(80.0, min(98.0, float(item.get("relevance_score", 90.0))))
            aes = max(80.0, min(98.0, float(item.get("aesthetic_score", 88.0))))
            comp = max(80.0, min(98.0, float(item.get("composition_score", 90.0))))

            pos_rec = AnnotationRecord(
                sample_id=pos_id,
                video_id=f"vid_{slug}",
                scene_id=f"sc_{uid}_1",
                topic_slug=slug,
                source_asset_hash=good_hash,
                script_sentence=sentence,
                surrounding_context=f"{good_desc} {vt} {em}",
                scene_role=role,
                emotion=EmotionLabel(em),
                visual_type=VisualCategory(vt),
                image_path=str(good_img),
                relevance_score=rel,
                aesthetic_score=aes,
                clarity_score=91.0,
                composition_score=comp,
                attention_score=89.0,
                emotional_alignment_score=90.0,
                continuity_score=87.0,
                human_preference=1.0,
                selected_candidate="good",
                annotation_source="gemini_synthetic",
                licence_reference="CC0-1.0",
                verified_label=False,
            )
            neg_rec = AnnotationRecord(
                sample_id=neg_id,
                video_id=f"vid_{slug}",
                scene_id=f"sc_{uid}_2",
                topic_slug=slug,
                source_asset_hash=bad_hash,
                script_sentence=sentence,
                surrounding_context=bad_desc,
                scene_role=role,
                emotion=EmotionLabel(em),
                visual_type=VisualCategory(vt),
                image_path=str(bad_img),
                relevance_score=22.0 + (idx % 12),
                aesthetic_score=31.0 + (idx % 10),
                clarity_score=28.0 + (idx % 10),
                composition_score=30.0 + (idx % 12),
                attention_score=32.0,
                emotional_alignment_score=29.0,
                continuity_score=34.0,
                human_preference=0.0,
                selected_candidate="good",
                annotation_source="gemini_synthetic",
                licence_reference="CC0-1.0",
                verified_label=False,
            )

            added_lines.append(pos_rec.model_dump_json())
            added_lines.append(neg_rec.model_dump_json())
            added_count += 2
        except Exception:
            continue

    if added_lines:
        with jsonl_path.open("a", encoding="utf-8") as f:
            f.write("\n".join(added_lines) + "\n")

    return {
        "ok": True,
        "added_records": added_count,
        "dataset_path": str(jsonl_path),
        "total_existing_ids": len(existing_ids),
    }


def load_gemini_enriched_records(base_dir: Path) -> tuple[list[AnnotationRecord], list[dict[str, Any]], list[dict[str, Any]]]:
    """Loads persisted Gemini-enriched records + synthesized continuity/pairwise records."""
    jsonl_path = base_dir / "data" / "gemini_enriched" / "annotations.jsonl"
    if not jsonl_path.exists():
        return [], [], []

    annotations: list[AnnotationRecord] = []
    continuity_pairs: list[dict[str, Any]] = []
    pairwise_prefs: list[dict[str, Any]] = []

    by_scene_pair: dict[str, list[AnnotationRecord]] = {}
    for raw in jsonl_path.read_text("utf-8").splitlines():
        if not raw.strip():
            continue
        try:
            rec = AnnotationRecord.model_validate_json(raw)
            annotations.append(rec)
            pair_key = rec.sample_id.rsplit("_", 1)[0]
            by_scene_pair.setdefault(pair_key, []).append(rec)
        except Exception:
            continue

    for recs in by_scene_pair.values():
        pos = next((r for r in recs if (r.human_preference or 0.0) >= 0.5), None)
        neg = next((r for r in recs if (r.human_preference or 0.0) < 0.5), None)
        if not pos or not neg:
            continue
        good_dims = {
            "relevance": float(pos.relevance_score or 90.0),
            "aesthetic": float(pos.aesthetic_score or 88.0),
            "clarity": float(pos.clarity_score or 90.0),
            "composition": float(pos.composition_score or 89.0),
            "attention": float(pos.attention_score or 88.0),
            "emotional_alignment": float(pos.emotional_alignment_score or 89.0),
            "continuity": float(pos.continuity_score or 87.0),
            "novelty": 79.0,
        }
        bad_dims = {
            "relevance": float(neg.relevance_score or 25.0),
            "aesthetic": float(neg.aesthetic_score or 32.0),
            "clarity": float(neg.clarity_score or 30.0),
            "composition": float(neg.composition_score or 31.0),
            "attention": float(neg.attention_score or 32.0),
            "emotional_alignment": float(neg.emotional_alignment_score or 29.0),
            "continuity": float(neg.continuity_score or 35.0),
            "novelty": 46.0,
        }
        pairwise_prefs.append(
            {
                "topic_slug": pos.topic_slug,
                "a_dims": good_dims,
                "b_dims": bad_dims,
                "a_preferred": 1.0,
                "description_a": pos.surrounding_context,
                "description_b": neg.surrounding_context,
            }
        )
        continuity_pairs.append(
            {
                "topic_slug": pos.topic_slug,
                "prev_type": pos.visual_type.value,
                "cur_type": pos.visual_type.value,
                "prev_rgb": [224, 240, 252],
                "cur_rgb": [210, 232, 248],
                "same_char": True,
                "continuity_score": 88.0,
            }
        )

    return annotations, continuity_pairs, pairwise_prefs


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    res = enrich_dataset_with_gemini(root, topics_count=8)
    print(json.dumps(res, indent=2))
