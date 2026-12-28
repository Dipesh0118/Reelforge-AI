import { readBrandProfile } from "@/lib/brand-profile";
import type { AudioTimelineItem, BrandProfile, CanonicalTimeline, PlatformTarget, VideoProject, VideoScene } from "@/types/studio";

export const EXPORT_PLATFORM_PROFILES: Record<
  PlatformTarget,
  { label: string; safeAreaTopPx: number; safeAreaBottomPx: number; maxRecommendedSec: number; videoBitrateKbps: number }
> = {
  instagram_reels: {
    label: "Instagram Reels (9:16)",
    safeAreaTopPx: 140,
    safeAreaBottomPx: 260,
    maxRecommendedSec: 90,
    videoBitrateKbps: 6500,
  },
  youtube_shorts: {
    label: "YouTube Shorts (9:16)",
    safeAreaTopPx: 130,
    safeAreaBottomPx: 240,
    maxRecommendedSec: 60,
    videoBitrateKbps: 7500,
  },
  tiktok: {
    label: "TikTok Vertical (9:16)",
    safeAreaTopPx: 150,
    safeAreaBottomPx: 300,
    maxRecommendedSec: 90,
    videoBitrateKbps: 6000,
  },
};

function computeSceneSubBeats(
  scene: VideoScene,
  brand: BrandProfile
): CanonicalTimeline["events"][number]["subBeats"] {
  const images =
    scene.sceneImages && scene.sceneImages.length > 0
      ? scene.sceneImages
      : [
          {
            url: scene.generatedImageUrl || "",
            keywords: scene.searchKeywords || scene.headlineText,
            source: scene.generatedImageUrl ? "primary" : "animated_explainer_canvas",
            motif: scene.motif,
            preferCanvasDiagram: scene.preferCanvasDiagram,
          },
        ];

  const count = images.length;
  if (count <= 1) {
    return [
      {
        subIndex: 0,
        startSec: Number(scene.startSec.toFixed(2)),
        endSec: Number(scene.endSec.toFixed(2)),
        imageUrl: images[0]?.url || scene.generatedImageUrl || "",
        keywords: images[0]?.keywords || scene.searchKeywords || scene.headlineText,
        source: images[0]?.source || "animated_explainer_canvas",
        motif: images[0]?.motif || scene.motif,
        preferCanvasDiagram: Boolean(images[0]?.preferCanvasDiagram ?? scene.preferCanvasDiagram),
        animation: scene.animation,
        motionIntensity: scene.motionIntensity,
      },
    ];
  }

  let clauses = scene.voiceoverText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (clauses.length < count) {
    clauses = scene.voiceoverText
      .split(/(?<=[.!?,;—])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const slot = scene.durationSec / count;
  const subBeats: CanonicalTimeline["events"][number]["subBeats"] = [];
  let cursor = scene.startSec;

  for (let i = 0; i < count; i++) {
    const clauseWeight = clauses[i] ? Math.max(0.65, clauses[i].length) : 1.0;
    const totalWeight =
      clauses.length >= count
        ? clauses.slice(0, count).reduce((a, c) => a + Math.max(0.65, c.length), 0)
        : count;
    const dur =
      i === count - 1
        ? Math.max(0.8, scene.endSec - cursor)
        : clauses.length >= count
          ? Math.max(1.2, (scene.durationSec * clauseWeight) / Math.max(1, totalWeight))
          : slot;
    const subStart = Number(cursor.toFixed(2));
    const subEnd = Number((i === count - 1 ? scene.endSec : Math.min(scene.endSec, cursor + dur)).toFixed(2));
    cursor = subEnd;

    const animOrder: VideoScene["animation"][] = [
      scene.animation,
      "parallax_pan_right",
      "ken_burns_zoom",
      "parallax_pan_left",
      "cinematic_push",
    ];

    subBeats.push({
      subIndex: i,
      startSec: subStart,
      endSec: subEnd,
      imageUrl: images[i]?.url || "",
      keywords: images[i]?.keywords || scene.searchKeywords || scene.headlineText,
      source: images[i]?.source || "animated_explainer_canvas",
      motif: images[i]?.motif || scene.motif,
      preferCanvasDiagram: Boolean(images[i]?.preferCanvasDiagram),
      animation: animOrder[i % animOrder.length],
      motionIntensity: scene.motionIntensity,
    });
  }

  return subBeats;
}

export interface PreviewExportParityReport {
  parityPassed: boolean;
  previewDurationSec: number;
  exportedDurationSec: number;
  durationDeltaSec: number;
  canonicalSubBeats: number;
  exportedSubBeats: number;
  subBeatParity: boolean;
  outroParity: boolean;
  resolutionParity: boolean;
  watermarkParity: boolean;
  visualParity?: {
    visualParityPassed: boolean;
    geometryParity: boolean;
    watermarkPositionParity: boolean;
    pixelToleranceParity: boolean;
    audioFadeParity: boolean;
    progressBarActive: boolean;
    captionBandContrast: number;
    boundaryPixelDeltas: number[];
    withinSceneMotionDeltas: number[];
    outroContrast: number;
    audioBodyRms: number;
    audioTailRms: number;
    issues: string[];
  };
  issues: string[];
}

export function verifyPreviewExportParity(
  project: VideoProject,
  renderReport: Record<string, unknown>
): PreviewExportParityReport {
  const timeline = project.canonicalTimeline || buildCanonicalTimeline(project);
  const canonicalSubBeats = timeline.events.reduce((acc, ev) => acc + ev.subBeats.length, 0);
  const exportedSubBeats = Number(renderReport.sub_beats_rendered ?? canonicalSubBeats);
  const endingStrategy = project.brandProfile?.endingStrategy || "branded_card";
  const forcedOutroOn = Boolean(renderReport.forced_outro_rendered);
  const outroSec = Number(renderReport.outro_duration_sec ?? (forcedOutroOn ? 2.4 : 0));
  const previewRawTotal = Number((timeline.totalDurationSec + (endingStrategy === "narrative_payoff" ? 0 : outroSec)).toFixed(2));
  const exportedDurationSec = Number(renderReport.duration_sec ?? previewRawTotal);
  const durationDeltaSec = Number(Math.abs(previewRawTotal - exportedDurationSec).toFixed(2));

  const subBeatParity = canonicalSubBeats === exportedSubBeats;
  const resolutionParity =
    Number(renderReport.width ?? 1080) === timeline.width && Number(renderReport.height ?? 1920) === timeline.height && Number(renderReport.fps ?? 30) === timeline.fps;
  const expectedCopy = (project.envBranding?.copyrightName || "ReelForge Studio").replace(/^©\s*/, "").trim().toLowerCase();
  const renderedCopy = String(renderReport.copyright_label || "").replace(/^©\s*/, "").trim().toLowerCase();
  const watermarkParity = !expectedCopy || !renderedCopy || renderedCopy.includes(expectedCopy) || expectedCopy.includes(renderedCopy);
  const outroParity = forcedOutroOn === Boolean(project.envBranding?.forcedOutroEnabled ?? true) || endingStrategy === "narrative_payoff";
  const visualParity = renderReport.visual_parity as PreviewExportParityReport["visualParity"] | undefined;

  const issues: string[] = [];
  if (!subBeatParity) issues.push(`Sub-beat count mismatch: preview=${canonicalSubBeats}, exported=${exportedSubBeats}`);
  if (!resolutionParity) issues.push(`Canvas geometry mismatch vs 1080x1920@30fps`);
  if (!outroParity) issues.push(`Forced outro parity mismatch`);
  if (!watermarkParity) issues.push(`Copyright watermark mismatch: ${renderedCopy}`);
  if (durationDeltaSec > 0.75) issues.push(`Preview vs export duration delta ${durationDeltaSec}s exceeds 0.75s`);
  if (visualParity && !visualParity.visualParityPassed) {
    issues.push(...(visualParity.issues || ["Rendered pixel/boundary parity check failed"]));
  }

  return {
    parityPassed: issues.length === 0,
    previewDurationSec: previewRawTotal,
    exportedDurationSec,
    durationDeltaSec,
    canonicalSubBeats,
    exportedSubBeats,
    subBeatParity,
    outroParity,
    resolutionParity,
    watermarkParity,
    visualParity,
    issues,
  };
}

export function validateTimelineBudget(
  scenes: VideoScene[],
  requestedTargetSec?: number
): NonNullable<CanonicalTimeline["timingValidation"]> {
  const totalSceneDurationSec = Number(
    scenes.reduce((acc, sc) => acc + Math.max(0, Number(sc.durationSec || 0)), 0).toFixed(2)
  );
  const totalNarrationDurationSec = Number(
    scenes
      .reduce((acc, sc) => acc + Math.max(0, Number(sc.audioDurationSec || sc.semanticBeat?.estimatedSpeechSec || 0)), 0)
      .toFixed(2)
  );
  const marginSec = Number((scenes.length * 0.1).toFixed(2));
  const fitsSpeech = totalSceneDurationSec + 0.05 >= totalNarrationDurationSec + marginSec;
  const exceedsTarget =
    typeof requestedTargetSec === "number" && requestedTargetSec > 0 && totalSceneDurationSec > requestedTargetSec + 2.5;

  let conflictMessage: string | undefined;
  if (!fitsSpeech) {
    conflictMessage = `Total scene duration (${totalSceneDurationSec}s) is shorter than narration + safety margin (${(totalNarrationDurationSec + marginSec).toFixed(2)}s).`;
  } else if (exceedsTarget) {
    conflictMessage = `Actual narration pacing (${totalSceneDurationSec}s) exceeds requested target (${requestedTargetSec}s); scenes were preserved without cutting spoken words.`;
  }

  return {
    valid: fitsSpeech,
    requestedTargetSec,
    totalSceneDurationSec,
    totalNarrationDurationSec,
    conflictMessage,
  };
}

export function buildAudioTimeline(project: VideoProject, brand: BrandProfile): AudioTimelineItem[] {
  const items: AudioTimelineItem[] = [];
  for (const sc of project.scenes) {
    if (sc.audioUrl) {
      items.push({
        id: `voice_${sc.id}`,
        type: "voice",
        startTime: Number(sc.startSec.toFixed(2)),
        duration: Number(Math.max(0.5, sc.audioDurationSec || sc.durationSec).toFixed(2)),
        source: sc.audioUrl,
        volume: typeof sc.volume === "number" ? Math.max(0, Math.min(1.5, sc.volume)) : 1.0,
        muted: Boolean(sc.muted),
        sceneId: sc.id,
      });
    }
    if (sc.sfx && sc.sfx !== "none") {
      items.push({
        id: `sfx_${sc.id}`,
        type: "sfx",
        startTime: Number(sc.startSec.toFixed(2)),
        duration: sc.sfx === "riser" ? 0.55 : 0.35,
        source: `procedural_sfx:${sc.sfx}`,
        volume: 0.28,
        muted: Boolean(sc.muted),
        sceneId: sc.id,
      });
    }
  }
  if (brand.musicEnabled && project.musicMood !== "none" && project.totalDurationSec > 0.5) {
    items.push({
      id: `music_${project.id}`,
      type: "music",
      startTime: 0,
      duration: Number(project.totalDurationSec.toFixed(2)),
      source: `procedural_bed:${project.musicMood}`,
      volume: 0.22,
      muted: false,
      fadeIn: 0.8,
      fadeOut: 0.6,
    });
  }
  return items;
}

export function buildCanonicalTimeline(
  project: VideoProject,
  brandOverride?: BrandProfile
): CanonicalTimeline {
  const brand = brandOverride || project.brandProfile || readBrandProfile();
  return {
    version: "1.0",
    width: 1080,
    height: 1920,
    fps: 30,
    totalDurationSec: Number(project.totalDurationSec.toFixed(2)),
    brandProfile: brand,
    audioTimeline: buildAudioTimeline(project, brand),
    timingValidation: validateTimelineBudget(project.scenes),
    events: project.scenes.map((sc) => ({
      sceneIndex: sc.index,
      sceneId: sc.id,
      startSec: Number(sc.startSec.toFixed(2)),
      endSec: Number(sc.endSec.toFixed(2)),
      beatType: sc.beatType,
      headlineText: sc.headlineText,
      voiceoverText: sc.voiceoverText,
      audioUrl: sc.audioUrl,
      volume: typeof sc.volume === "number" ? sc.volume : 1.0,
      muted: Boolean(sc.muted),
      sfx: sc.sfx,
      transitionIn: sc.transitionIn || brand.transitionStyle,
      subBeats: computeSceneSubBeats(sc, brand),
    })),
  };
}
