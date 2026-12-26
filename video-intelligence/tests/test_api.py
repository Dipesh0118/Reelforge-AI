"""FastAPI end-to-end API contract tests across all 11 required blueprint endpoints (isolated tmp_path)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

import api.main as api_main
from decision_engine.orchestrator import VideoIntelligenceEngine
from feedback.vdpd_store import VDPDStore
from models.registry import ModelRegistry


def test_all_11_endpoints_end_to_end(tmp_path: Path, monkeypatch) -> None:
    import hashlib
    import json

    monkeypatch.setattr(api_main, "BASE_DIR", tmp_path)
    monkeypatch.setattr(api_main, "vdpd_store", VDPDStore(tmp_path))
    monkeypatch.setattr(api_main, "registry", ModelRegistry(tmp_path))
    monkeypatch.setattr(api_main, "engine", VideoIntelligenceEngine(tmp_path))
    api_main.train_jobs.clear()

    monkeypatch.setenv("VIDEO_INTELLIGENCE_API_TOKEN", "test-ml-service-secret-999")
    (tmp_path / "auth-clients.json").write_text(
        json.dumps(
            {
                "clients": [
                    {
                        "clientId": "test_client",
                        "tokenHash": hashlib.sha256(b"test-client-token-1234567890").hexdigest(),
                        "active": True,
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    auth_hdrs = {
        "X-Intelligence-Token": "test-ml-service-secret-999",
        "X-Client-Id": "test_client",
        "X-Client-Token": "test-client-token-1234567890",
    }

    client = TestClient(api_main.app)

    # 0. Verify fail-closed 401 when unauthenticated
    assert client.get("/api/v1/health").status_code == 401

    # 1. Health
    r_health = client.get("/api/v1/health", headers=auth_hdrs)
    assert r_health.status_code == 200
    assert r_health.json()["status"] == "ok"

    # 2. Datasets
    r_ds = client.get("/api/v1/datasets", headers=auth_hdrs)
    assert r_ds.status_code == 200
    assert r_ds.json()["fixed_benchmark_scripts"] == 100

    # 3. Analyze Script
    r_script = client.post(
        "/api/v1/analyze-script",
        headers=auth_hdrs,
        json={
            "script_text": "# YOUR BRAIN IS LYING\n## SCENE 1 — THE HOOK\n**Voiceover:** \"Right now your brain is hiding reality.\"\n## SCENE 2 — MEMORY\n**Voiceover:** \"Every time you recall a memory, your brain reconstructs it.\"",
            "duration_seconds": 30.0,
        },
    )
    assert r_script.status_code == 200
    assert len(r_script.json()["scenes"]) == 2

    # 4. Analyze Image
    r_img = client.post(
        "/api/v1/analyze-image",
        headers=auth_hdrs,
        json={
            "description": "9:16 vertical bright 3d glowing human brain neural network",
            "reference_narration": "Your brain reconstructs memories",
        },
    )
    assert r_img.status_code == 200
    assert "predictions" in r_img.json()

    # 5. Rank Candidates
    r_rank = client.post(
        "/api/v1/rank-candidates",
        headers=auth_hdrs,
        json={
            "narration": "A person looks into a glowing mirror revealing a neural brain.",
            "must_have": ["mirror", "brain"],
            "candidates": [
                {"candidate_id": "A", "description": "smartphone screen scrolling coffee", "visual_type": "photorealistic"},
                {"candidate_id": "B", "description": "person looking mirror glowing brain neural reflection 9:16", "visual_type": "hybrid"},
            ],
        },
    )
    assert r_rank.status_code == 200
    assert r_rank.json()["selected_candidate"] == "B"

    # 6. Evaluate Scene & 7. Evaluate Video
    r_sc = client.post(
        "/api/v1/evaluate-scene",
        headers=auth_hdrs,
        json={
            "scene_id": "scene_001",
            "narration": "Your brain reconstructs your memory.",
            "visual_description": "glowing brain neural network",
            "on_screen_text": "MEMORY RECONSTRUCTION",
        },
    )
    assert r_sc.status_code == 200
    assert "quality_gates" in r_sc.json()

    r_vid = client.post(
        "/api/v1/evaluate-video",
        headers=auth_hdrs,
        json={
            "scenes": [
                {"scene_id": "s1", "narration": "Look into the mirror.", "visual_description": "person looking mirror", "on_screen_text": "MIRROR TEST"},
                {"scene_id": "s2", "narration": "Your brain fills gaps.", "visual_description": "glowing brain gaps", "on_screen_text": "BRAIN GAPS"},
            ]
        },
    )
    assert r_vid.status_code == 200
    assert r_vid.json()["total_scenes"] == 2

    # 8. Submit Human Feedback (VDPD)
    r_fb = client.post(
        "/api/v1/feedback",
        headers=auth_hdrs,
        json={
            "topic": "Your brain lies to you",
            "script_sentence": "A person is looking into a mirror.",
            "visual_candidates": [
                {"candidate_id": "A", "description": "phone coffee", "human_relevance": 1, "human_aesthetic": 4, "human_clarity": 4},
                {"candidate_id": "B", "description": "mirror reflection brain", "human_relevance": 5, "human_aesthetic": 5, "human_clarity": 5},
            ],
            "selected_candidate": "B",
            "rejected_candidates": ["A"],
            "rejection_reasons": ["wrong_subject"],
            "preference_reason": "Matched mirror reflection accurately",
        },
    )
    assert r_fb.status_code == 200
    assert r_fb.json()["saved"]["annotation_source"] == "human_verified"

    # 9. Train (sync inside test so completion & metrics are verified directly)
    r_tr = client.post("/api/v1/train", headers=auth_hdrs, json={"version_tag": "v_api_test", "run_async": False})
    assert r_tr.status_code == 200
    assert r_tr.json()["status"] == "completed"

    # 10. Models & 11. Model Metrics
    r_mods = client.get("/api/v1/models", headers=auth_hdrs)
    assert r_mods.status_code == 200
    assert r_mods.json()["total_versions"] >= 1

    r_met = client.get("/api/v1/models/metrics", headers=auth_hdrs)
    assert r_met.status_code == 200
    assert "latest" in r_met.json()
