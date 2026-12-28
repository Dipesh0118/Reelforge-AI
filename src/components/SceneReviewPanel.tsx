"use client";

import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  History,
  Lock,
  RefreshCw,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
  Unlock,
} from "lucide-react";
import type { MemoryState, VideoProject, VideoScene } from "@/types/studio";

interface SceneReviewPanelProps {
  project: VideoProject | null;
  onProjectUpdated: (updated: VideoProject, memory?: MemoryState) => void;
}

const REJECTION_OPTIONS = [
  { id: "wrong_subject", label: "Wrong visual / subject" },
  { id: "wrong_action", label: "Correct subject, wrong action" },
  { id: "does_not_match_narration", label: "Narration mismatch" },
  { id: "boring_visual", label: "Boring visual" },
  { id: "repetitive_scene", label: "Too repetitive" },
  { id: "poor_composition", label: "Poor 9:16 crop / composition" },
  { id: "bad_animation", label: "Bad animation" },
  { id: "caption_problem", label: "Caption problem" },
  { id: "unwanted_text_or_watermark", label: "Watermark / unwanted text" },
  { id: "scientific_inaccuracy", label: "Incorrect information" },
  { id: "poor_visual_clarity", label: "Blurry / low clarity" },
  { id: "weak_hook", label: "Weak hook" },
  { id: "weak_ending", label: "Weak ending" },
];

export default function SceneReviewPanel({ project, onProjectUpdated }: SceneReviewPanelProps) {
  const [selectedSceneIdx, setSelectedSceneIdx] = useState(0);
  const [rejectionReason, setRejectionReason] = useState("wrong_subject");
  const [replacementPrompt, setReplacementPrompt] = useState("");
  const [preferenceNote, setPreferenceNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [trainingMl, setTrainingMl] = useState(false);
  const [sceneBusy, setSceneBusy] = useState<string | null>(null);
  const [versions, setVersions] = useState<
    Array<{ versionId: string; label: string; createdAt: string; sceneCount: number; totalDurationSec: number }>
  >([]);
  const [showVersions, setShowVersions] = useState(false);
  const [showClaimSources, setShowClaimSources] = useState(false);
  const [activeDiff, setActiveDiff] = useState<{
    versionId: string;
    label: string;
    durationDeltaSec: number;
    sceneCountDelta: number;
    sceneChanges: Array<{ sceneId: string; sceneIndex: number; changeType: string; changedFields: string[] }>;
  } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [editHeadline, setEditHeadline] = useState("");
  const [editVoiceover, setEditVoiceover] = useState("");
  const [editVisualPrompt, setEditVisualPrompt] = useState("");
  const [editEndScreen, setEditEndScreen] = useState("");
  const [editDurationSec, setEditDurationSec] = useState("4");
  const [refreshVisualOnSave, setRefreshVisualOnSave] = useState(false);
  const [showRejectAllModal, setShowRejectAllModal] = useState(false);
  const [rejectAllReason, setRejectAllReason] = useState("");
  const [rejectAllVisualHint, setRejectAllVisualHint] = useState("");

  useEffect(() => {
    if (!project?.id) return;
    fetch(`/api/versions?projectId=${encodeURIComponent(project.id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && Array.isArray(d.versions)) setVersions(d.versions);
      })
      .catch(() => {});
  }, [project?.id, project?.updatedAt]);

  const safeIdx = project && project.scenes.length > 0 ? Math.min(selectedSceneIdx, project.scenes.length - 1) : 0;
  const activeSceneForEdit = project && project.scenes.length > 0 ? project.scenes[safeIdx] : null;

  useEffect(() => {
    if (!activeSceneForEdit) return;
    setEditHeadline(activeSceneForEdit.headlineText || "");
    setEditVoiceover(activeSceneForEdit.voiceoverText || "");
    setEditVisualPrompt(activeSceneForEdit.visualPrompt || "");
    setEditEndScreen(activeSceneForEdit.endScreenText || "");
    setEditDurationSec(String(activeSceneForEdit.durationSec || 4));
  }, [activeSceneForEdit?.id, activeSceneForEdit?.headlineText, activeSceneForEdit?.voiceoverText, activeSceneForEdit?.visualPrompt, activeSceneForEdit?.durationSec]);

  if (!project || project.scenes.length === 0) return null;

  const scene: VideoScene = project.scenes[safeIdx];
  const dims = scene.evaluationResult?.perception_dimensions;
  const failedChecks = scene.evaluationResult?.failed_checks || [];
  const imageMlFeedback = (scene.sceneImages || []).find((img) => img.mlFeedback)?.mlFeedback;

  const handleSaveSceneScript = async () => {
    if (sceneBusy) return;
    setSceneBusy("update");
    setStatusMsg(null);
    try {
      const res = await fetch("/api/scene-regenerate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          sceneId: scene.id,
          mode: "update",
          headlineText: editHeadline,
          voiceoverText: editVoiceover,
          visualPrompt: editVisualPrompt,
          endScreenText: editEndScreen,
          durationSec: Math.max(1.5, Number(editDurationSec) || scene.durationSec),
          refreshVisual: refreshVisualOnSave,
        }),
      });
      const data = (await res.json()) as { project?: VideoProject; error?: string };
      if (!res.ok) throw new Error(data.error || "Failed to save scene script");
      if (data.project) onProjectUpdated(data.project);
      setStatusMsg(
        `Saved Scene #${safeIdx + 1} script${editVoiceover.trim() !== scene.voiceoverText.trim() ? " & re-synced voiceover audio" : ""}${refreshVisualOnSave ? " + refreshed visual" : ""}.`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not save scene script");
    } finally {
      setSceneBusy(null);
    }
  };

  const handleEnrichAndTrain = async () => {
    if (trainingMl) return;
    setTrainingMl(true);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/ml-train", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topicsCount: 6, runTrain: true }),
      });
      const data = (await res.json()) as {
        enrichment?: { added_records?: number; error?: string };
        active_model_version?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "ML enrichment/training failed");
      setStatusMsg(
        `Gemini added ${data.enrichment?.added_records ?? 0} labeled records; active model: ${data.active_model_version || "updated"}.`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not run ML training");
    } finally {
      setTrainingMl(false);
    }
  };

  const handleApproveAll = async () => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/vdpd-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          decision: "approve_all",
          preferenceReason: preferenceNote.trim() || "Bulk approved all scenes for render",
        }),
      });
      const data = (await res.json()) as {
        project?: VideoProject;
        memory?: MemoryState;
        approvedCount?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Bulk approve failed");
      if (data.project) onProjectUpdated(data.project, data.memory);
      setStatusMsg(`Approved ${data.approvedCount ?? project.scenes.length} scene(s) for MP4 export.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not approve all scenes");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRejectAll = async (rejectTarget: "image" | "content" | "both") => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/vdpd-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          decision: "reject_all",
          rejectTarget,
          rejectionReasons: [rejectTarget === "content" ? "does_not_match_narration" : "wrong_subject"],
          preferenceReason:
            rejectAllReason.trim() ||
            (rejectTarget === "image"
              ? "Bulk rejected all scene images — regenerate relevant visuals"
              : rejectTarget === "content"
                ? "Bulk rejected all scene content — clean narration & re-sync voice"
                : "Bulk rejected all scene images and content"),
          replacementPrompt: rejectAllVisualHint.trim() || undefined,
        }),
      });
      const data = (await res.json()) as {
        project?: VideoProject;
        memory?: MemoryState;
        rejectedCount?: number;
        skippedLockedCount?: number;
        rejectTarget?: string;
        preventiveSuggestion?: string | null;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Bulk reject failed");
      if (data.project) onProjectUpdated(data.project, data.memory);
      setShowRejectAllModal(false);
      setRejectAllReason("");
      setRejectAllVisualHint("");
      const skippedNote =
        data.skippedLockedCount && data.skippedLockedCount > 0
          ? ` (${data.skippedLockedCount} locked scene kept)`
          : "";
      setStatusMsg(
        `Rejected & refreshed ${rejectTarget} across ${data.rejectedCount ?? project.scenes.length} scene(s)${skippedNote}. Saved rule to memory & VDPD.`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not reject all scenes");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSceneOperation = async (
    mode: "visual" | "narration" | "animation" | "reorder" | "lock" | "select_candidate" | "restore_visual" | "update" | "retry_eval" | "manual_override",
    direction?: "up" | "down",
    extra?: { candidateUrl?: string; overrideReason?: string; volume?: number; muted?: boolean }
  ) => {
    if (sceneBusy) return;
    setSceneBusy(mode);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/scene-regenerate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          sceneId: scene.id,
          mode,
          direction,
          ...(extra || {}),
        }),
      });
      const data = (await res.json()) as { project?: VideoProject; error?: string };
      if (!res.ok) throw new Error(data.error || `Scene ${mode} update failed`);
      if (data.project) {
        onProjectUpdated(data.project);
        if (mode === "reorder" && direction === "up" && safeIdx > 0) setSelectedSceneIdx(safeIdx - 1);
        if (mode === "reorder" && direction === "down" && safeIdx < project.scenes.length - 1) setSelectedSceneIdx(safeIdx + 1);
      }
      setStatusMsg(`Updated Scene #${safeIdx + 1} (${mode}) while preserving other scenes.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Scene operation failed");
    } finally {
      setSceneBusy(null);
    }
  };

  const handleVersionAction = async (action: "save" | "restore", versionId?: string) => {
    setSceneBusy(action);
    try {
      const res = await fetch("/api/versions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: project.id, action, versionId, label: `Manual save @ S${safeIdx + 1}` }),
      });
      const data = (await res.json()) as {
        project?: VideoProject;
        versions?: Array<{ versionId: string; label: string; createdAt: string; sceneCount: number; totalDurationSec: number }>;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Version operation failed");
      if (Array.isArray(data.versions)) setVersions(data.versions);
      if (data.project) onProjectUpdated(data.project);
      setStatusMsg(action === "restore" ? "Restored selected project snapshot." : "Saved project version snapshot.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Version error");
    } finally {
      setSceneBusy(null);
    }
  };

  const handleCompareVersion = async (versionId: string) => {
    setSceneBusy("diff");
    try {
      const res = await fetch(`/api/versions?projectId=${encodeURIComponent(project.id)}&diffVersionId=${encodeURIComponent(versionId)}`);
      const data = await res.json();
      if (res.ok && data.diff) setActiveDiff(data.diff);
    } finally {
      setSceneBusy(null);
    }
  };

  const handleReviewAction = async (decision: "approve" | "reject_regenerate" | "override_prompt") => {
    if (submitting) return;
    setSubmitting(true);
    setStatusMsg(null);
    try {
      const res = await fetch("/api/vdpd-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          sceneId: scene.id,
          decision,
          rejectionReasons: decision === "approve" ? [] : [rejectionReason],
          preferenceReason:
            preferenceNote.trim() ||
            (decision === "approve" ? "Verified visual alignment" : `Rejected (${rejectionReason})`),
          replacementPrompt: replacementPrompt.trim() || undefined,
        }),
      });
      const data = (await res.json()) as {
        project?: VideoProject;
        memory?: MemoryState;
        vdpdSaved?: boolean;
        preventiveSuggestion?: string | null;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Review failed");
      if (data.project) {
        onProjectUpdated(data.project, data.memory);
      }
      setReplacementPrompt("");
      setPreferenceNote("");
      const prevNote = data.preventiveSuggestion ? ` • Preventive rule added: "${data.preventiveSuggestion}"` : "";
      setStatusMsg(
        data.vdpdSaved
          ? `Regenerated, re-evaluated & saved to VDPD for Scene #${safeIdx + 1}${prevNote}`
          : `Updated Scene #${safeIdx + 1} locally (ML VDPD service offline)${prevNote}`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not submit review");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="mx-auto mt-4 max-w-[1600px] rounded-2xl border border-white/10 bg-panel/90 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-neon" />
          <h3 className="text-xs font-bold uppercase tracking-wide text-white">
            AI Video Intelligence Decisions &amp; Human-in-the-Loop VDPD Review
          </h3>
          {project.intelligenceMeta?.usedFallback ? (
            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
              Manual Fallback ({project.intelligenceMeta.fallbackReason || "ML offline"})
            </span>
          ) : (
            <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
              Model {project.intelligenceMeta?.modelVersion}
            </span>
          )}
          <button
            type="button"
            disabled={trainingMl}
            onClick={handleEnrichAndTrain}
            className="rounded-full border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
          >
            {trainingMl ? "Training ML..." : "Strengthen ML (Gemini)"}
          </button>
          {(() => {
            const pendingCount = project.scenes.filter((s) => s.approvalStatus !== "approved").length;
            return (
              <button
                type="button"
                disabled={submitting || pendingCount === 0}
                onClick={handleApproveAll}
                className={`flex items-center gap-1 rounded-full px-3 py-0.5 text-[10px] font-bold transition ${
                  pendingCount > 0
                    ? "bg-emerald-500 text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                    : "border border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                }`}
              >
                <CheckCircle2 className="h-3 w-3" />
                {pendingCount > 0 ? `Approve All (${pendingCount})` : "All Scenes Approved ✓"}
              </button>
            );
          })()}
          <button
            type="button"
            disabled={submitting}
            onClick={() => setShowRejectAllModal(true)}
            className="flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-3 py-0.5 text-[10px] font-bold text-rose-200 transition hover:bg-rose-500/25 disabled:opacity-50"
          >
            <ThumbsDown className="h-3 w-3" />
            Reject All ({project.scenes.length})
          </button>
          <button
            type="button"
            onClick={() => handleVersionAction("save")}
            disabled={Boolean(sceneBusy)}
            className="flex items-center gap-1 rounded-full border border-white/15 bg-white/5 px-2.5 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-white/10"
          >
            <History className="h-3 w-3 text-neon" />
            Save Snapshot ({versions.length})
          </button>
          {versions.length > 0 && (
            <button
              type="button"
              onClick={() => setShowVersions((v) => !v)}
              className="rounded-full border border-white/15 bg-white/5 px-2.5 py-0.5 text-[10px] font-semibold text-cyan-200 hover:bg-white/10"
            >
              {showVersions ? "Hide History" : "Versions"}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {project.scenes.map((sc, idx) => {
            const awaiting = sc.approvalStatus === "awaiting_review" || sc.approvalStatus === "rejected";
            return (
              <button
                key={sc.id}
                type="button"
                onClick={() => {
                  setSelectedSceneIdx(idx);
                  setStatusMsg(null);
                }}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                  safeIdx === idx
                    ? "bg-accent text-slate-950"
                    : awaiting
                      ? "border border-amber-400/50 bg-amber-500/15 text-amber-200"
                      : "bg-white/5 text-slate-300 hover:bg-white/10"
                }`}
              >
                S{idx + 1} {awaiting ? "• Review" : "✓"}
              </button>
            );
          })}
        </div>
      </div>

      {showVersions && versions.length > 0 && (
        <div className="mt-2 space-y-2 rounded-xl border border-cyan-500/25 bg-obsidian/70 p-2.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-cyan-300">Saved Snapshots:</span>
            {versions.slice(0, 6).map((v) => (
              <div key={v.versionId} className="flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-2 py-1 text-[10px]">
                <span className="text-slate-200">{v.label} ({v.sceneCount}sc • {v.totalDurationSec.toFixed(1)}s)</span>
                <button
                  type="button"
                  disabled={Boolean(sceneBusy)}
                  onClick={() => handleCompareVersion(v.versionId)}
                  className="rounded bg-cyan-500/20 px-1.5 py-0.5 font-semibold text-cyan-200 hover:bg-cyan-500/30"
                >
                  Diff
                </button>
                <button
                  type="button"
                  disabled={Boolean(sceneBusy)}
                  onClick={() => handleVersionAction("restore", v.versionId)}
                  className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-semibold text-emerald-200 hover:bg-emerald-500/30"
                >
                  Restore
                </button>
              </div>
            ))}
          </div>
          {activeDiff && (
            <div className="rounded-lg border border-white/10 bg-panel/80 p-2 text-[10px] text-slate-300">
              <div className="flex items-center justify-between font-bold text-cyan-200">
                <span>
                  Diff vs &ldquo;{activeDiff.label}&rdquo; (Δdur: {activeDiff.durationDeltaSec >= 0 ? "+" : ""}{activeDiff.durationDeltaSec}s, Δscenes: {activeDiff.sceneCountDelta})
                </span>
                <button type="button" onClick={() => setActiveDiff(null)} className="text-slate-400 hover:text-white">
                  Close
                </button>
              </div>
              {activeDiff.sceneChanges.length === 0 ? (
                <p className="mt-1 text-slate-400">No scene field differences between snapshot and current state.</p>
              ) : (
                <ul className="mt-1 space-y-0.5">
                  {activeDiff.sceneChanges.map((c, idx) => (
                    <li key={idx}>
                      • S{c.sceneIndex + 1} [{c.changeType}]: {c.changedFields.join(", ")}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Decision Breakdown & Evaluation Scores */}
        <div className="space-y-2 rounded-xl border border-white/10 bg-obsidian/70 p-3 text-xs lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-bold text-neon">
              OP: {scene.mlDecision?.op || "PLAN_SCENE"} •{" "}
              {scene.mlDecision?.visual_plan?.visual_type || "explainer"}
            </span>
            <span
              className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                scene.approvalStatus === "approved"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : scene.approvalStatus === "awaiting_review"
                    ? "bg-amber-500/20 text-amber-300"
                    : "bg-slate-700 text-slate-200"
              }`}
            >
              {(scene.approvalStatus || "pending").toUpperCase()}
            </span>
          </div>

          <p className="text-slate-200">
            <span className="font-semibold text-slate-400">Narration:</span> &ldquo;{scene.voiceoverText}&rdquo;
          </p>
          {scene.audioUrl && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5">
              <span className="text-[10px] font-semibold text-slate-300">Scene Voiceover:</span>
              <audio
                key={scene.audioUrl}
                controls
                preload="none"
                src={
                  scene.audioUrl.startsWith("/generated/")
                    ? `/api/media/${scene.audioUrl.slice("/generated/".length)}`
                    : scene.audioUrl
                }
                className="h-7 max-w-[220px]"
              />
              <button
                type="button"
                disabled={Boolean(sceneBusy)}
                onClick={() => handleSceneOperation("update", undefined, { muted: !scene.muted })}
                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                  scene.muted
                    ? "border-rose-500/40 bg-rose-500/20 text-rose-200"
                    : "border-white/15 bg-white/5 text-slate-300"
                }`}
              >
                {scene.muted ? "Muted" : "Mute"}
              </button>
              <label className="flex items-center gap-1 text-[10px] text-slate-400">
                Vol
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={typeof scene.volume === "number" ? scene.volume : 1.0}
                  onChange={(e) =>
                    handleSceneOperation("update", undefined, { volume: Number(e.target.value) })
                  }
                  className="h-1 w-14 accent-cyan-400"
                />
              </label>
              {scene.voiceDirection && (
                <span className="text-[10px] text-cyan-200">
                  {scene.voiceDirection.mood} • energy {scene.voiceDirection.energy}/100 ({scene.voiceDirection.deliveryNote})
                </span>
              )}
            </div>
          )}
          {scene.semanticBeat && (
            <div className="rounded-lg border border-violet-500/25 bg-violet-500/10 p-2 text-[10px] text-violet-100">
              <span className="font-semibold">Beat Plan ({scene.semanticBeat.narrativePurpose}):</span>{" "}
              {scene.semanticBeat.coreConcept} • {scene.semanticBeat.transitionIntent}
            </div>
          )}
          {(scene.sceneImages || []).filter((im) => im.url).length > 0 && (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-semibold text-slate-400">
                <span>
                  Scene Visual Candidates ({(scene.sceneImages || []).filter((im) => im.url).length})
                  {scene.visualRankingStatus ? ` • ${scene.visualRankingStatus}` : ""}
                </span>
                {scene.originalGeneratedImageUrl && scene.generatedImageUrl !== scene.originalGeneratedImageUrl && (
                  <button
                    type="button"
                    disabled={Boolean(sceneBusy)}
                    onClick={() => handleSceneOperation("restore_visual")}
                    className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-amber-200 hover:bg-amber-500/20"
                  >
                    Restore Original
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(scene.sceneImages || [])
                  .filter((im) => im.url)
                  .slice(0, 4)
                  .map((im, cIdx) => {
                    const imgSrc = im.url.startsWith("/generated/")
                      ? `/api/media/${im.url.slice("/generated/".length)}`
                      : im.url;
                    const isPrimary = scene.generatedImageUrl === im.url;
                    return (
                      <button
                        key={`${im.url}-${cIdx}`}
                        type="button"
                        disabled={Boolean(sceneBusy)}
                        onClick={() => handleSceneOperation("select_candidate", undefined, { candidateUrl: im.url })}
                        title={`Click to use ${im.source}: ${im.keywords}`}
                        className={`relative overflow-hidden rounded border text-left transition ${
                          isPrimary ? "border-neon ring-1 ring-neon/60" : "border-white/15 opacity-80 hover:opacity-100"
                        }`}
                      >
                        <img src={imgSrc} alt={im.keywords} className="h-12 w-9 object-cover" />
                        <span className="block truncate bg-black/70 px-1 text-[8px] text-slate-200 max-w-[42px]">
                          {im.source.replace(/_/g, " ")}
                        </span>
                      </button>
                    );
                  })}
              </div>
            </div>
          )}
          {scene.mlDecision?.reason && (
            <p className="text-[11px] text-slate-400">{scene.mlDecision.reason}</p>
          )}
          {imageMlFeedback && (
            <div className="rounded-lg border border-cyan-500/25 bg-cyan-500/10 p-2 text-[11px] text-cyan-200">
              <span className="font-semibold">Image Selector Feedback:</span> Score {imageMlFeedback.mlScore} •{" "}
              {imageMlFeedback.hardPass ? "Approved" : "Flagged"} ({imageMlFeedback.reason}
              {imageMlFeedback.rejectedCount > 0 ? `, rejected ${imageMlFeedback.rejectedCount} weak candidates` : ""})
            </div>
          )}

          {dims && (
            <div className="grid grid-cols-4 gap-2 pt-1 text-[11px]">
              <div className="rounded bg-white/5 p-1.5">
                <div className="text-slate-400">Relevance</div>
                <div className="font-bold text-white">{dims.relevance?.toFixed(0)}</div>
              </div>
              <div className="rounded bg-white/5 p-1.5">
                <div className="text-slate-400">Aesthetic</div>
                <div className="font-bold text-white">{dims.aesthetic_appeal?.toFixed(0)}</div>
              </div>
              <div className="rounded bg-white/5 p-1.5">
                <div className="text-slate-400">Clarity</div>
                <div className="font-bold text-white">{dims.clarity?.toFixed(0)}</div>
              </div>
              <div className="rounded bg-white/5 p-1.5">
                <div className="text-slate-400">9:16 Comp</div>
                <div className="font-bold text-white">{dims.composition?.toFixed(0)}</div>
              </div>
            </div>
          )}

          {failedChecks.length > 0 && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2 text-[11px] text-rose-200">
              <div className="mb-1 flex items-center gap-1 font-bold">
                <ShieldAlert className="h-3.5 w-3.5" /> Failed Quality Gates:
              </div>
              {failedChecks.map((fc, i) => (
                <div key={i}>
                  • [{fc.gate}] {fc.message}
                </div>
              ))}
            </div>
          )}

          {scene.mlDecision?.validation?.claim_verification && (() => {
            const cv = scene.mlDecision.validation.claim_verification;
            const statusTone =
              cv.status === "SUPPORTED"
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                : cv.status === "CONTRADICTED"
                  ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                  : cv.status === "PARTIALLY_SUPPORTED" || cv.status === "INSUFFICIENT_EVIDENCE"
                    ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                    : "border-white/10 bg-white/5 text-slate-300";
            return (
              <div className={`rounded-lg border p-2 text-[11px] ${statusTone}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold">
                    Fact Research: {cv.status} ({Math.round((cv.confidence || 0) * 100)}%)
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowClaimSources((v) => !v)}
                    className="rounded border border-white/20 bg-black/25 px-2 py-0.5 text-[10px] font-semibold hover:bg-black/40"
                  >
                    {showClaimSources ? "Hide Sources" : `Sources (${cv.relevant_articles_count ?? cv.evidence?.length ?? 0})`}
                  </button>
                </div>
                {cv.reasoning && <div className="mt-1 opacity-90">{cv.reasoning}</div>}
                {cv.qualified_rewrite && (
                  <div className="mt-1 rounded bg-black/25 px-2 py-1 text-[10px]">
                    Suggested correction: {cv.qualified_rewrite}
                  </div>
                )}
                {showClaimSources && (
                  <div className="mt-2 space-y-1.5 border-t border-white/10 pt-2">
                    {cv.normalized_claim && (
                      <div className="text-[10px] text-slate-300">
                        <span className="font-semibold">Normalized Claim:</span> {cv.normalized_claim}
                      </div>
                    )}
                    {cv.search_queries_used && cv.search_queries_used.length > 0 && (
                      <div className="text-[10px] text-slate-400">
                        <span className="font-semibold">Queries:</span> {cv.search_queries_used.join(" | ")}
                      </div>
                    )}
                    {(cv.evidence || []).length === 0 ? (
                      <div className="text-[10px] text-slate-400">No external sources retrieved for this scene.</div>
                    ) : (
                      cv.evidence.map((ev, eIdx) => (
                        <div key={eIdx} className="rounded bg-black/30 p-1.5 text-[10px]">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-semibold text-white">
                              {ev.source_title || ev.publisher}
                            </span>
                            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[9px]">
                              {ev.source_quality_tier} • {ev.evidence_relationship || "background"}
                            </span>
                          </div>
                          {(ev.matched_passage || ev.supporting_passage) && (
                            <p className="mt-1 text-slate-300">
                              &ldquo;{ev.matched_passage || ev.supporting_passage}&rdquo;
                            </p>
                          )}
                          <div className="mt-1 flex items-center justify-between text-[9px] text-slate-400">
                            <span>
                              {ev.publisher}
                              {ev.publication_date ? ` • ${ev.publication_date}` : ""}
                            </span>
                            {ev.url && (
                              <a
                                href={ev.url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-cyan-300 underline hover:text-cyan-200"
                              >
                                Open source
                              </a>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        {/* Human Review Controls (Writes verified training labels to VDPD!) */}
        <div className="space-y-2.5 rounded-xl border border-white/10 bg-obsidian/70 p-3 text-xs lg:col-span-6">
          <div className="text-[11px] font-bold text-slate-300">
            Verify or Override Scene #{safeIdx + 1} (trains VDPD Preference Model)
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              className="rounded-lg border border-white/15 bg-panel px-2.5 py-1.5 text-xs text-slate-200"
            >
              {REJECTION_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={replacementPrompt}
              onChange={(e) => setReplacementPrompt(e.target.value)}
              placeholder="New visual search keywords (optional)..."
              className="rounded-lg border border-white/15 bg-panel px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500"
            />
          </div>

          <input
            type="text"
            value={preferenceNote}
            onChange={(e) => setPreferenceNote(e.target.value)}
            placeholder="Why this visual works or fails (saved to RL + VDPD)..."
            className="w-full rounded-lg border border-white/15 bg-panel px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500"
          />

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleReviewAction("approve")}
              className="flex items-center gap-1.5 rounded-lg bg-emerald-500/20 px-3 py-1.5 font-semibold text-emerald-300 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30 disabled:opacity-50"
            >
              <ThumbsUp className="h-3.5 w-3.5" />
              Approve Scene
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                handleReviewAction(replacementPrompt.trim() ? "override_prompt" : "reject_regenerate")
              }
              className="flex items-center gap-1.5 rounded-lg bg-rose-500/20 px-3 py-1.5 font-semibold text-rose-300 ring-1 ring-rose-500/40 hover:bg-rose-500/30 disabled:opacity-50"
            >
              {submitting ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ThumbsDown className="h-3.5 w-3.5" />
              )}
              Reject &amp; Replace Visual
            </button>
          </div>

          {/* Targeted Single-Scene Storyboard & Per-Layer Regen */}
          <div className="flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
            <button
              type="button"
              disabled={Boolean(sceneBusy)}
              onClick={() => handleSceneOperation("retry_eval")}
              className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
            >
              Retry Eval
            </button>
            {(scene.visualRankingStatus === "not_evaluated" || scene.visualRankingStatus === "rejected" || scene.visualRankingStatus === "failed") && (
              <button
                type="button"
                disabled={Boolean(sceneBusy)}
                onClick={() =>
                  handleSceneOperation("manual_override", undefined, {
                    overrideReason: preferenceNote.trim() || "Manually verified against scene narration",
                  })
                }
                className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
              >
                Approve Override
              </button>
            )}
            <button
              type="button"
              disabled={Boolean(sceneBusy)}
              onClick={() => handleSceneOperation("lock")}
              className={`flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-semibold ${
                scene.lockedByUser
                  ? "border-amber-400/50 bg-amber-500/20 text-amber-200"
                  : "border-white/15 bg-white/5 text-slate-300"
              }`}
            >
              {scene.lockedByUser ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
              {scene.lockedByUser ? "Locked" : "Lock Scene"}
            </button>
            <button
              type="button"
              disabled={Boolean(sceneBusy) || safeIdx === 0 || Boolean(scene.lockedByUser)}
              onClick={() => handleSceneOperation("reorder", "up")}
              className="flex items-center gap-0.5 rounded-md border border-white/15 bg-white/5 px-2 py-1 text-[10px] text-slate-200 disabled:opacity-40"
            >
              <ArrowUp className="h-3 w-3" /> Up
            </button>
            <button
              type="button"
              disabled={Boolean(sceneBusy) || safeIdx >= project.scenes.length - 1 || Boolean(scene.lockedByUser)}
              onClick={() => handleSceneOperation("reorder", "down")}
              className="flex items-center gap-0.5 rounded-md border border-white/15 bg-white/5 px-2 py-1 text-[10px] text-slate-200 disabled:opacity-40"
            >
              <ArrowDown className="h-3 w-3" /> Down
            </button>
            <button
              type="button"
              disabled={Boolean(sceneBusy)}
              onClick={() => handleSceneOperation("visual")}
              className="rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2 py-1 text-[10px] font-semibold text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
            >
              Regen Visual Only
            </button>
            <button
              type="button"
              disabled={Boolean(sceneBusy)}
              onClick={() => handleSceneOperation("narration")}
              className="rounded-md border border-indigo-400/35 bg-indigo-500/10 px-2 py-1 text-[10px] font-semibold text-indigo-200 hover:bg-indigo-500/20 disabled:opacity-50"
            >
              Regen Voice Only
            </button>
            <button
              type="button"
              disabled={Boolean(sceneBusy)}
              onClick={() => handleSceneOperation("animation")}
              className="rounded-md border border-fuchsia-400/35 bg-fuchsia-500/10 px-2 py-1 text-[10px] font-semibold text-fuchsia-200 hover:bg-fuchsia-500/20 disabled:opacity-50"
            >
              Cycle Motion
            </button>
          </div>

          {/* Direct Scene-by-Scene Post-Generation Script Editor */}
          <div className="space-y-2 rounded-lg border border-cyan-500/25 bg-panel/60 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-cyan-200">
                Edit Scene #{safeIdx + 1} Script (Post-Generation)
              </span>
              <span className="text-[10px] text-slate-400">Edits this scene only &amp; saves version snapshot</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                type="text"
                value={editHeadline}
                onChange={(e) => setEditHeadline(e.target.value)}
                placeholder="On-screen headline"
                className="rounded border border-white/15 bg-obsidian px-2 py-1 text-[11px] text-white sm:col-span-2"
              />
              <input
                type="number"
                step="0.5"
                min="1.5"
                max="30"
                value={editDurationSec}
                onChange={(e) => setEditDurationSec(e.target.value)}
                placeholder="Sec"
                className="rounded border border-white/15 bg-obsidian px-2 py-1 text-[11px] text-white"
              />
            </div>
            <textarea
              rows={2}
              value={editVoiceover}
              onChange={(e) => setEditVoiceover(e.target.value)}
              placeholder="Spoken voiceover line for this scene..."
              className="w-full rounded border border-white/15 bg-obsidian px-2 py-1 text-[11px] text-slate-100"
            />
            <input
              type="text"
              value={editVisualPrompt}
              onChange={(e) => setEditVisualPrompt(e.target.value)}
              placeholder="Visual direction / imagery description..."
              className="w-full rounded border border-white/15 bg-obsidian px-2 py-1 text-[11px] text-slate-300"
            />
            {safeIdx === project.scenes.length - 1 && (
              <input
                type="text"
                value={editEndScreen}
                onChange={(e) => setEditEndScreen(e.target.value)}
                placeholder="End screen overlay text (CTA)..."
                className="w-full rounded border border-white/15 bg-obsidian px-2 py-1 text-[11px] text-amber-200"
              />
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-slate-300">
                <input
                  type="checkbox"
                  checked={refreshVisualOnSave}
                  onChange={(e) => setRefreshVisualOnSave(e.target.checked)}
                  className="accent-cyan-400"
                />
                Also refresh visual from updated description
              </label>
              <button
                type="button"
                disabled={Boolean(sceneBusy) || !editVoiceover.trim()}
                onClick={handleSaveSceneScript}
                className="rounded-md bg-cyan-500/20 px-3 py-1 text-[11px] font-bold text-cyan-200 ring-1 ring-cyan-400/40 hover:bg-cyan-500/30 disabled:opacity-50"
              >
                {sceneBusy === "update" ? "Saving & Syncing..." : "Save Scene Script & Re-Sync"}
              </button>
            </div>
          </div>

          {statusMsg && (
            <div className="flex items-center gap-1.5 text-[11px] text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {project.intelligenceMeta && !project.intelligenceMeta.approvedForRender && (
            <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>Approve flagged scene(s) before final export for guaranteed quality gates.</span>
            </div>
          )}
        </div>
      </div>

      {/* Reject All Popup Modal — asks whether issue is Image or Content (or Both) */}
      {showRejectAllModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-rose-500/40 bg-panel p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ThumbsDown className="h-4 w-4 text-rose-400" />
                <h4 className="text-sm font-bold text-white">
                  Reject All {project.scenes.length} Scenes — Choose Fix Type
                </h4>
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setShowRejectAllModal(false)}
                className="rounded px-2 py-0.5 text-xs text-slate-400 hover:bg-white/10 hover:text-white"
              >
                ✕
              </button>
            </div>
            <p className="text-xs text-slate-300">
              Is the issue across all scenes with the <strong className="text-white">Images / Visuals</strong> or the{" "}
              <strong className="text-white">Content / Script &amp; Audio</strong>?
            </p>
            <input
              type="text"
              value={rejectAllVisualHint}
              onChange={(e) => setRejectAllVisualHint(e.target.value)}
              placeholder="Optional visual keyword hint (for Images, e.g. bright 3D space earth)..."
              className="w-full rounded-lg border border-white/15 bg-obsidian px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
            />
            <input
              type="text"
              value={rejectAllReason}
              onChange={(e) => setRejectAllReason(e.target.value)}
              placeholder="Optional reason saved to RL memory & VDPD..."
              className="w-full rounded-lg border border-white/15 bg-obsidian px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
            />
            <div className="grid grid-cols-1 gap-2 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleRejectAll("image")}
                className="flex items-center justify-between rounded-xl border border-rose-400/50 bg-rose-500/20 px-3.5 py-2.5 text-left text-xs font-bold text-rose-100 hover:bg-rose-500/30 disabled:opacity-50"
              >
                <span>Fix Images / Visuals Only (All Unlocked Scenes)</span>
                <span className="text-[10px] font-normal text-rose-300">Keep voiceover</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleRejectAll("content")}
                className="flex items-center justify-between rounded-xl border border-amber-400/45 bg-amber-500/15 px-3.5 py-2.5 text-left text-xs font-bold text-amber-100 hover:bg-amber-500/25 disabled:opacity-50"
              >
                <span>Fix Content / Script &amp; Captions (Re-Sync Audio)</span>
                <span className="text-[10px] font-normal text-amber-300">Keep images</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleRejectAll("both")}
                className="flex items-center justify-between rounded-xl border border-white/20 bg-white/10 px-3.5 py-2 text-left text-xs font-semibold text-slate-200 hover:bg-white/15 disabled:opacity-50"
              >
                <span>Fix Both Images &amp; Content</span>
                <span className="text-[10px] font-normal text-slate-400">Full refresh</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
