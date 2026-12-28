"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  FileText,
  Film,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  createVocalMasteringBus,
  generateSrtCaptions,
  loadSceneAudioBuffers,
  startBackgroundMusicBed,
  triggerSfx,
} from "@/lib/audio-mixer";
import { LoadedImageMap, renderFrameAtTime } from "@/lib/canvas-renderer";
import type { CaptionStyle, EnvBrandingConfig, FeedbackComment, FramePin, VideoProject } from "@/types/studio";

interface VideoStudioPlayerProps {
  project: VideoProject | null;
  comments: FeedbackComment[];
  framePins: FramePin[];
  envBranding?: EnvBrandingConfig | null;
  jumpTarget?: { timeSec: number; nonce: number } | null;
  onAddPin: (pin: Omit<FramePin, "id" | "number">) => void;
  onRecordExport: (projectId: string) => Promise<void>;
  onUpdateProjectDisplay: (patch: Partial<VideoProject>) => void;
}

export default function VideoStudioPlayer({
  project,
  comments,
  framePins,
  envBranding,
  jumpTarget,
  onAddPin,
  onRecordExport,
  onUpdateProjectDisplay,
}: VideoStudioPlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageMapRef = useRef<LoadedImageMap>({});
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeAudioNodesRef = useRef<AudioNode[]>([]);
  const rafRef = useRef<number | null>(null);
  const playStartWallRef = useRef<number>(0);
  const playStartOffsetRef = useRef<number>(0);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [refreshBanner, setRefreshBanner] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const activeBranding = useMemo<EnvBrandingConfig>(
    () =>
      envBranding ||
      project?.envBranding || {
        copyrightName: "© ReelForge Studio",
        instagramHandle: "@reelforge.ai",
        forcedOutroEnabled: true,
        outroDurationSec: 2.4,
      },
    [envBranding, project?.envBranding]
  );

  const effectiveTotalDuration = useMemo(() => {
    if (!project) return 0;
    const isNarrativePayoff = project.brandProfile?.endingStrategy === "narrative_payoff";
    const outroAdd = !isNarrativePayoff && activeBranding.forcedOutroEnabled ? activeBranding.outroDurationSec || 2.4 : 0;
    return project.totalDurationSec + outroAdd;
  }, [project, activeBranding]);

  const currentScene = useMemo(() => {
    if (!project || project.scenes.length === 0) return null;
    return (
      project.scenes.find((s) => currentTime >= s.startSec && currentTime < s.endSec) ||
      project.scenes[project.scenes.length - 1]
    );
  }, [project, currentTime]);

  const projectComments = useMemo(
    () => (project ? comments.filter((c) => c.projectId === project.id) : []),
    [comments, project]
  );

  const visibleScenePins = useMemo(
    () => (currentScene ? framePins.filter((p) => p.sceneId === currentScene.id) : []),
    [framePins, currentScene]
  );

  const imageSignature = useMemo(
    () =>
      project
        ? `${project.id}:${project.scenes
            .map(
              (s) =>
                `${s.generatedImageUrl || ""}:${(s.sceneImages || []).map((i) => i.url).join(",")}`
            )
            .join("|")}`
        : "",
    [project]
  );

  // Preload local reference images + all per-scene sub-images into HTMLImageElement cache
  useEffect(() => {
    if (!project) return;
    const nextMap: LoadedImageMap = {};
    const redraw = () => {
      if (canvasRef.current && !isPlaying) {
        const ctx = canvasRef.current.getContext("2d");
        if (ctx) renderFrameAtTime(ctx, 540, 960, project, currentTime, imageMapRef.current, activeBranding);
      }
    };

    project.referenceImages.forEach((ref) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = ref.dataUrl;
      img.onload = redraw;
      nextMap[ref.id] = img;
    });

    project.scenes.forEach((scene) => {
      if (scene.generatedImageUrl) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.src = scene.generatedImageUrl.startsWith("/generated/")
          ? `/api/media/${scene.generatedImageUrl.slice("/generated/".length)}`
          : scene.generatedImageUrl;
        img.onload = redraw;
        nextMap[scene.id] = img;
      }
      (scene.sceneImages || []).forEach((item, subIdx) => {
        if (!item.url) return;
        const subImg = new Image();
        subImg.crossOrigin = "anonymous";
        subImg.src = item.url.startsWith("/generated/")
          ? `/api/media/${item.url.slice("/generated/".length)}`
          : item.url;
        subImg.onload = redraw;
        nextMap[`${scene.id}::${subIdx}`] = subImg;
      });
    });

    imageMapRef.current = nextMap;
    redraw();
  }, [imageSignature]);

  const stopAllAudio = useCallback(() => {
    activeAudioNodesRef.current.forEach((node) => {
      try {
        if ("stop" in node && typeof (node as AudioBufferSourceNode).stop === "function") {
          (node as AudioBufferSourceNode).stop();
        }
        node.disconnect();
      } catch {
        // already stopped
      }
    });
    activeAudioNodesRef.current = [];
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  // Jump playhead & refresh frame immediately whenever AI Director Chat applies fixes
  useEffect(() => {
    if (!jumpTarget || !project) return;
    stopAllAudio();
    setIsPlaying(false);
    const targetSec = Math.max(0, Math.min(Math.max(0.1, effectiveTotalDuration - 0.05), jumpTarget.timeSec));
    setCurrentTime(targetSec);
    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext("2d");
      if (ctx) {
        renderFrameAtTime(ctx, 540, 960, project, targetSec, imageMapRef.current, activeBranding);
      }
    }
    setRefreshBanner(`Updated preview @ ${targetSec.toFixed(1)}s`);
    const timer = setTimeout(() => setRefreshBanner(null), 3200);
    return () => clearTimeout(timer);
  }, [jumpTarget, project, stopAllAudio, effectiveTotalDuration, activeBranding]);

  // Draw current frame whenever paused or project display settings change
  useEffect(() => {
    if (!project || !canvasRef.current) return;
    const ctx = canvasRef.current.getContext("2d");
    if (!ctx) return;
    renderFrameAtTime(ctx, 540, 960, project, currentTime, imageMapRef.current, activeBranding);
  }, [project, currentTime, activeBranding]);

  // Reset playhead when new project loads
  useEffect(() => {
    stopAllAudio();
    setIsPlaying(false);
    setCurrentTime(0);
  }, [project?.id, stopAllAudio]);

  const startPlayback = useCallback(
    async (fromSec: number) => {
      if (!project) return;
      stopAllAudio();

      const startOffset = fromSec >= effectiveTotalDuration - 0.1 ? 0 : fromSec;
      setCurrentTime(startOffset);
      playStartOffsetRef.current = startOffset;
      playStartWallRef.current = performance.now();

      if (!isMuted) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
          audioCtxRef.current = new AudioCtx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === "suspended") await ctx.resume();

        const vocalBus = createVocalMasteringBus(ctx, ctx.destination);
        const buffers = await loadSceneAudioBuffers(ctx, project);
        const nowAudio = ctx.currentTime + 0.04;

        const remainingSec = Math.max(0.5, project.totalDurationSec - startOffset);
        const bgNodes = startBackgroundMusicBed(
          ctx,
          ctx.destination,
          project.musicMood || "suspense_electronic",
          nowAudio,
          remainingSec
        );
        activeAudioNodesRef.current.push(...bgNodes);

        project.scenes.forEach((scene) => {
          if (scene.endSec <= startOffset) return;
          const relStart = Math.max(0, scene.startSec - startOffset);
          const offsetInsideScene = Math.max(0, startOffset - scene.startSec);

          const buf = buffers.get(scene.id);
          if (buf && !scene.muted) {
            const playDur = Math.min(buf.duration - offsetInsideScene, scene.durationSec - offsetInsideScene);
            if (playDur > 0.02) {
              const src = ctx.createBufferSource();
              src.buffer = buf;
              const gain = ctx.createGain();
              const sceneVol = typeof scene.volume === "number" ? Math.max(0, Math.min(1.5, scene.volume)) : 1.0;
              gain.gain.value = 1.05 * sceneVol;
              src.connect(gain);
              gain.connect(vocalBus);
              src.start(nowAudio + relStart, Math.max(0, offsetInsideScene), playDur);
              activeAudioNodesRef.current.push(src);
            }
          }

          if (!scene.muted && offsetInsideScene < 0.12 && scene.sfx !== "none") {
            triggerSfx(ctx, ctx.destination, scene.sfx, nowAudio + relStart);
          }
        });

        if (buffers.size === 0 && "speechSynthesis" in window) {
          const active = project.scenes.find((s) => s.endSec > startOffset);
          if (active) {
            const utter = new SpeechSynthesisUtterance(active.voiceoverText);
            utter.rate = project.voiceover.speed || 1.0;
            window.speechSynthesis.speak(utter);
          }
        }
      }

      setIsPlaying(true);
    },
    [project, isMuted, stopAllAudio]
  );

  const pausePlayback = useCallback(() => {
    stopAllAudio();
    setIsPlaying(false);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  }, [stopAllAudio]);

  useEffect(() => {
    if (!isPlaying || !project) return;

    const tick = () => {
      const elapsed = (performance.now() - playStartWallRef.current) / 1000;
      const nextTime = playStartOffsetRef.current + elapsed;

      if (nextTime >= effectiveTotalDuration) {
        setCurrentTime(effectiveTotalDuration);
        pausePlayback();
        return;
      }

      setCurrentTime(nextTime);
      if (canvasRef.current) {
        const ctx = canvasRef.current.getContext("2d");
        if (ctx) {
          renderFrameAtTime(ctx, 540, 960, project, nextTime, imageMapRef.current, activeBranding);
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [isPlaying, project, pausePlayback]);

  const handleTogglePlay = () => {
    if (isPlaying) pausePlayback();
    else startPlayback(currentTime);
  };

  /**
   * Clicking the canvas while playing pauses immediately.
   * Clicking while paused drops a numbered pin that goes directly into AI Director Chat!
   */
  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isPlaying) {
      pausePlayback();
      return;
    }
    if (!currentScene) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(4, Math.min(96, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(4, Math.min(96, ((e.clientY - rect.top) / rect.height) * 100));
    onAddPin({
      sceneId: currentScene.id,
      sceneIndex: currentScene.index,
      timestampSec: Number(currentTime.toFixed(1)),
      x: Math.round(x),
      y: Math.round(y),
    });
  };

  const handleSeek = (sec: number) => {
    const clamped = Math.max(0, Math.min(effectiveTotalDuration, sec));
    if (isPlaying) {
      startPlayback(clamped);
    } else {
      setCurrentTime(clamped);
    }
  };

  const handleExportVideo = async () => {
    if (!project || exportProgress !== null) return;
    pausePlayback();
    setExportProgress(1);
    setExportStatus("Preparing 1080×1920 render & mastered voiceover...");

    try {
      const exportCanvas = document.createElement("canvas");
      exportCanvas.width = 1080;
      exportCanvas.height = 1920;
      const ctx = exportCanvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      if (audioCtx.state === "suspended") await audioCtx.resume();
      const dest = audioCtx.createMediaStreamDestination();
      const vocalBus = createVocalMasteringBus(audioCtx, dest);
      const buffers = await loadSceneAudioBuffers(audioCtx, project);

      const videoStream = exportCanvas.captureStream(30);
      const combinedStream = new MediaStream([
        ...videoStream.getVideoTracks(),
        ...dest.stream.getAudioTracks(),
      ]);

      const preferredTypes = [
        "video/mp4;codecs=avc1,mp4a.40.2",
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
      ];
      const mimeType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || "video/webm";
      const ext = mimeType.includes("mp4") ? "mp4" : "webm";

      const recorder = new MediaRecorder(combinedStream, {
        mimeType,
        videoBitsPerSecond: 6_500_000,
      });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };

      const donePromise = new Promise<Blob>((resolve) => {
        recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      });

      recorder.start(200);
      const audioStart = audioCtx.currentTime + 0.05;
      startBackgroundMusicBed(
        audioCtx,
        dest,
        project.musicMood || "suspense_electronic",
        audioStart,
        effectiveTotalDuration
      );
      project.scenes.forEach((scene) => {
        const buf = buffers.get(scene.id);
        if (buf) {
          const exportDur = Math.min(buf.duration, scene.durationSec);
          if (exportDur > 0.02) {
            const src = audioCtx.createBufferSource();
            src.buffer = buf;
            src.connect(vocalBus);
            src.start(audioStart + scene.startSec, 0, exportDur);
          }
        }
        if (scene.sfx !== "none") {
          triggerSfx(audioCtx, dest, scene.sfx, audioStart + scene.startSec);
        }
      });
      if (activeBranding.forcedOutroEnabled) {
        triggerSfx(audioCtx, dest, "sparkle", audioStart + project.totalDurationSec);
      }

      const totalSec = Math.max(2, effectiveTotalDuration);
      const startWall = performance.now();
      setExportStatus("Rendering animated 9:16 video, captions & audio...");

      await new Promise<void>((resolve) => {
        const step = () => {
          const t = (performance.now() - startWall) / 1000;
          if (t >= totalSec) {
            renderFrameAtTime(ctx, 1080, 1920, project, totalSec - 0.01, imageMapRef.current, activeBranding);
            setExportProgress(100);
            resolve();
            return;
          }
          renderFrameAtTime(ctx, 1080, 1920, project, t, imageMapRef.current, activeBranding);
          setExportProgress(Math.min(99, Math.round((t / totalSec) * 100)));
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      recorder.stop();
      const blob = await donePromise;
      await audioCtx.close();

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const slug = project.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32) || "short";
      a.download = `${slug}-reelforge.${ext}`;
      a.click();
      URL.revokeObjectURL(url);

      setExportStatus(`Exported ${ext.toUpperCase()} (${(blob.size / (1024 * 1024)).toFixed(2)} MB)`);
      await onRecordExport(project.id);
    } catch (err) {
      setExportStatus(err instanceof Error ? `Export failed: ${err.message}` : "Export failed");
    } finally {
      setTimeout(() => setExportProgress(null), 1500);
    }
  };

  const handleExportSrt = () => {
    if (!project) return;
    const srt = generateSrtCaptions(project);
    const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${project.id}-captions.srt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportMp4 = async () => {
    if (!project || exportProgress !== null) return;
    setExportProgress(10);
    setExportStatus("Rendering H.264/AAC MP4 & verifying temporal frames...");
    try {
      const res = await fetch("/api/export-mp4", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: project.id }),
      });
      const data = (await res.json()) as {
        public_url?: string;
        render_report?: {
          file_size_bytes?: number;
          duration_sec?: number;
          width?: number;
          height?: number;
          fps?: number;
          temporal_verification?: { motion_smoothness?: number };
        };
        final_qa?: VideoProject["finalQaReport"];
        project?: VideoProject;
        error?: string;
      };
      if (data.final_qa) {
        onUpdateProjectDisplay({ finalQaReport: data.final_qa });
      }
      if (!res.ok || !data.public_url) {
        throw new Error(data.error || "MP4 render blocked/failed");
      }
      setExportProgress(100);
      const a = document.createElement("a");
      a.href = data.public_url;
      a.download = `${project.id}.mp4`;
      a.click();
      const mb = ((data.render_report?.file_size_bytes || 0) / (1024 * 1024)).toFixed(2);
      const resLabel = `${data.render_report?.width || 1080}x${data.render_report?.height || 1920}@${data.render_report?.fps || 30}fps`;
      setExportStatus(`Final QA PASSED (${resLabel}, ${mb} MB, ${data.render_report?.duration_sec}s)`);
      if (data.project) onUpdateProjectDisplay(data.project);
      await onRecordExport(project.id);
    } catch (err) {
      setExportStatus(err instanceof Error ? `MP4 failed: ${err.message}` : "MP4 export failed");
    } finally {
      setTimeout(() => setExportProgress(null), 1500);
    }
  };

  if (!project) {
    return (
      <div className="flex h-full min-h-[640px] flex-col items-center justify-center rounded-2xl border border-white/10 bg-panel/80 p-8 text-center">
        <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-accent/20 text-accent ring-1 ring-accent/40">
          <Film className="h-8 w-8" />
        </div>
        <h3 className="text-lg font-semibold text-white">2. Preview, Pin Frames &amp; Export</h3>
        <p className="mt-2 max-w-md text-sm text-slate-400">
          Paste a script or click <span className="text-neon font-medium">Suggest Ideas</span> on the
          left, then generate your 9:16 video. Pause and click any frame to drop pins into{" "}
          <span className="text-amber-300 font-medium">AI Director Chat</span>.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5 rounded-2xl border border-white/10 bg-panel/90 p-4 shadow-2xl">
      {/* Top Studio Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-white">{project.title}</h2>
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-300 ring-1 ring-emerald-500/30">
              Hook {project.hookScore}/100
            </span>
            {project.intelligenceMeta && !project.intelligenceMeta.approvedForRender && (
              <span className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300 ring-1 ring-amber-400/40">
                Human Review Pending
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400">
            {project.scenes.length} beats • {project.totalDurationSec.toFixed(1)}s • Voice:{" "}
            {project.voiceover.voiceName}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleExportSrt}
            className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-white/10"
            title="Download SRT Subtitles"
          >
            <FileText className="h-3.5 w-3.5 text-neon" />
            SRT
          </button>
          <button
            onClick={handleExportMp4}
            disabled={exportProgress !== null}
            className="flex items-center gap-1.5 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-60"
            title="Render & Verify H.264/AAC MP4 on Server"
          >
            <Download className="h-3.5 w-3.5 text-emerald-300" />
            MP4
          </button>
          <button
            onClick={handleExportVideo}
            disabled={exportProgress !== null}
            className="flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-accent to-neon px-3.5 py-1.5 text-xs font-bold text-slate-950 shadow-lg shadow-accent/25 transition hover:opacity-95 disabled:opacity-60"
          >
            {exportProgress !== null ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Exporting {exportProgress}%
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5" />
                Export Video
              </>
            )}
          </button>
        </div>
      </div>

      {exportStatus && (
        <div className="rounded-lg border border-neon/30 bg-neon/10 px-3 py-1.5 text-xs text-neon">
          {exportStatus}
        </div>
      )}

      {project.finalQaReport && (
        <div
          className={`rounded-xl border px-3 py-2 text-[11px] ${
            project.finalQaReport.passed
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
              : "border-rose-500/45 bg-rose-500/15 text-rose-200"
          }`}
        >
          <div className="flex items-center justify-between font-bold">
            <span>FINAL MP4 QA: {project.finalQaReport.decision}</span>
            <span className="font-mono">
              {project.finalQaReport.resolution} @ {project.finalQaReport.fps}fps • {project.finalQaReport.durationSec}s
            </span>
          </div>
          {project.finalQaReport.hardFailures.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-rose-200">
              {project.finalQaReport.hardFailures.map((f, i) => (
                <li key={i}>
                  [{typeof f.timestampSec === "number" ? `${f.timestampSec}s` : "0s"}] {f.code}: {f.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {refreshBanner && (
        <div className="rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300">
          ✓ {refreshBanner} — verify changes right here on this frame
        </div>
      )}

      {/* Live Readable Captions Quick Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-obsidian/60 px-3 py-2 text-[11px]">
        <span className="font-semibold text-slate-300">Captions:</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={project.captionStyle}
            onChange={(e) =>
              onUpdateProjectDisplay({ captionStyle: e.target.value as CaptionStyle })
            }
            className="rounded-md border border-white/10 bg-panel px-2 py-1 text-[11px] text-white"
          >
            <option value="hormozi_pop">Hormozi Pop</option>
            <option value="bold_highlighter">Bold Highlighter</option>
            <option value="neon_cyber">Neon Cyber</option>
            <option value="minimal_editorial">Clean Editorial</option>
          </select>
          <select
            value={project.captionPosition || "lower_safe"}
            onChange={(e) =>
              onUpdateProjectDisplay({
                captionPosition: e.target.value as "lower_safe" | "center_punch",
              })
            }
            className="rounded-md border border-white/10 bg-panel px-2 py-1 text-[11px] text-white"
          >
            <option value="lower_safe">Lower Safe Zone</option>
            <option value="center_punch">Center Punch</option>
          </select>
          <select
            value={project.captionSize || "large"}
            onChange={(e) =>
              onUpdateProjectDisplay({ captionSize: e.target.value as "medium" | "large" })
            }
            className="rounded-md border border-white/10 bg-panel px-2 py-1 text-[11px] text-white"
          >
            <option value="large">Large Easy-Read</option>
            <option value="medium">Medium</option>
          </select>
        </div>
      </div>

      {/* Phone Canvas Stage with Multi-Pin Dropping */}
      <div className="flex flex-col items-center justify-center">
        <div className="relative aspect-[9/16] w-full max-w-[310px] overflow-hidden rounded-[28px] border-4 border-slate-800 bg-black shadow-[0_0_50px_rgba(124,92,255,0.22)]">
          <canvas
            ref={canvasRef}
            width={540}
            height={960}
            onClick={handleCanvasClick}
            title={isPlaying ? "Click to pause" : "Click frame to add pin to AI Director Chat"}
            className={`h-full w-full object-cover ${isPlaying ? "cursor-pointer" : "cursor-crosshair"}`}
          />

          {/* Paused Hint Pill */}
          {!isPlaying && (
            <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/80 px-3 py-1 text-[10px] font-medium text-amber-300 ring-1 ring-amber-400/40 backdrop-blur">
              Paused • Click frame to pin in AI Chat
            </div>
          )}

          {/* Render ALL numbered pins on the current scene */}
          {!isPlaying &&
            visibleScenePins.map((pin) => (
              <div
                key={pin.id}
                style={{ left: `${pin.x}%`, top: `${pin.y}%` }}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
              >
                <span className="absolute inline-flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-amber-400/50" />
                <div className="relative flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-amber-400 text-[11px] font-black text-slate-950 shadow-lg ring-2 ring-white">
                  {pin.number}
                </div>
              </div>
            ))}

          {!isPlaying && (
            <button
              onClick={handleTogglePlay}
              className="absolute right-3 top-10 flex h-10 w-10 items-center justify-center rounded-full bg-black/65 text-white ring-1 ring-white/30 backdrop-blur transition hover:scale-105 hover:bg-accent"
              aria-label="Play preview"
            >
              <Play className="ml-0.5 h-4 w-4 fill-current" />
            </button>
          )}
        </div>

        {/* Unsplash / Stock Photo Attribution when active scene displays a stock photo */}
        {currentScene?.sceneImages?.some((im) => im.attribution) && (
          <div className="mt-1.5 flex flex-wrap items-center justify-center gap-x-2 text-[10px] text-slate-400">
            {currentScene.sceneImages
              .filter((im) => Boolean(im.attribution))
              .slice(0, 1)
              .map((im, i) => (
                <span key={i}>
                  Photo by{" "}
                  <a
                    href={im.attribution!.photographerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline hover:text-white"
                  >
                    {im.attribution!.photographerName}
                  </a>{" "}
                  on{" "}
                  <a
                    href={
                      im.attribution!.sourceName.startsWith("Openverse")
                        ? process.env.NEXT_PUBLIC_OPENVERSE_SITE_URL || "#"
                        : `${process.env.NEXT_PUBLIC_UNSPLASH_SITE_URL || ""}/?utm_source=video_generator&utm_medium=referral`
                    }
                    target="_blank"
                    rel="noreferrer"
                    className="underline hover:text-white"
                  >
                    {im.attribution!.sourceName}
                  </a>
                </span>
              ))}
          </div>
        )}
      </div>

      {/* Transport & Scrubber */}
      <div className="space-y-2 rounded-xl border border-white/10 bg-obsidian/70 p-3">
        <div className="flex items-center gap-2.5">
          <button
            onClick={handleTogglePlay}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-white hover:bg-accent/90"
          >
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
          </button>
          <button
            onClick={() => handleSeek(0)}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5 text-slate-300 hover:bg-white/10"
            title="Restart"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => {
              if (isPlaying) pausePlayback();
              setIsMuted((m) => !m);
            }}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/5 text-slate-300 hover:bg-white/10"
            title="Mute / Unmute"
          >
            {isMuted ? <VolumeX className="h-4 w-4 text-rose-400" /> : <Volume2 className="h-4 w-4 text-neon" />}
          </button>

          <div className="relative flex-1">
            <input
              type="range"
              min={0}
              max={effectiveTotalDuration}
              step={0.05}
              value={currentTime}
              onChange={(e) => handleSeek(Number(e.target.value))}
              className="h-1.5 w-full cursor-pointer accent-accent"
            />
            {projectComments.map((c) => {
              const pct = Math.min(
                98,
                Math.max(2, (c.timestampSec / Math.max(1, effectiveTotalDuration)) * 100)
              );
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => handleSeek(c.timestampSec)}
                  style={{ left: `${pct}%` }}
                  title={`${c.timestampSec}s: ${c.comment}`}
                  className="absolute -top-1.5 h-3 w-3 -translate-x-1/2 rounded-full border border-black bg-emerald-400 shadow"
                />
              );
            })}
            {framePins.map((p) => {
              const pct = Math.min(
                98,
                Math.max(2, (p.timestampSec / Math.max(1, effectiveTotalDuration)) * 100)
              );
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSeek(p.timestampSec)}
                  style={{ left: `${pct}%` }}
                  title={`Pin #${p.number} @ ${p.timestampSec}s`}
                  className="absolute -top-2 h-3.5 w-3.5 -translate-x-1/2 rounded-full border border-black bg-amber-400 shadow"
                />
              );
            })}
          </div>

          <span className="font-mono text-xs text-slate-300">
            {currentTime.toFixed(1)}s / {effectiveTotalDuration.toFixed(1)}s
          </span>
        </div>

        {/* Active Scene Voiceover Transcript */}
        {currentScene && (
          <div className="rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-xs">
            <span className="mr-2 font-bold uppercase text-neon">
              Scene #{currentScene.index + 1} Voiceover:
            </span>
            <span className="text-slate-200">&ldquo;{currentScene.voiceoverText}&rdquo;</span>
          </div>
        )}

        {/* Pre-Export Final Review Checklist */}
        {project && project.scenes.length > 0 && (() => {
          const allVisualsValid = project.scenes.every((s) => Boolean(s.generatedImageUrl || s.preferCanvasDiagram || s.motif));
          const noRejectedActive = project.scenes.every((s) => s.visualRankingStatus !== "rejected");
          const mlEvaluatedAll = project.scenes.every((s) => s.visualRankingStatus === "ml_approved");
          const anyEvaluated = project.scenes.some((s) => Boolean(s.visualRankingStatus && s.visualRankingStatus !== "not_evaluated"));
          const allAudioPresent = project.scenes.every((s) => Boolean(s.audioUrl) || Boolean(s.muted));
          const noTruncation = project.scenes.every(
            (s) => !s.audioDurationSec || s.audioDurationSec <= s.durationSec * 1.14 + 0.15
          );
          const rightsOk = project.scenes.every(
            (s) => !s.sceneImages?.some((im) => im.rights?.status === "NON_COMMERCIAL_RESTRICTED")
          );
          const durationOk = effectiveTotalDuration <= 90;
          const checks: Array<{ label: string; state: "passed" | "warning" | "failed" | "not_evaluated"; detail: string }> = [
            { label: "Visuals", state: allVisualsValid ? "passed" : "failed", detail: allVisualsValid ? "All scenes have visuals" : "Missing scene visual" },
            { label: "No Rejected", state: noRejectedActive ? "passed" : "failed", detail: noRejectedActive ? "No rejected visual active" : "Rejected visual active" },
            { label: "ML Ranking", state: mlEvaluatedAll ? "passed" : anyEvaluated ? "warning" : "not_evaluated", detail: mlEvaluatedAll ? "ML verified" : anyEvaluated ? "Mixed/fallback ranking" : "Not evaluated" },
            { label: "Narration Audio", state: allAudioPresent ? "passed" : "warning", detail: allAudioPresent ? "All audio tracks present" : "Missing scene audio" },
            { label: "No Truncation", state: noTruncation ? "passed" : "warning", detail: noTruncation ? "Speech fits scene" : "Narration exceeds 1.14x" },
            { label: "Licensing", state: rightsOk ? "passed" : "failed", detail: rightsOk ? "Rights verified" : "Non-commercial restriction" },
            { label: "Duration", state: durationOk ? "passed" : "warning", detail: `${effectiveTotalDuration.toFixed(1)}s` },
          ];
          return (
            <div className="rounded-lg border border-white/10 bg-black/30 p-2 text-[10px]">
              <div className="mb-1.5 font-semibold text-slate-300">Final Review Checklist</div>
              <div className="flex flex-wrap gap-1.5">
                {checks.map((ck) => (
                  <span
                    key={ck.label}
                    title={ck.detail}
                    className={`rounded px-2 py-0.5 font-semibold ${
                      ck.state === "passed"
                        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                        : ck.state === "warning"
                          ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                          : ck.state === "failed"
                            ? "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                            : "bg-slate-700/60 text-slate-300 border border-white/10"
                    }`}
                  >
                    {ck.label}: {ck.state.replace("_", " ")}
                  </span>
                ))}
              </div>
            </div>
          );
        })()}

        {/* Scene Beat Strip */}
        <div className="grid grid-cols-2 gap-1.5 pt-1 sm:grid-cols-4">
          {project.scenes.map((scene) => {
            const active = currentScene?.id === scene.id;
            return (
              <button
                key={scene.id}
                type="button"
                onClick={() => handleSeek(scene.startSec + 0.05)}
                className={`rounded-lg border p-2 text-left transition ${
                  active
                    ? "border-neon bg-neon/10 text-white"
                    : "border-white/10 bg-white/[0.03] text-slate-400 hover:border-white/25"
                }`}
              >
                <div className="flex items-center justify-between text-[10px] font-bold uppercase">
                  <span className="text-neon">
                    #{scene.index + 1} {scene.beatType}
                  </span>
                  <span>{scene.durationSec.toFixed(1)}s</span>
                </div>
                <p className="mt-0.5 truncate text-[11px] font-medium text-slate-200">
                  {scene.headlineText}
                </p>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
