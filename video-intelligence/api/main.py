"""FastAPI Production Service for the Standalone AI Video Intelligence Engine."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import BackgroundTasks, Body, Depends, FastAPI, Header, HTTPException, Query, Request

from api.schemas import (
    AnalyzeImageRequest,
    AnalyzeScriptRequest,
    EvaluateSceneRequest,
    EvaluateVideoRequest,
    FeedbackSubmissionRequest,
    Phase2AnalyzeScriptRequest,
    Phase2EvaluateAssetRequest,
    PlanSceneRequest,
    RankCandidatesRequest,
    TrainRequest,
)
from datasets.registry import build_and_save_manifests, get_dataset_registry
from datasets.schema import VDPDRecord
from decision_engine.final_qa import inspect_final_mp4
from decision_engine.orchestrator import VideoIntelligenceEngine
from decision_engine.parity_inspector import inspect_preview_export_visual_parity
from decision_engine.research_providers import log_api_exchange
from decision_engine.resource_guard import get_resource_telemetry
from evaluation.benchmark_suite import ensure_fixed_100_benchmark
from feedback.retention_store import RetentionStore
from feedback.vdpd_store import VDPDStore
from models.registry import ModelRegistry
from training.pipeline_runner import run_full_training_pipeline
from video_renderer import render_project_to_mp4

logger = logging.getLogger("video_intelligence")
logging.basicConfig(level=logging.INFO)

BASE_DIR = Path(__file__).resolve().parents[1]


def _load_workspace_env() -> None:
    """Load non-secret / secret env vars from workspace .env.local or .env if unset."""
    for env_path in (BASE_DIR.parent / ".env.local", BASE_DIR.parent / ".env", BASE_DIR / ".env"):
        if not env_path.exists():
            continue
        for raw_line in env_path.read_text("utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val


_load_workspace_env()

app = FastAPI(
    title="AI Video Director — Intelligence Engine API",
    version="1.0.0",
    description="Standalone modular ML intelligence engine for script analysis, visual ranking, quality gates, and VDPD human feedback learning.",
)


@app.middleware("http")
async def unified_api_logging_middleware(request: Request, call_next: Any) -> Any:
    """Log every internal FastAPI request/response via the common secret-redacted logger."""
    t0 = time.monotonic()
    resp = await call_next(request)
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    log_api_exchange(
        provider="fastapi",
        method=request.method,
        url=str(request.url),
        status_code=resp.status_code,
        elapsed_ms=elapsed_ms,
        req_summary=request.url.query or "-",
        res_summary=f"status={resp.status_code}",
    )
    return resp

engine = VideoIntelligenceEngine(BASE_DIR)
vdpd_store = VDPDStore(BASE_DIR)
retention_store = RetentionStore(BASE_DIR)
registry = ModelRegistry(BASE_DIR)
train_jobs: dict[str, dict[str, Any]] = {}


def _verify_client_credentials(client_id: str, client_token: str) -> bool:
    cid = (client_id or "").strip()
    ctok = (client_token or "").strip()
    if not cid or not ctok:
        return False
    cand_hash = hashlib.sha256(ctok.encode("utf-8")).hexdigest()

    for auth_file in (BASE_DIR / "auth-clients.json", BASE_DIR.parent / "data" / "auth-clients.json"):
        if not auth_file.exists():
            continue
        try:
            data = json.loads(auth_file.read_text("utf-8"))
            for client in data.get("clients", []):
                if client.get("active") and client.get("clientId") == cid:
                    if hmac.compare_digest(cand_hash, str(client.get("tokenHash", ""))):
                        return True
        except Exception:
            continue

    env_cid = os.environ.get("STUDIO_CLIENT_ID", "").strip()
    env_ctok = os.environ.get("STUDIO_CLIENT_TOKEN", "").strip()
    if env_cid and env_ctok and cid == env_cid:
        env_hash = hashlib.sha256(env_ctok.encode("utf-8")).hexdigest()
        return hmac.compare_digest(cand_hash, env_hash)
    return False


def verify_service_token(
    x_intelligence_token: str | None = Header(default=None),
    x_client_id: str | None = Header(default=None),
    x_client_token: str | None = Header(default=None),
) -> None:
    expected = os.environ.get("VIDEO_INTELLIGENCE_API_TOKEN", "").strip()
    if not expected or not x_intelligence_token or not hmac.compare_digest(x_intelligence_token.strip(), expected):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Intelligence-Token.")
    if not x_client_id or not x_client_token or not _verify_client_credentials(x_client_id, x_client_token):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Client-Id / X-Client-Token.")


def _execute_training_job(job_id: str, req: TrainRequest) -> None:
    train_jobs[job_id]["status"] = "running"
    try:
        report = run_full_training_pipeline(
            BASE_DIR,
            version_tag=req.version_tag,
            commercial_only=req.commercial_only,
            promote_if_approved=req.promote_if_approved,
        )
        engine.reload_active_models()
        train_jobs[job_id]["status"] = "completed"
        train_jobs[job_id]["report"] = report
    except Exception as exc:
        logger.exception("Training job %s failed", job_id)
        train_jobs[job_id]["status"] = "failed"
        train_jobs[job_id]["error"] = str(exc)


@app.get("/api/v1/health", dependencies=[Depends(verify_service_token)])
def health() -> dict[str, Any]:
    active = registry.get_active_version()
    return {
        "status": "ok",
        "active_model_version": active,
        "models_loaded": bool(active),
        "hardware": engine.hardware.to_dict(),
        "resources": get_resource_telemetry(),
    }


@app.get("/api/v1/datasets", dependencies=[Depends(verify_service_token)])
def list_datasets(
    category: str | None = Query(default=None),
    commercial_only: bool = Query(default=False),
) -> dict[str, Any]:
    build_and_save_manifests(BASE_DIR)
    bench = ensure_fixed_100_benchmark(BASE_DIR)
    reg = get_dataset_registry(BASE_DIR, category=category, commercial_only=commercial_only)
    reg["fixed_benchmark_scripts"] = len(bench)
    return reg


@app.get("/api/v1/models", dependencies=[Depends(verify_service_token)])
def list_models() -> dict[str, Any]:
    return registry.list_models()


@app.get("/api/v1/models/metrics", dependencies=[Depends(verify_service_token)])
def model_metrics() -> dict[str, Any]:
    return registry.compare_latest_vs_previous()


@app.post("/api/v1/analyze-script", dependencies=[Depends(verify_service_token)])
def analyze_script(req: AnalyzeScriptRequest) -> dict[str, Any]:
    res = engine.analyze_script(
        script_text=req.script_text,
        topic=req.topic,
        duration_seconds=req.duration_seconds,
        platform=req.platform,
        audience=req.audience,
        style=req.style,
    )
    return res.model_dump(mode="json")


@app.post("/api/v1/analyze-image", dependencies=[Depends(verify_service_token)])
def analyze_image(req: AnalyzeImageRequest) -> dict[str, Any]:
    if not req.image_path and not req.description:
        raise HTTPException(status_code=400, detail="Provide either image_path or description.")
    return engine.analyze_image(
        image_path=req.image_path,
        description=req.description,
        reference_narration=req.reference_narration,
    )


@app.post("/api/v1/rank-candidates", dependencies=[Depends(verify_service_token)])
def rank_candidates(req: RankCandidatesRequest) -> dict[str, Any]:
    cands = [c.model_dump() for c in req.candidates]
    return engine.rank_candidates(
        narration=req.narration,
        candidates=cands,
        scene_role=req.scene_role,
        emotion=req.emotion,
        must_have=req.must_have,
        must_not_have=req.must_not_have,
        previous_scene=req.previous_scene,
        contains_factual_claim=req.contains_factual_claim,
    )


@app.post("/api/v1/evaluate-scene", dependencies=[Depends(verify_service_token)])
def evaluate_scene(req: EvaluateSceneRequest) -> dict[str, Any]:
    return engine.evaluate_scene(req.model_dump())


@app.post("/api/v1/evaluate-video", dependencies=[Depends(verify_service_token)])
def evaluate_video(req: EvaluateVideoRequest) -> dict[str, Any]:
    return engine.evaluate_video([s.model_dump() for s in req.scenes])


@app.post("/api/v1/feedback", dependencies=[Depends(verify_service_token)])
def submit_feedback(req: FeedbackSubmissionRequest) -> dict[str, Any]:
    slug = req.topic_slug or re.sub(r"[^a-z0-9]+", "_", req.topic.lower()).strip("_")[:48] or "general"
    record = VDPDRecord(
        sample_id=req.sample_id,
        topic=req.topic,
        topic_slug=slug,
        script_sentence=req.script_sentence,
        scene_role=req.scene_role,
        emotion=req.emotion,
        visual_candidates=req.visual_candidates,
        selected_candidate=req.selected_candidate,
        rejected_candidates=req.rejected_candidates,
        rejection_reasons=req.rejection_reasons,
        preference_reason=req.preference_reason,
        replacement_prompt=req.replacement_prompt,
        visual_style_preference=req.visual_style_preference,
        approved_final_scene=req.approved_final_scene,
        regeneration_required=req.regeneration_required,
        reviewer_id=req.reviewer_id,
    )
    saved = vdpd_store.append_feedback(record)
    export_summary = vdpd_store.export_pairwise_training_data()
    return {
        "saved": saved.model_dump(mode="json"),
        "vdpd_summary": export_summary,
    }


@app.post("/api/v1/train", dependencies=[Depends(verify_service_token)])
def trigger_training(req: TrainRequest, background_tasks: BackgroundTasks) -> dict[str, Any]:
    job_id = f"train_{uuid.uuid4().hex[:8]}"
    train_jobs[job_id] = {"job_id": job_id, "status": "queued", "report": None}
    if req.run_async:
        background_tasks.add_task(_execute_training_job, job_id, req)
        return {"job_id": job_id, "status": "queued", "async": True}
    _execute_training_job(job_id, req)
    return train_jobs[job_id]


@app.post("/api/v1/train/enrich-gemini", dependencies=[Depends(verify_service_token)])
def enrich_and_train_gemini(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from training.gemini_dataset_builder import enrich_dataset_with_gemini

    topics_count = max(1, min(12, int(payload.get("topics_count", 4))))
    run_train = bool(payload.get("run_train", True))
    enrich_summary = enrich_dataset_with_gemini(BASE_DIR, topics_count=topics_count)
    train_report = None
    if run_train:
        train_report = run_full_training_pipeline(BASE_DIR, promote_if_approved=True)
        engine.reload_active_models()
    return {
        "enrichment": enrich_summary,
        "training_report": train_report,
        "active_model_version": registry.get_active_version(),
    }


@app.get("/api/v1/train/{job_id}", dependencies=[Depends(verify_service_token)])
def get_training_status(job_id: str) -> dict[str, Any]:
    if job_id not in train_jobs:
        raise HTTPException(status_code=404, detail="Training job not found.")
    return train_jobs[job_id]


# ---------------- Phase 2 Executable Decision Endpoints ----------------

@app.post("/api/v1/orchestrate/analyze-script", dependencies=[Depends(verify_service_token)])
def orchestrate_analyze_script(req: Phase2AnalyzeScriptRequest) -> dict[str, Any]:
    logger.info("orchestrate_analyze_script req=%s project=%s", req.request_id, req.project_id)
    return engine.orchestrate_analyze_script(req)


@app.post("/api/v1/orchestrate/plan-scene", dependencies=[Depends(verify_service_token)])
def orchestrate_plan_scene(req: PlanSceneRequest) -> dict[str, Any]:
    logger.info("orchestrate_plan_scene req=%s scene=%s", req.request_id, req.scene_id)
    return engine.orchestrate_plan_scene(req)


@app.post("/api/v1/orchestrate/evaluate-scene", dependencies=[Depends(verify_service_token)])
def orchestrate_evaluate_asset(req: Phase2EvaluateAssetRequest) -> dict[str, Any]:
    logger.info("orchestrate_evaluate_asset req=%s scene=%s asset=%s", req.request_id, req.scene_id, req.generated_asset.asset_id)
    return engine.orchestrate_evaluate_asset(req)


@app.post("/api/v1/orchestrate/match-references", dependencies=[Depends(verify_service_token)])
def orchestrate_match_references(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    return engine.match_references_to_scenes(
        script_text=str(payload.get("script_text") or ""),
        references=list(payload.get("references") or []),
        scenes=payload.get("scenes"),
    )


@app.post("/api/v1/references/ingest", dependencies=[Depends(verify_service_token)])
def ingest_reference(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    from decision_engine.reference_ingestor import ingest_reference_visual

    return ingest_reference_visual(
        ref_id=str(payload.get("ref_id") or f"ref_{uuid.uuid4().hex[:8]}"),
        base_dir=BASE_DIR,
        source_type=str(payload.get("source_type") or "UPLOAD"),
        source_url=payload.get("source_url"),
        data_url=payload.get("data_url"),
    )


@app.post("/api/v1/retention", dependencies=[Depends(verify_service_token)])
def record_retention(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    saved = retention_store.record_event(payload)
    return {"saved": saved, "summary": retention_store.summarize()}


@app.get("/api/v1/retention/summary", dependencies=[Depends(verify_service_token)])
def get_retention_summary() -> dict[str, Any]:
    return retention_store.summarize()


@app.post("/api/v1/cancel/{target_id}", dependencies=[Depends(verify_service_token)])
def cancel_active_renders(target_id: str) -> dict[str, Any]:
    from video_renderer import cancel_render_processes

    killed = cancel_render_processes(target_id)
    return {"cancelled": True, "target_id": target_id, "killed_processes": killed}


@app.post("/api/v1/render-mp4", dependencies=[Depends(verify_service_token)])
def render_mp4(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    project = payload.get("project")
    if not isinstance(project, dict) or not project.get("scenes"):
        raise HTTPException(status_code=400, detail="Valid project with scenes is required.")
    project_id = re.sub(r"[^a-zA-Z0-9_-]", "", str(project.get("id") or f"export_{uuid.uuid4().hex[:8]}"))
    out_path = BASE_DIR.parent / "data" / "private_media" / "exports" / f"{project_id}.mp4"
    render_info = render_project_to_mp4(BASE_DIR, project, out_path)
    render_info["visual_parity"] = inspect_preview_export_visual_parity(out_path, project, render_info)
    final_qa = inspect_final_mp4(out_path, project, render_info)

    def _resolve_scene_img_path(maybe_url: Any) -> str | None:
        if not maybe_url:
            return None
        clean = str(maybe_url).split("?")[0].lstrip("/")
        if clean.startswith("api/media/"):
            sub = clean[len("api/media/"):]
            priv = BASE_DIR.parent / "data" / "private_media" / sub
            if priv.exists():
                return str(priv)
            return str(BASE_DIR.parent / "public" / "generated" / sub)
        if clean.startswith("generated/"):
            sub = clean[len("generated/"):]
            priv = BASE_DIR.parent / "data" / "private_media" / sub
            if priv.exists():
                return str(priv)
        return str(BASE_DIR.parent / "public" / clean)

    video_eval = engine.evaluate_video(
        [
            {
                "scene_id": s.get("id", f"s_{i+1}"),
                "narration": s.get("voiceoverText", ""),
                "visual_description": f"{s.get('headlineText', '')} {s.get('searchKeywords', '')}".strip(),
                "image_path": _resolve_scene_img_path(s.get("generatedImageUrl")),
                "visual_type": (s.get("mlDecision") or {}).get("visual_plan", {}).get("visual_type", "photorealistic"),
                "duration_sec": float(s.get("durationSec") or 4.0),
                "motion_preset": s.get("animation", "ken_burns_zoom"),
                "motion_intensity": float(s.get("motionIntensity") or 1.0),
                "on_screen_text": s.get("headlineText", ""),
                "word_timings": s.get("wordTimings") or [],
            }
            for i, s in enumerate(project.get("scenes") or [])
        ]
    )
    return {
        "ok": bool(final_qa.get("passed", True)),
        "project_id": project_id,
        "public_url": f"/api/media/exports/{project_id}.mp4",
        "render_report": render_info,
        "final_qa": final_qa,
        "video_evaluation": video_eval,
    }
