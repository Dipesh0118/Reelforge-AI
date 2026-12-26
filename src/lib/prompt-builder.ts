import type { SceneOperationDecision } from "@/types/intelligence";
import type { ReferenceImage } from "@/types/studio";

export interface EngineeredPromptBundle {
  generationPrompt: string;
  negativePrompt: string;
  searchKeywords: string;
  subQueries: string[];
  cameraVariation: string;
  styleTag: string;
}

const CAMERA_VARIATIONS = [
  "extreme_close_up",
  "medium_dynamic",
  "low_angle_push",
  "eye_level_orbit",
  "over_the_shoulder",
  "wide_establishing",
];

/**
 * Dedicated Generation Prompt Builder:
 * Combines script intent, global style consistency, reference identity, camera variation,
 * and negative constraints without altering spoken narration.
 */
export function buildEngineeredScenePrompt(params: {
  decision: SceneOperationDecision;
  sceneIndex: number;
  globalStyle: string;
  globalLighting: string;
  previousCamera?: string;
  references: ReferenceImage[];
  repairInstructions?: string[];
}): EngineeredPromptBundle {
  const { decision, sceneIndex, globalStyle, globalLighting, previousCamera, references, repairInstructions } = params;
  const vp = decision.visual_plan;

  // Enforce controlled camera angle variation so consecutive scenes never look static/repetitive
  let camera = vp.camera || CAMERA_VARIATIONS[sceneIndex % CAMERA_VARIATIONS.length];
  if (previousCamera && camera === previousCamera) {
    camera = CAMERA_VARIATIONS[(sceneIndex + 2) % CAMERA_VARIATIONS.length];
  }

  const refDesc =
    decision.op === "REUSE_REFERENCE" && references.length > 0
      ? `featuring recurring subject "${references[0].name}" (${references[0].role}) consistently`
      : "";

  const repairClause =
    repairInstructions && repairInstructions.length > 0
      ? `CORRECTIONS REQUIRED: ${repairInstructions.join("; ")}.`
      : "";

  const subject = (vp.subject || "subject").replace(/_/g, " ");
  const secondary = vp.secondary_subject ? vp.secondary_subject.replace(/_/g, " ") : "";

  const generationPrompt = [
    `${globalStyle}, ${globalLighting} lighting`,
    `visual_type=${vp.visual_type}, aspect=9:16 vertical`,
    `camera=${camera}, motion=${vp.camera_motion}`,
    `primary_subject=${subject}${secondary ? ` + ${secondary}` : ""}`,
    refDesc,
    repairClause,
    decision.generation.prompt,
  ]
    .filter(Boolean)
    .join(" | ");

  const rawSearch = decision.generation.search_keywords || [subject, secondary].filter(Boolean).join(" ").trim();
  const baseWords = rawSearch.split(/\s+/).filter(Boolean);
  const subQueries =
    baseWords.length >= 2
      ? [baseWords.slice(0, 2).join(" "), ...(secondary ? [`${subject} ${secondary}`] : [])].slice(0, 3)
      : [rawSearch || "cinematic scene"];

  return {
    generationPrompt,
    negativePrompt:
      decision.generation.negative_prompt || "watermark, unrelated_objects, blurry, distorted_anatomy, random_text",
    searchKeywords: rawSearch || subject,
    subQueries,
    cameraVariation: camera,
    styleTag: `${globalStyle}:${globalLighting}`,
  };
}
