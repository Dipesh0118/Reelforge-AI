/**
 * Deterministic parser for structured creator scripts containing:
 * - Header metadata (`TITLE:`, `DURATION:`, `FORMAT:`, `STYLE:`)
 * - `FULL SCRIPT` section with `Scene N (MM:SS - MM:SS)` + `Voiceover:`
 * - `REFERENCE IMAGES WITH EXACT TIMESTAMPS` section with multiple timed `Image K:` blocks per scene
 */

export interface TimedReferenceSpec {
  sceneNum: number;
  imageIndex: number;
  startSec: number;
  endSec: number;
  url: string;
}

export interface StructuredScriptExtraction {
  title?: string;
  durationSec?: number;
  style?: string;
  cleanScriptForMl: string;
  timedReferences: TimedReferenceSpec[];
}

export function parseTimecodeToSec(tc: string): number | undefined {
  const trimmed = tc.trim();
  const mmss = /^(\d+):(\d{2})(?:\.(\d+))?$/.exec(trimmed);
  if (mmss) {
    return Number(mmss[1]) * 60 + Number(mmss[2]) + (mmss[3] ? Number(`0.${mmss[3]}`) : 0);
  }
  const secOnly = /^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?$/i.exec(trimmed);
  if (secOnly) {
    return Number(secOnly[1]);
  }
  return undefined;
}

export function extractStructuredScriptAndReferences(rawInput: string): StructuredScriptExtraction {
  const titleMatch = /(?:^|\n)\s*TITLE\s*:\s*([^\n]+)/i.exec(rawInput);
  const durMatch = /(?:^|\n)\s*DURATION\s*:\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/i.exec(rawInput);
  const styleMatch = /(?:^|\n)\s*STYLE\s*:\s*([^\n]+)/i.exec(rawInput);

  // Split off REFERENCE IMAGES section so its "Scene 1:" headers never create duplicate scenes
  const refSectionIdx = rawInput.search(/(?:^|\n)\s*={3,}\s*\n\s*REFERENCE\s+IMAGES[^\n]*\n\s*={3,}/i);
  const scriptPart = refSectionIdx >= 0 ? rawInput.slice(0, refSectionIdx) : rawInput;
  const refPart = refSectionIdx >= 0 ? rawInput.slice(refSectionIdx) : "";

  const timedReferences: TimedReferenceSpec[] = [];

  if (refPart) {
    const refSceneBlocks = Array.from(
      refPart.matchAll(/(?:^|\n)\s*Scene\s+(\d+)\s*:?\s*\n([\s\S]*?)(?=(?:\n\s*Scene\s+\d+\s*:?|$))/gi)
    );
    for (const sb of refSceneBlocks) {
      const sceneNum = Number(sb[1]);
      const body = sb[2] || "";
      const imgBlocks = Array.from(
        body.matchAll(
          /(?:^|\n)\s*Image\s+(\d+)\s*:?\s*\n([\s\S]*?)(?=(?:\n\s*Image\s+\d+\s*:?|$))/gi
        )
      );
      if (imgBlocks.length > 0) {
        for (const ib of imgBlocks) {
          const imageIndex = Number(ib[1]);
          const ibody = ib[2] || "";
          const stM = /(?:^|\n)\s*Start\s*:\s*([^\n]+)/i.exec(ibody);
          const enM = /(?:^|\n)\s*End\s*:\s*([^\n]+)/i.exec(ibody);
          const urlM = /(?:^|\n)\s*(?:Image\s+|Reference\s+)?URL\s*:\s*\n?\s*(https?:\/\/\S+)/i.exec(ibody);
          const startSec = stM ? parseTimecodeToSec(stM[1]) : undefined;
          const endSec = enM ? parseTimecodeToSec(enM[1]) : undefined;
          const url = urlM?.[1]?.trim();
          if (url && typeof startSec === "number" && typeof endSec === "number" && endSec > startSec) {
            timedReferences.push({ sceneNum, imageIndex, startSec, endSec, url });
          }
        }
      } else {
        const urlM = /(?:Image|Reference)?\s*URL\s*:\s*\n?\s*(https?:\/\/\S+)/i.exec(body);
        if (urlM?.[1]) {
          timedReferences.push({
            sceneNum,
            imageIndex: 1,
            startSec: Math.max(0, (sceneNum - 1) * 10),
            endSec: sceneNum * 10,
            url: urlM[1].trim(),
          });
        }
      }
    }
  } else {
    // Also support inline "Image URL:" / "Reference URL:" inside Scene blocks
    const inlineBlocks = Array.from(
      scriptPart.matchAll(
        /(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?SCENE\s+(\d+)[^\n]*\n([\s\S]*?)(?=(?:\n\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:SCENE\s+\d+|FINAL\s+SCENE)|$))/gi
      )
    );
    for (const m of inlineBlocks) {
      const sceneNum = Number(m[1]);
      const blockBody = m[2] || "";
      const urlM = /(?:Image|Reference)\s+URL\s*:\s*\n?\s*(https?:\/\/\S+)/i.exec(blockBody);
      if (urlM?.[1]) {
        timedReferences.push({
          sceneNum,
          imageIndex: 1,
          startSec: 0,
          endSec: 0,
          url: urlM[1].trim(),
        });
      }
    }
  }

  const cleanScriptForMl = scriptPart
    .replace(/(?:^|\n)\s*={3,}\s*$/gim, "")
    .replace(/(?:^|\n)\s*FULL\s+SCRIPT\s*$/gim, "")
    .replace(/\b(?:Image|Reference)\s+URL\s*:\s*\n?\s*https?:\/\/\S+/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    title: titleMatch?.[1]?.trim(),
    durationSec: durMatch ? Number(durMatch[1]) : undefined,
    style: styleMatch?.[1]?.trim(),
    cleanScriptForMl,
    timedReferences,
  };
}
