"""Proprietary VideoDirector-Preference Dataset (VDPD) Persistence & Export Store."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from datasets.schema import RejectionReason, VDPDRecord


class VDPDStore:
    """Persists verified creator feedback cleanly separated from model predictions."""

    def __init__(self, base_dir: Path) -> None:
        self.base_dir = base_dir
        self.vdpd_dir = base_dir / "data" / "vdpd"
        self.annotations_dir = base_dir / "data" / "annotations"
        self.vdpd_dir.mkdir(parents=True, exist_ok=True)
        self.annotations_dir.mkdir(parents=True, exist_ok=True)
        self.vdpd_file = self.vdpd_dir / "vdpd_preferences.jsonl"
        self.preventive_rules_file = self.vdpd_dir / "preventive_rules.json"
        self.rejections_file = self.annotations_dir / "rejection_reasons.jsonl"
        self.prefs_export_file = self.annotations_dir / "image_preferences.jsonl"

    def _update_preventive_rules(self, record: VDPDRecord) -> list[dict[str, Any]]:
        if not record.rejection_reasons and not record.replacement_prompt:
            return self.get_preventive_rules()
        rules = self.get_preventive_rules()
        by_code = {r["code"]: r for r in rules}
        reason_map = {
            "wrong_subject": ("Require explicit focal subject verification before approving scene", "unrelated_subject"),
            "does_not_match_narration": ("Anchor search keywords and visual prompt directly to spoken narration verbs", "off_topic_stock"),
            "poor_composition": ("Enforce vertical 9:16 safe-zone framing without clipped edges or dark middle cards", "cropped_subject"),
            "unwanted_text_or_watermark": ("Reject border text, stock logos, and overlay watermarks strictly", "watermark"),
            "scientific_inaccuracy": ("Require verified literal scientific mechanism representation", "scientifically_wrong"),
            "poor_visual_clarity": ("Reject blurry, low-res (<480px), or dark low-contrast visuals", "blurry_low_res"),
        }
        now = datetime.now(timezone.utc).isoformat()
        for reason in record.rejection_reasons:
            code = reason.value if isinstance(reason, RejectionReason) else str(reason)
            suggestion, neg_tok = reason_map.get(code, (f"Prevent recurring {code} issue", code))
            existing = by_code.get(code)
            if existing:
                existing["occurrences"] = int(existing.get("occurrences", 1)) + 1
                existing["updated_at"] = now
            else:
                by_code[code] = {
                    "code": code,
                    "suggestion": suggestion,
                    "negative_token": neg_tok,
                    "occurrences": 1,
                    "updated_at": now,
                }
        updated = sorted(by_code.values(), key=lambda x: x["occurrences"], reverse=True)[:24]
        self.preventive_rules_file.write_text(json.dumps(updated, indent=2), encoding="utf-8")
        return updated

    def get_preventive_rules(self) -> list[dict[str, Any]]:
        if not self.preventive_rules_file.exists():
            return []
        try:
            parsed = json.loads(self.preventive_rules_file.read_text("utf-8"))
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return []

    def append_feedback(self, record: VDPDRecord) -> VDPDRecord:
        if not record.sample_id:
            record.sample_id = f"vdpd_{uuid.uuid4().hex[:10]}"
        if not record.created_at:
            record.created_at = datetime.now(timezone.utc).isoformat()

        # Guarantee strict provenance: feedback from human review is verified ground truth
        record.annotation_source = "human_verified"
        record.verified_label = True

        with self.vdpd_file.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record.model_dump(mode="json")) + "\n")

        if record.rejection_reasons:
            rej_entry = {
                "sample_id": record.sample_id,
                "topic_slug": record.topic_slug,
                "script_sentence": record.script_sentence,
                "rejected_candidates": record.rejected_candidates,
                "rejection_reasons": [r.value if isinstance(r, RejectionReason) else str(r) for r in record.rejection_reasons],
                "replacement_prompt": record.replacement_prompt,
                "reviewer_id": record.reviewer_id,
                "annotation_source": "human_verified",
                "verified_label": True,
                "created_at": record.created_at,
            }
            with self.rejections_file.open("a", encoding="utf-8") as f:
                f.write(json.dumps(rej_entry) + "\n")

        self._update_preventive_rules(record)
        return record

    def load_records(self) -> list[VDPDRecord]:
        if not self.vdpd_file.exists():
            return []
        records: list[VDPDRecord] = []
        for line in self.vdpd_file.read_text("utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                records.append(VDPDRecord(**json.loads(line)))
            except Exception:
                continue
        return records

    def export_pairwise_training_data(self) -> dict[str, Any]:
        """Exports human-verified pairwise comparisons (chosen > rejected) for M9 & ranker retraining."""
        records = self.load_records()
        pairs: list[dict[str, Any]] = []
        rejection_counts: dict[str, int] = {}

        for rec in records:
            for r in rec.rejection_reasons:
                key = r.value if isinstance(r, RejectionReason) else str(r)
                rejection_counts[key] = rejection_counts.get(key, 0) + 1

            by_id = {str(c.get("candidate_id")): c for c in rec.visual_candidates}
            chosen = by_id.get(rec.selected_candidate)
            if not chosen:
                continue

            for cid, cand in by_id.items():
                if cid == rec.selected_candidate:
                    continue
                if rec.rejected_candidates and cid not in rec.rejected_candidates:
                    continue
                pairs.append(
                    {
                        "sample_id": rec.sample_id,
                        "topic_slug": rec.topic_slug,
                        "script_sentence": rec.script_sentence,
                        "preferred": chosen,
                        "rejected": cand,
                        "label": 1.0,
                        "annotation_source": "human_verified",
                        "verified_label": True,
                    }
                )

        with self.prefs_export_file.open("w", encoding="utf-8") as f:
            for p in pairs:
                f.write(json.dumps(p) + "\n")

        approved_count = sum(1 for r in records if r.approved_final_scene)
        regen_count = sum(1 for r in records if r.regeneration_required)
        return {
            "total_reviews": len(records),
            "pairwise_examples_exported": len(pairs),
            "human_approval_rate": round(approved_count / len(records), 4) if records else None,
            "regeneration_rate": round(regen_count / len(records), 4) if records else None,
            "rejection_reason_counts": rejection_counts,
            "export_path": str(self.prefs_export_file),
        }
