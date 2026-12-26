"""Audience Retention Analytics Telemetry Store (Phase 3 - clean separation from visual quality scores)."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


class RetentionStore:
    """Persists measured video audience analytics separately from synthetic/visual scores."""

    def __init__(self, base_dir: Path) -> None:
        self.ret_dir = base_dir / "data" / "retention"
        self.ret_dir.mkdir(parents=True, exist_ok=True)
        self.events_file = self.ret_dir / "retention_events.jsonl"

    def record_event(self, payload: dict[str, Any]) -> dict[str, Any]:
        event = {
            "event_id": f"ret_{uuid.uuid4().hex[:10]}",
            "project_id": str(payload.get("project_id") or ""),
            "topic_slug": str(payload.get("topic_slug") or "general"),
            "visual_style": str(payload.get("visual_style") or "cinematic_explainer"),
            "first_3s_retention": max(0.0, min(1.0, float(payload.get("first_3s_retention", 0.0)))),
            "completion_rate": max(0.0, min(1.0, float(payload.get("completion_rate", 0.0)))),
            "avg_watch_duration_sec": max(0.0, float(payload.get("avg_watch_duration_sec", 0.0))),
            "rewatch_rate": max(0.0, min(1.0, float(payload.get("rewatch_rate", 0.0)))),
            "scene_dropoff": payload.get("scene_dropoff") or {},
            "recorded_at": datetime.now(timezone.utc).isoformat(),
        }
        with self.events_file.open("a", encoding="utf-8") as f:
            f.write(json.dumps(event) + "\n")
        return event

    def summarize(self) -> dict[str, Any]:
        if not self.events_file.exists():
            return {"total_events": 0, "avg_first_3s_retention": None, "avg_completion_rate": None, "by_style": {}}
        events = []
        for raw in self.events_file.read_text("utf-8").splitlines():
            if raw.strip():
                try:
                    events.append(json.loads(raw))
                except Exception:
                    continue
        if not events:
            return {"total_events": 0, "avg_first_3s_retention": None, "avg_completion_rate": None, "by_style": {}}

        avg_3s = round(sum(e["first_3s_retention"] for e in events) / len(events), 4)
        avg_comp = round(sum(e["completion_rate"] for e in events) / len(events), 4)
        avg_watch = round(sum(e["avg_watch_duration_sec"] for e in events) / len(events), 2)
        by_style: dict[str, dict[str, float]] = {}
        grouped: dict[str, list[dict[str, Any]]] = {}
        for e in events:
            grouped.setdefault(e["visual_style"], []).append(e)
        for st, grp in grouped.items():
            by_style[st] = {
                "count": len(grp),
                "avg_first_3s_retention": round(sum(x["first_3s_retention"] for x in grp) / len(grp), 4),
                "avg_completion_rate": round(sum(x["completion_rate"] for x in grp) / len(grp), 4),
            }
        return {
            "total_events": len(events),
            "avg_first_3s_retention": avg_3s,
            "avg_completion_rate": avg_comp,
            "avg_watch_duration_sec": avg_watch,
            "by_style": by_style,
        }
