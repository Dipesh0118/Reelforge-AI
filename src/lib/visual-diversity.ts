import type { AnimationPreset, VideoScene } from "@/types/studio";

export interface VisualDiversityReport {
  diversityScore: number;
  consecutiveSameSourceRuns: number;
  consecutiveSameAnimationRuns: number;
  staticCanvasRatio: number;
  warnings: string[];
}

const MOTION_PRESETS: AnimationPreset[] = [
  "whip_zoom_punch",
  "cinematic_push",
  "parallax_pan_right",
  "ken_burns_zoom",
  "parallax_pan_left",
  "floating_3d_tilt",
];

/**
 * Prevents repetitive slideshow pacing by varying consecutive camera/motion presets
 * and reporting visual-type, source, and static-ratio diversity metrics.
 */
export function enforceAndMeasureVisualDiversity(scenes: VideoScene[]): {
  scenes: VideoScene[];
  report: VisualDiversityReport;
} {
  if (scenes.length === 0) {
    return {
      scenes,
      report: {
        diversityScore: 100,
        consecutiveSameSourceRuns: 0,
        consecutiveSameAnimationRuns: 0,
        staticCanvasRatio: 0,
        warnings: [],
      },
    };
  }

  let prevAnim: AnimationPreset | null = null;
  let prevSource: string | null = null;
  let consecutiveSameSourceRuns = 0;
  let consecutiveSameAnimationRuns = 0;
  let canvasOnlyCount = 0;

  const adjusted = scenes.map((sc, idx) => {
    let anim = sc.animation;
    if (prevAnim && anim === prevAnim) {
      anim = MOTION_PRESETS[(MOTION_PRESETS.indexOf(anim) + idx + 1) % MOTION_PRESETS.length];
    }
    if (prevAnim && anim === prevAnim) {
      consecutiveSameAnimationRuns += 1;
    }
    prevAnim = anim;

    const src = sc.sceneImages?.[0]?.source || (sc.generatedImageUrl ? "image" : "animated_explainer_canvas");
    if (prevSource && src === prevSource) {
      consecutiveSameSourceRuns += 1;
    }
    prevSource = src;

    if (!sc.generatedImageUrl) {
      canvasOnlyCount += 1;
    }

    return anim !== sc.animation ? { ...sc, animation: anim } : sc;
  });

  const staticCanvasRatio = Number((canvasOnlyCount / Math.max(1, scenes.length)).toFixed(2));
  const warnings: string[] = [];
  if (staticCanvasRatio > 0.5) {
    warnings.push(`${Math.round(staticCanvasRatio * 100)}% of scenes fell back to procedural canvas without photos/keyframes.`);
  }
  if (consecutiveSameSourceRuns >= Math.max(2, Math.floor(scenes.length / 2))) {
    warnings.push(`Repeated visual source across ${consecutiveSameSourceRuns} consecutive scene boundaries.`);
  }

  const penalty = consecutiveSameSourceRuns * 6 + consecutiveSameAnimationRuns * 8 + (staticCanvasRatio > 0.5 ? 18 : 0);
  return {
    scenes: adjusted,
    report: {
      diversityScore: Math.max(25, Math.min(100, 100 - penalty)),
      consecutiveSameSourceRuns,
      consecutiveSameAnimationRuns,
      staticCanvasRatio,
      warnings,
    },
  };
}
