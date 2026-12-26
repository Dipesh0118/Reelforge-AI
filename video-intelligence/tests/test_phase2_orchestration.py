"""Phase 2 FastAPI operation contract, token authentication, and real OpenCV video evaluation tests."""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
from fastapi.testclient import TestClient

import api.main as api_main
from decision_engine.orchestrator import VideoIntelligenceEngine
from feedback.vdpd_store import VDPDStore
from models.registry import ModelRegistry


def _write_test_mp4(path: Path, *, flicker: bool) -> None:
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(path), fourcc, 10.0, (180, 320))
    for idx in range(12):
        frame = np.zeros((320, 180, 3), dtype=np.uint8)
        if flicker and idx % 2 == 1:
            frame[:, :] = (255, 255, 255)
        else:
            frame[:, :] = (230, 244, 254)
            cx = 90 + (idx if not flicker else idx * 15)
            cv2.circle(frame, (cx % 180, 145), 42, (2, 132, 199), -1)
        writer.write(frame)
    writer.release()


def test_phase2_operation_contracts_and_real_video_evaluation(tmp_path: Path, monkeypatch) -> None:
    import hashlib
    import json

    monkeypatch.setattr(api_main, "BASE_DIR", tmp_path)
    monkeypatch.setattr(api_main, "vdpd_store", VDPDStore(tmp_path))
    monkeypatch.setattr(api_main, "registry", ModelRegistry(tmp_path))
    monkeypatch.setattr(api_main, "engine", VideoIntelligenceEngine(tmp_path))
    monkeypatch.setenv("VIDEO_INTELLIGENCE_API_TOKEN", "secret-phase2-token")
    (tmp_path / "auth-clients.json").write_text(
        json.dumps(
            {
                "clients": [
                    {
                        "clientId": "phase2_test_client",
                        "tokenHash": hashlib.sha256(b"phase2-client-token-24chars").hexdigest(),
                        "active": True,
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    client = TestClient(api_main.app)

    # Unauthorized without valid X-Intelligence-Token + X-Client-Id + X-Client-Token
    unauth = client.post(
        "/api/v1/orchestrate/analyze-script",
        json={"request_id": "req_0", "project_id": "p0", "script": {"content": "Your brain lies to you."}},
    )
    assert unauth.status_code == 401

    wrong_client = client.post(
        "/api/v1/orchestrate/analyze-script",
        headers={"X-Intelligence-Token": "secret-phase2-token", "X-Client-Id": "phase2_test_client", "X-Client-Token": "wrong"},
        json={"request_id": "req_0", "project_id": "p0", "script": {"content": "Your brain lies to you."}},
    )
    assert wrong_client.status_code == 401

    headers = {
        "X-Intelligence-Token": "secret-phase2-token",
        "X-Client-Id": "phase2_test_client",
        "X-Client-Token": "phase2-client-token-24chars",
    }

    # Operation: ANALYZE_SCRIPT
    res_script = client.post(
        "/api/v1/orchestrate/analyze-script",
        headers=headers,
        json={
            "request_id": "req_001",
            "project_id": "project_001",
            "operation": "ANALYZE_SCRIPT",
            "script": {
                "title": "Your brain lies to you",
                "content": "Your brain reconstructs your memories. Hospital doctors switch to radio communication.",
                "duration_seconds": 30.0,
            },
            "preferences": {"visual_style": "cinematic_3d", "has_reference_images": False},
            "constraints": {"allow_stock_footage": True, "allow_ai_images": True, "allow_ai_video": True},
        },
    )
    assert res_script.status_code == 200
    body = res_script.json()
    assert len(body["result"]["scenes"]) == 2
    assert body["result"]["scenes"][0]["op"] in {"GENERATE_VIDEO", "GENERATE_IMAGE", "SEARCH_ASSET", "REUSE_REFERENCE"}

    # Real smooth MP4 evaluation
    smooth_mp4 = tmp_path / "smooth.mp4"
    flicker_mp4 = tmp_path / "flicker.mp4"
    _write_test_mp4(smooth_mp4, flicker=False)
    _write_test_mp4(flicker_mp4, flicker=True)

    eval_ok = client.post(
        "/api/v1/orchestrate/evaluate-scene",
        headers=headers,
        json={
            "request_id": "eval_1",
            "project_id": "project_001",
            "scene_id": "scene_001",
            "script_context": {"narration": "Your brain reconstructs your memories glowing sphere."},
            "generated_asset": {
                "asset_id": "asset_smooth",
                "asset_type": "video",
                "storage_uri": str(smooth_mp4),
                "description": "glowing brain neural sphere reconstructs memories",
                "duration_seconds": 3.5,
                "width": 1080,
                "height": 1920,
            },
            "expected": {"required_subjects": ["brain"]},
        },
    )
    assert eval_ok.status_code == 200
    assert eval_ok.json()["decision"]["motion_quality"]["flicker_detected"] is False

    # Flickering MP4 must fail Temporal gate cleanly
    eval_bad = client.post(
        "/api/v1/orchestrate/evaluate-scene",
        headers=headers,
        json={
            "request_id": "eval_2",
            "project_id": "project_001",
            "scene_id": "scene_001",
            "script_context": {"narration": "Your brain reconstructs your memories glowing sphere."},
            "generated_asset": {
                "asset_id": "asset_flicker",
                "asset_type": "video",
                "storage_uri": str(flicker_mp4),
                "description": "glowing brain neural sphere reconstructs memories",
                "duration_seconds": 3.5,
                "width": 1080,
                "height": 1920,
            },
            "expected": {"required_subjects": ["brain"]},
        },
    )
    assert eval_bad.status_code == 200
    bad_dec = eval_bad.json()["decision"]
    assert bad_dec["motion_quality"]["flicker_detected"] is True
    assert bad_dec["approved"] is False
    assert bad_dec["op"] in {"REPAIR_ASSET", "REGENERATE"}
