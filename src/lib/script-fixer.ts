import type { VideoScene } from "@/types/studio";

export interface VoiceoverFeedbackFix {
  shouldFixVoiceover: boolean;
  voiceoverText: string;
  extractedEndText?: string;
  changed: boolean;
}

const VOICEOVER_COMPLAINT_RE =
  /(?:\b(?:don'?t|dont|do not|stop|never|remove|strip|cut|avoid)\s+(?:say|read|speak|reading|saying)\b|not\s+(?:a\s+)?part\s+of\s+(?:the\s+)?script|was\s+a?\s*instruction|spoken\s+text|voiceover\s+(?:wrong|mistake|says|reading)|say\s+.*instead)/i;

/**
 * Detects when human review / AI Director feedback points out leaked instructions
 * or unwanted spoken phrases (e.g. "dont say end with text it was ainstruction not a part of script"),
 * strips those directives from voiceoverText while rescuing any on-screen text directive.
 */
export function applyVoiceoverFeedbackFix(
  scene: Pick<VideoScene, "voiceoverText" | "headlineText" | "endScreenText">,
  feedbackText: string,
  rejectionReasons: string[] = []
): VoiceoverFeedbackFix {
  const combined = `${feedbackText} ${rejectionReasons.join(" ")}`.trim();
  const hasExplicitVoComplaint =
    VOICEOVER_COMPLAINT_RE.test(feedbackText) || rejectionReasons.includes("does_not_match_narration");

  const orig = (scene.voiceoverText || "").trim();
  let cleaned = orig;
  let extractedEndText: string | undefined;

  // 1. Rescue inline "End with text: '...'" overlay text and strip directive from spoken text
  const endMatch = /\bEnd\s+with\s+text\s*:?\s*["“*]*([^"\n*”]+)/i.exec(cleaned);
  if (endMatch?.[1]) {
    extractedEndText = endMatch[1].replace(/[*"]/g, "").trim();
  }

  cleaned = cleaned
    .replace(
      /\s*["“”']?\s*\*{0,2}\b(?:Visual(?:s|\s+direction)?|Animation(?:\s+direction)?|On-screen text|End\s+with\s+text|Production\s+Instructions?)\b\*{0,2}\s*:[\s\S]*$/i,
      ""
    )
    .trim();

  // 2. If user specifically said "dont say <phrase>" / "don't read <phrase>", strip matching span
  if (VOICEOVER_COMPLAINT_RE.test(feedbackText)) {
    const specificPhrase =
      /(?:don'?t|dont|do not|stop|never|remove|cut)\s+(?:say|read|speak|saying|reading)\s+["“']?([a-z0-9\s]{3,40}?)["”']?(?:\s+(?:it|that|this|was|because|in|from)|[.,;!?]|$)/i.exec(
        combined
      );
    if (specificPhrase?.[1]) {
      const target = specificPhrase[1].trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Strip from that phrase onward if it starts a trailing stage/end-text instruction, else strip the phrase itself
      cleaned = cleaned
        .replace(new RegExp(`\\s*${target}\\s*:?\\s*["“”']?.*$`, "i"), "")
        .trim();
    }
  }

  cleaned = cleaned.replace(/^["“]+|["”]+$/g, "").replace(/\s+/g, " ").trim();
  const changed = Boolean(cleaned && cleaned.length >= 6 && cleaned !== orig);

  return {
    shouldFixVoiceover: hasExplicitVoComplaint,
    voiceoverText: changed ? cleaned : orig,
    extractedEndText,
    changed,
  };
}
