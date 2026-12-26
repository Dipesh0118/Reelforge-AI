"""Phase 3 tests: OpenCLIP embeddings, factual vs metaphor claims, preventive rules, retention telemetry, and MP4 render."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

from decision_engine.asset_inspector import resolve_asset_to_local_temp
from decision_engine.final_qa import inspect_final_mp4
from decision_engine.orchestrator import VideoIntelligenceEngine
from feedback.retention_store import RetentionStore
from feedback.vdpd_store import VDPDStore
from datasets.schema import RejectionReason, VDPDRecord
from inference.script_analyzer import extract_factual_claims
from video_renderer import render_project_to_mp4


def test_openclip_factual_claims_preventive_and_mp4(tmp_path: Path, monkeypatch) -> None:
    # 1. Metaphor vs statistical/literal factual claim separation
    m_type, m_claims = extract_factual_claims("Imagine your backbone like a coiled spring.", "space")
    assert m_type == "hypothetical"
    assert m_claims == []

    s_type, s_claims = extract_factual_claims("Astronauts can lose nearly 1 percent of bone density every month.", "space")
    assert s_type == "statistical"
    assert len(s_claims) == 1 and s_claims[0]["evidence_required"] is True

    # 2. VDPD preventive rules persistence & isolation
    store = VDPDStore(tmp_path)
    store.append_feedback(
        VDPDRecord(
            sample_id="p3_vdpd_1",
            topic="Space spine",
            topic_slug="space_spine",
            script_sentence="Astronauts gain two inches in orbit.",
            scene_role="proof",
            visual_candidates=[{"candidate_id": "bad", "description": "desert road"}],
            selected_candidate="good",
            rejected_candidates=["bad"],
            rejection_reasons=[RejectionReason.WRONG_SUBJECT],
            preference_reason="Show astronaut floating in cabin",
            approved_final_scene=True,
            regeneration_required=True,
        )
    )
    rules = store.get_preventive_rules()
    assert any(r["code"] == "wrong_subject" for r in rules)

    # 3. Retention telemetry store isolated cleanly from VDPD
    ret = RetentionStore(tmp_path)
    ret.record_event({
        "project_id": "proj_test",
        "topic_slug": "space_spine",
        "visual_style": "ml_directed",
        "first_3s_retention": 0.82,
        "completion_rate": 0.65,
        "avg_watch_duration_sec": 45.2,
    })
    summary = ret.summarize()
    assert summary["total_events"] == 1
    assert summary["avg_first_3s_retention"] == 0.82

    # 4. OpenCLIP image-text similarity check on manually labeled visual fixtures
    eng = VideoIntelligenceEngine(tmp_path)
    img_path = tmp_path / "brain_blue.jpg"
    im = Image.new("RGB", (360, 640), (14, 30, 72))
    dr = ImageDraw.Draw(im)
    dr.ellipse([90, 180, 270, 400], fill=(56, 189, 248), outline=(255, 255, 255), width=5)
    im.save(img_path, format="JPEG")

    clip_out = eng.clip.infer({"text": "blue glowing sphere inside dark studio", "image_path": str(img_path), "image_description": "blue glowing sphere"})
    assert clip_out.payload["clip_similarity"] > 0.0
    id_sim = eng.clip.compare_images(str(img_path), str(img_path))
    if eng.clip.weights_available:
        assert id_sim is not None and id_sim >= 98.0

    # 5. Real H.264/AAC MP4 render + frame-level temporal inspection
    mp4_out = tmp_path / "out.mp4"
    rep = render_project_to_mp4(
        tmp_path,
        {
            "id": "proj_mp4_test",
            "scenes": [
                {
                    "id": "s1",
                    "durationSec": 2.2,
                    "startSec": 0.0,
                    "headlineText": "TEST SCENE ONE",
                    "voiceoverText": "Testing real MP4 motion and captions.",
                    "generatedImageUrl": str(img_path),
                    "animation": "ken_burns_zoom",
                    "wordTimings": [{"word": "Testing", "startSec": 0.0, "endSec": 0.5}],
                }
            ],
        },
        mp4_out,
        width=360,
        height=640,
        fps=12,
    )
    assert mp4_out.exists() and rep["file_size_bytes"] > 5000
    assert rep["has_audio"] is True
    assert rep["temporal_verification"]["valid_video"] is True

    # 6. Uploaded reference image to scene matching (M10 + OpenCLIP) & M11 archetype classifier
    import base64
    b64_img = "data:image/jpeg;base64," + base64.b64encode(img_path.read_bytes()).decode("ascii")
    match_res = eng.match_references_to_scenes(
        script_text="Scene 1: glowing blue brain scan inside dark lab.\nScene 2: empty desert highway.",
        references=[{"id": "ref_brain", "name": "brain.jpg", "role": "subject", "dataUrl": b64_img}],
    )
    assert len(match_res["references"]) == 1
    assert len(match_res["references"][0]["matched_scene_indices"]) >= 1
    assert len(match_res["scene_assignments"]) >= 1
    assert match_res["references"][0]["recommended_blend_mode"] in ("hero_cutout", "full_scene", "pip_card", "style_palette")

    arch_pred = eng.m11.predict("3 creator secrets to stop losing retention in the first 2 seconds")
    assert arch_pred["archetype"] in ("fast_listicle", "myth_buster", "hook_story", "visual_explainer", "product_showcase", "cinematic_quote")

    # 7. SSRF & path-traversal security verification
    for bad_uri in (
        "http://127.0.0.1:8001/api/v1/health",
        "http://169.254.169.254/latest/meta-data/",
        "http://localhost:3000/api/jobs",
        str(tmp_path.parent / "nonexistent_outside.jpg"),
    ):
        rp, _ = resolve_asset_to_local_temp(bad_uri, allowed_roots=[tmp_path])
        assert rp is None, f"SSRF/path-traversal check must block {bad_uri}"

    # 8. Canonical sub-beat MP4 render (2 sub-beats + procedural CTA + music) & Final QA Inspector
    hd_mp4 = tmp_path / "hd_subbeat.mp4"
    hd_proj = {
        "id": "proj_hd_qa",
        "targetDurationSec": 7.5,
        "musicMood": "suspense_electronic",
        "scenes": [
            {
                "id": "s1",
                "index": 0,
                "beatType": "hook",
                "durationSec": 2.6,
                "startSec": 0.0,
                "headlineText": "TWO SUB-BEAT HOOK",
                "voiceoverText": "First visual beats here. Second visual cuts cleanly.",
                "sceneImages": [
                    {"url": str(img_path), "keywords": "blue glowing brain", "source": "openverse"},
                    {"url": "", "keywords": "neural connections", "source": "animated_explainer_canvas", "motif": "ai_neural_tech"},
                ],
                "sfx": "bass_drop",
                "wordTimings": [{"word": "First", "startSec": 0.0, "endSec": 0.5}],
            },
            {
                "id": "s2",
                "index": 1,
                "beatType": "cta",
                "durationSec": 2.4,
                "startSec": 2.6,
                "headlineText": "FINAL TAKEAWAY",
                "endScreenText": "LIKE & FOLLOW FOR MORE",
                "voiceoverText": "Could you build this workflow?",
                "generatedImageUrl": None,
                "motif": "kinetic_explainer_stage",
                "sfx": "sparkle",
            },
        ],
    }
    # Test forced outro switch ON (via envBranding fallback / .env.local switch) + custom copyright & Instagram handle
    hd_proj["envBranding"] = {
        "copyrightName": "© CustomBrand",
        "instagramHandle": "@custom_creator",
        "forcedOutroEnabled": True,
        "outroDurationSec": 2.4,
    }
    hd_rep = render_project_to_mp4(tmp_path, hd_proj, hd_mp4, width=720, height=1280, fps=24)
    assert hd_rep["sub_beats_rendered"] == 3
    assert hd_rep["has_music"] is True
    assert hd_rep["has_audio"] is True
    assert hd_rep["forced_outro_rendered"] is True
    assert hd_rep["duration_sec"] >= 7.0  # 5.0s content + 2.4s Thank You outro

    qa_res = inspect_final_mp4(hd_mp4, hd_proj, hd_rep)
    assert qa_res["passed"] is True, f"Final QA failed unexpectedly: {qa_res}"
    assert qa_res["checks"]["ending_quality"] == "PASS"
    assert qa_res["checks"]["blank_frames"] == "PASS"

    # Test forced outro switch OFF via live env var (ENABLE_FORCED_OUTRO=false skips Thank You outro cleanly)
    monkeypatch.setenv("ENABLE_FORCED_OUTRO", "false")
    no_outro_mp4 = tmp_path / "no_outro.mp4"
    hd_proj_off = {**hd_proj, "targetDurationSec": 5.0}
    hd_proj_off.pop("envBranding", None)
    no_outro_rep = render_project_to_mp4(tmp_path, hd_proj_off, no_outro_mp4, width=720, height=1280, fps=24)
    assert no_outro_rep["forced_outro_rendered"] is False
    assert no_outro_rep["duration_sec"] < 6.0
