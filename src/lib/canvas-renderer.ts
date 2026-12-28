import type { CaptionStyle, EnvBrandingConfig, VideoProject, VideoScene } from "@/types/studio";
import { renderContextAnimatedScene } from "@/lib/scene-illustrator";

export interface LoadedImageMap {
  [refId: string]: HTMLImageElement;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - Math.max(0, Math.min(1, t)), 3);
}

function easeOutBack(t: number): number {
  const c1 = 1.4;
  const c3 = c1 + 1;
  const x = Math.max(0, Math.min(1, t));
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  panX = 0.5
) {
  const imgRatio = img.width / Math.max(1, img.height);
  const boxRatio = dw / Math.max(1, dh);
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;

  if (imgRatio > boxRatio) {
    sw = img.height * boxRatio;
    const clampedPan = Math.max(0.1, Math.min(0.9, panX));
    sx = (img.width - sw) * clampedPan;
  } else {
    sh = img.width / boxRatio;
    sy = (img.height - sh) / 2;
  }
  ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
}

interface SyncedSubBeat {
  subIdx: number;
  subLocalT: number;
  subSlotDur: number;
}

/**
 * Syncs multi-image sub-beats directly to spoken wordTimings & sentence/clause keywords
 * so each image appears the exact moment its corresponding text is spoken.
 */
function resolveSyncedSubBeat(
  scene: VideoScene,
  localT: number,
  subCount: number
): SyncedSubBeat {
  if (subCount <= 1) {
    return { subIdx: 0, subLocalT: localT, subSlotDur: scene.durationSec };
  }

  // Respect explicit sub-beat timestamps when provided (e.g. timed reference images)
  if (scene.subBeatAssets && scene.subBeatAssets.length === subCount) {
    const hasExactTimes = scene.subBeatAssets.every(
      (sb) => typeof sb.startSec === "number" && typeof sb.endSec === "number" && sb.endSec > sb.startSec
    );
    if (hasExactTimes) {
      const globalT = (scene.startSec || 0) + localT;
      let idx = scene.subBeatAssets.findIndex((sb) => globalT >= sb.startSec! && globalT < sb.endSec!);
      if (idx === -1) {
        idx = globalT < (scene.subBeatAssets[0].startSec || 0) ? 0 : scene.subBeatAssets.length - 1;
      }
      const active = scene.subBeatAssets[idx];
      return {
        subIdx: idx,
        subLocalT: Math.max(0, globalT - active.startSec!),
        subSlotDur: Math.max(0.35, active.endSec! - active.startSec!),
      };
    }
  }

  // Split voiceover into spoken sentence clauses
  let clauses = scene.voiceoverText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (clauses.length < subCount) {
    clauses = scene.voiceoverText
      .split(/(?<=[.!?,;—])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const timings = scene.wordTimings || [];
  let ranges: Array<{ start: number; end: number; text: string }> = [];

  if (timings.length >= subCount && clauses.length >= 2) {
    // Map each spoken clause's word span to exact wordTimings timestamps
    let wCursor = 0;
    ranges = clauses.map((clause, idx) => {
      const wc = Math.max(1, clause.split(/\s+/).filter(Boolean).length);
      const startWordIdx = Math.min(timings.length - 1, wCursor);
      const endWordIdx =
        idx === clauses.length - 1
          ? timings.length - 1
          : Math.min(timings.length - 1, wCursor + wc - 1);
      wCursor += wc;

      const start = idx === 0 ? 0 : Math.max(0, timings[startWordIdx].startSec - scene.startSec);
      const end =
        idx === clauses.length - 1
          ? scene.durationSec
          : Math.max(start + 0.25, timings[endWordIdx].endSec - scene.startSec);
      return { start, end, text: clause };
    });

    // If subCount < clauses.length, merge trailing clauses into last range; if > clauses, split evenly across ranges
    if (ranges.length > subCount) {
      ranges = ranges.slice(0, subCount).map((r, idx) =>
        idx === subCount - 1 ? { ...r, end: scene.durationSec } : r
      );
    }
  }

  // Fallback proportional ranges by word timing density if clause splitting didn't align
  if (ranges.length !== subCount) {
    const slot = scene.durationSec / subCount;
    ranges = Array.from({ length: subCount }, (_, i) => ({
      start: i * slot,
      end: (i + 1) * slot,
      text: clauses[i] || scene.voiceoverText,
    }));
  }

  let activeClauseIdx = ranges.findIndex((r) => localT >= r.start && localT < r.end);
  if (activeClauseIdx === -1) activeClauseIdx = ranges.length - 1;

  const activeRange = ranges[activeClauseIdx];
  const subLocalT = Math.max(0, localT - activeRange.start);
  const subSlotDur = Math.max(0.35, activeRange.end - activeRange.start);

  // Match spoken sentence words against sceneImages[k].keywords so the image showing matches the exact spoken topic
  const spokenWords = activeRange.text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);

  let matchedIdx = activeClauseIdx;
  if (scene.sceneImages && scene.sceneImages.length === subCount && spokenWords.length > 0) {
    let bestScore = 0;
    let bestIdx = activeClauseIdx;
    scene.sceneImages.forEach((im, k) => {
      const kw = (im.keywords || "").toLowerCase();
      let score = 0;
      for (const w of spokenWords) {
        if (kw.includes(w) || (w.length >= 4 && kw.includes(w.slice(0, 4)))) {
          score += 2;
        }
      }
      // Slight tie-breaker toward positional alignment
      if (k === activeClauseIdx && score > 0) score += 0.5;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = k;
      }
    });
    if (bestScore >= 2) {
      matchedIdx = bestIdx;
    }
  }

  return {
    subIdx: Math.min(subCount - 1, Math.max(0, matchedIdx)),
    subLocalT,
    subSlotDur,
  };
}

function drawContainImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number
) {
  const imgRatio = img.width / Math.max(1, img.height);
  const boxRatio = dw / Math.max(1, dh);
  let drawW = dw;
  let drawH = dh;
  let drawX = dx;
  let drawY = dy;

  if (imgRatio > boxRatio) {
    drawW = dw;
    drawH = dw / imgRatio;
    drawY = dy + (dh - drawH) / 2;
  } else {
    drawH = dh;
    drawW = dh * imgRatio;
    drawX = dx + (dw - drawW) / 2;
  }
  ctx.drawImage(img, drawX, drawY, drawW, drawH);
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function renderParticles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  timeSec: number,
  scene: VideoScene
) {
  const mode = scene.particleOverlay;
  if (mode === "none" || scene.hideOverlays) return;

  if (mode === "grid_pulse") {
    ctx.save();
    ctx.strokeStyle = `${scene.palette[2]}22`;
    ctx.lineWidth = 1.2;
    const step = 80;
    const shift = (timeSec * 24) % step;
    for (let x = 0; x < w; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = shift; y < h; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  if (mode === "light_leak") {
    ctx.save();
    const gx = w * (0.25 + 0.5 * Math.sin(timeSec * 0.5));
    const gy = h * (0.25 + 0.12 * Math.cos(timeSec * 0.4));
    const rad = ctx.createRadialGradient(gx, gy, 10, gx, gy, w * 0.72);
    rad.addColorStop(0, `${scene.palette[1]}38`);
    rad.addColorStop(0.5, `${scene.palette[2]}18`);
    rad.addColorStop(1, "transparent");
    ctx.globalCompositeOperation = "screen";
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
    return;
  }

  if (mode === "sparks" || mode === "film_grain") {
    ctx.save();
    const count = mode === "sparks" ? 18 : 30;
    for (let i = 0; i < count; i++) {
      const seed = (i + 1) * 137.5 + scene.index * 19;
      const px = ((Math.sin(seed + timeSec * (mode === "sparks" ? 0.35 : 0.9)) + 1) * 0.5) * w;
      const py =
        ((h - ((timeSec * (mode === "sparks" ? 90 : 25) + seed * 11) % (h + 80))) + h + 80) %
        (h + 80);
      const radius = mode === "sparks" ? 2.2 + (i % 3) : 1.1;
      ctx.fillStyle = mode === "sparks" ? `${scene.palette[2]}99` : "rgba(255,255,255,0.1)";
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

/**
 * Multi-line auto-wrapping captions so long words or phrases NEVER get stripped or clipped.
 */
function renderCaptions(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  timeSec: number,
  scene: VideoScene,
  captionStyle: CaptionStyle,
  captionPosition: "lower_safe" | "center_punch" = "lower_safe",
  captionSize: "medium" | "large" = "large"
) {
  const timings = scene.wordTimings;
  if (!timings || timings.length === 0) return;

  let activeIdx = timings.findIndex((wt) => timeSec >= wt.startSec && timeSec <= wt.endSec);
  if (activeIdx === -1) {
    activeIdx = timeSec >= scene.endSec ? timings.length - 1 : 0;
  }

  // Group into 4-word chunks and wrap cleanly across 1 or 2 lines inside safe width
  const chunkSize = 4;
  const chunkIndex = Math.floor(activeIdx / chunkSize);
  const chunk = timings.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize);
  if (chunk.length === 0) return;

  const baseCenterY = captionPosition === "center_punch" ? h * 0.56 : h * 0.72;
  const maxBoxW = w * 0.86;
  let fontSize = captionSize === "large" ? 44 : 36;
  const spaceW = 14;

  type WordToken = {
    text: string;
    width: number;
    isActive: boolean;
    isEmphasis: boolean;
  };

  let lines: WordToken[][] = [];

  // Fit chunk onto max 2 lines without clipping or truncating any word
  for (let attempt = 0; attempt < 6; attempt++) {
    ctx.font = `900 ${fontSize}px Inter, system-ui, sans-serif`;
    const tokens: WordToken[] = chunk.map((wt, idx) => {
      const text = wt.word.toUpperCase();
      return {
        text,
        width: ctx.measureText(text).width,
        isActive: chunkIndex * chunkSize + idx === activeIdx,
        isEmphasis: Boolean(wt.isEmphasis),
      };
    });

    lines = [];
    let currentLine: WordToken[] = [];
    let currentW = 0;

    for (const tok of tokens) {
      const nextW = currentLine.length === 0 ? tok.width : currentW + spaceW + tok.width;
      if (nextW > maxBoxW && currentLine.length > 0) {
        lines.push(currentLine);
        currentLine = [tok];
        currentW = tok.width;
      } else {
        currentLine.push(tok);
        currentW = nextW;
      }
    }
    if (currentLine.length > 0) lines.push(currentLine);

    const widestLine = Math.max(
      ...lines.map((ln) => ln.reduce((a, b) => a + b.width, 0) + spaceW * Math.max(0, ln.length - 1))
    );
    if (lines.length <= 2 && widestLine <= maxBoxW) {
      break;
    }
    fontSize = Math.max(26, fontSize - 4);
  }

  const lineHeight = fontSize * 1.32;
  const boxW =
    Math.max(
      ...lines.map((ln) => ln.reduce((a, b) => a + b.width, 0) + spaceW * Math.max(0, ln.length - 1))
    ) + 52;
  const boxH = lines.length * lineHeight + 28;
  const topY = baseCenterY - boxH / 2;

  ctx.save();
  ctx.font = `900 ${fontSize}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";

  // High-contrast readable dark pill backdrop
  ctx.fillStyle =
    captionStyle === "minimal_editorial" ? "rgba(9, 10, 15, 0.86)" : "rgba(7, 8, 14, 0.72)";
  drawRoundedRect(ctx, (w - boxW) / 2, topY, boxW, boxH, 22);
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 2;
  ctx.stroke();

  lines.forEach((lineTokens, lineIdx) => {
    const lineW =
      lineTokens.reduce((a, b) => a + b.width, 0) + spaceW * Math.max(0, lineTokens.length - 1);
    let cursorX = (w - lineW) / 2;
    const lineY = topY + 14 + lineHeight * (lineIdx + 0.5);

    lineTokens.forEach((tok) => {
      ctx.save();
      const cx = cursorX + tok.width / 2;
      const popScale = tok.isActive ? 1.09 : 1.0;
      ctx.translate(cx, lineY);
      ctx.scale(popScale, popScale);

      if (captionStyle === "bold_highlighter" && tok.isActive) {
        // High-contrast electric violet pill with bright white text (never dark-on-dark)
        ctx.fillStyle = "#7c3aed";
        drawRoundedRect(ctx, -tok.width / 2 - 10, -fontSize * 0.54, tok.width + 20, fontSize * 1.08, 12);
        ctx.fill();
      } else if (captionStyle === "hormozi_pop" && tok.isActive) {
        ctx.fillStyle = "#0284c7";
        drawRoundedRect(ctx, -tok.width / 2 - 10, -fontSize * 0.54, tok.width + 20, fontSize * 1.08, 12);
        ctx.fill();
      }

      ctx.lineWidth = 7;
      ctx.strokeStyle = "rgba(0,0,0,0.92)";
      ctx.lineJoin = "round";
      ctx.strokeText(tok.text, -tok.width / 2, 0);

      if (captionStyle === "neon_cyber") {
        ctx.shadowColor = tok.isActive ? "#22d3ee" : "transparent";
        ctx.shadowBlur = tok.isActive ? 18 : 0;
        ctx.fillStyle = tok.isActive ? "#22d3ee" : tok.isEmphasis ? "#fde047" : "#ffffff";
      } else if (captionStyle === "bold_highlighter") {
        ctx.fillStyle = tok.isActive ? "#ffffff" : tok.isEmphasis ? "#fde047" : "#f8fafc";
      } else if (captionStyle === "hormozi_pop") {
        ctx.fillStyle = tok.isActive ? "#ffffff" : tok.isEmphasis ? "#fde047" : "#f8fafc";
      } else {
        ctx.fillStyle = tok.isActive ? "#38bdf8" : "#ffffff";
      }

      ctx.fillText(tok.text, -tok.width / 2, 0);
      ctx.restore();

      cursorX += tok.width + spaceW;
    });
  });

  ctx.restore();
}

function renderCopyrightWatermark(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  copyrightText: string
) {
  if (!copyrightText) return;
  ctx.save();
  ctx.globalAlpha = 0.44;
  ctx.font = "600 16px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const label = copyrightText.startsWith("©") ? copyrightText : `© ${copyrightText}`;
  const x = w - 24;
  const y = h * 0.075;
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.75)";
  ctx.strokeText(label, x, y);
  ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
  ctx.fillText(label, x, y);
  ctx.restore();
}

function drawInstagramLogo(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number) {
  const half = size / 2;
  const r = size * 0.26;
  ctx.save();
  const igGrad = ctx.createLinearGradient(cx - half, cy + half, cx + half, cy - half);
  igGrad.addColorStop(0, "#f58529");
  igGrad.addColorStop(0.35, "#dd2a7b");
  igGrad.addColorStop(0.7, "#8134af");
  igGrad.addColorStop(1, "#515bd4");
  ctx.fillStyle = igGrad;
  drawRoundedRect(ctx, cx - half, cy - half, size, size, r);
  ctx.fill();

  // Inner white rounded frame
  const pad = size * 0.17;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = Math.max(2.5, size * 0.085);
  drawRoundedRect(ctx, cx - half + pad, cy - half + pad, size - pad * 2, size - pad * 2, r * 0.68);
  ctx.stroke();

  // Center lens circle
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.17, 0, Math.PI * 2);
  ctx.stroke();

  // Top-right flash dot
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(cx + size * 0.19, cy - size * 0.19, Math.max(2, size * 0.045), 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function renderForcedOutroScreen(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  outroLocalT: number,
  outroDur: number,
  branding: EnvBrandingConfig,
  totalScenes: number
) {
  const prog = Math.max(0, Math.min(1, outroLocalT / Math.max(0.4, outroDur)));
  const enter = easeOutBack(Math.min(1, outroLocalT / 0.35));

  // Studio dark indigo backdrop with soft spotlight glow
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, "#0b1124");
  bg.addColorStop(0.5, "#17183c");
  bg.addColorStop(1, "#090a16");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const glow = ctx.createRadialGradient(w * 0.5, h * 0.46, 20, w * 0.5, h * 0.46, w * 0.85);
  glow.addColorStop(0, "rgba(221, 42, 123, 0.28)");
  glow.addColorStop(0.55, "rgba(56, 189, 248, 0.15)");
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // Top completed progress bars
  ctx.save();
  const barY = 24;
  const barGap = 8;
  const totalBarW = w - 64;
  const segW = (totalBarW - barGap * Math.max(0, totalScenes - 1)) / Math.max(1, totalScenes);
  for (let i = 0; i < totalScenes; i++) {
    ctx.fillStyle = "#ffffff";
    drawRoundedRect(ctx, 32 + i * (segW + barGap), barY, segW, 6, 3);
    ctx.fill();
  }
  ctx.restore();

  ctx.save();
  ctx.translate(w / 2, h * 0.46);
  ctx.scale(0.9 + 0.1 * enter, 0.9 + 0.1 * enter);

  // Headline: THANK YOU FOR WATCHING
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "900 40px Inter, system-ui, sans-serif";
  ctx.fillStyle = "#ffffff";
  ctx.fillText("THANK YOU", 0, -138);
  ctx.fillStyle = "#38bdf8";
  ctx.fillText("FOR WATCHING", 0, -90);

  // Like & Follow pill badge
  ctx.fillStyle = "#facc15";
  drawRoundedRect(ctx, -148, -44, 296, 50, 25);
  ctx.fill();
  ctx.fillStyle = "#090a0f";
  ctx.font = "900 22px Inter, system-ui, sans-serif";
  ctx.fillText("LIKE & FOLLOW", 0, -18);

  // Brand Instagram card with vector Instagram icon + dynamic handle from env
  const handle = branding.instagramHandle || "@reelforge.ai";
  ctx.font = "800 28px Inter, system-ui, sans-serif";
  const textW = Math.min(w * 0.65, ctx.measureText(handle).width);
  const cardW = Math.max(290, textW + 116);
  ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
  ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
  ctx.lineWidth = 2;
  drawRoundedRect(ctx, -cardW / 2, 34, cardW, 86, 22);
  ctx.fill();
  ctx.stroke();

  const iconSize = 48;
  const iconCx = -cardW / 2 + 46;
  drawInstagramLogo(ctx, iconCx, 77, iconSize);

  ctx.textAlign = "left";
  ctx.fillStyle = "#ffffff";
  ctx.fillText(handle, iconCx + 38, 79, cardW - 102);

  // Subtle fade-in footer prompt
  ctx.globalAlpha = 0.55 + 0.35 * prog;
  ctx.textAlign = "center";
  ctx.font = "600 15px Inter, system-ui, sans-serif";
  ctx.fillStyle = "#cbd5e1";
  ctx.fillText(branding.copyrightName, 0, h * 0.36);

  ctx.restore();
  renderCopyrightWatermark(ctx, w, h, branding.copyrightName);
}

export function renderFrameAtTime(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  project: VideoProject,
  timeSec: number,
  images: LoadedImageMap,
  envBrandingOverride?: EnvBrandingConfig
): VideoScene {
  const branding: EnvBrandingConfig = envBrandingOverride ||
    project.envBranding || {
      copyrightName: "© ReelForge Studio",
      instagramHandle: "@reelforge.ai",
      forcedOutroEnabled: true,
      outroDurationSec: 2.4,
    };

  if (branding.forcedOutroEnabled && timeSec >= project.totalDurationSec) {
    renderForcedOutroScreen(
      ctx,
      w,
      h,
      timeSec - project.totalDurationSec,
      branding.outroDurationSec || 2.4,
      branding,
      project.scenes.length
    );
    return project.scenes[project.scenes.length - 1];
  }

  const clampedTime = Math.max(0, Math.min(project.totalDurationSec - 0.01, timeSec));
  const scene =
    project.scenes.find((s) => clampedTime >= s.startSec && clampedTime < s.endSec) ||
    project.scenes[project.scenes.length - 1];

  const localT = Math.max(0, clampedTime - scene.startSec);
  const progress = Math.min(1, localT / Math.max(0.1, scene.durationSec));
  const intensity = Math.min(1.4, scene.motionIntensity || 1.1);

  // 1. Bright Luminous & Topic-Matched Gradient Backdrop (driven by scene.palette, never locked to pitch black)
  const [c1, c2, c3] = scene.palette;
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, c1 || "#e0f2fe");
  grad.addColorStop(0.55, c2 || "#38bdf8");
  grad.addColorStop(1, c1 || "#bae6fd");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Luminous atmospheric studio glow for crisp depth
  const amb = ctx.createRadialGradient(w * 0.5, h * 0.42, 40, w * 0.5, h * 0.45, w * 0.85);
  amb.addColorStop(0, `${c3 || "#fbbf24"}55`);
  amb.addColorStop(0.55, `${c2 || "#38bdf8"}28`);
  amb.addColorStop(1, "transparent");
  ctx.fillStyle = amb;
  ctx.fillRect(0, 0, w, h);

  // 2. Smooth, non-bouncing cinematic camera motion
  ctx.save();
  let scale = 1.0;
  let tx = 0;
  let ty = 0;
  let rot = 0;

  switch (scene.animation) {
    case "whip_zoom_punch": {
      // Smooth ease-out entry zoom with zero jitter/bounce
      const enter = easeOutCubic(Math.min(1, localT / 0.45));
      scale = 1.12 - enter * 0.07 + progress * 0.05;
      break;
    }
    case "ken_burns_zoom":
      scale = 1.0 + progress * 0.11 * intensity;
      ty = -progress * 14 * intensity;
      break;
    case "parallax_pan_left":
      scale = 1.08;
      tx = (0.5 - progress) * 42 * intensity;
      break;
    case "parallax_pan_right":
      scale = 1.08;
      tx = (progress - 0.5) * 42 * intensity;
      break;
    case "floating_3d_tilt":
      scale = 1.04 + progress * 0.06;
      rot = Math.sin(progress * Math.PI) * 0.009;
      break;
    case "glitch_pulse": {
      // Smooth slow pulse without screen bouncing
      scale = 1.02 + progress * 0.08;
      break;
    }
    case "cinematic_push":
    default:
      scale = 1.01 + easeOutCubic(progress) * 0.09 * intensity;
      break;
  }

  // Smooth transition-in during first 0.25s
  if (localT < 0.25 && scene.index > 0) {
    const tr = easeOutCubic(localT / 0.25);
    if (scene.transitionIn === "slide_up") {
      ty += (1 - tr) * 50;
    } else if (scene.transitionIn === "whip_cut") {
      tx += (1 - tr) * 55;
    } else if (scene.transitionIn === "zoom_through") {
      scale *= 1.14 - tr * 0.14;
    }
  }

  // Guarantee scale covers any (tx, ty) pan/transition offset so background edges NEVER show
  const minScaleX = 1 + (2 * Math.abs(tx)) / w + 0.03;
  const minScaleY = 1 + (2 * Math.abs(ty)) / h + 0.03;
  scale = Math.max(scale, minScaleX, minScaleY);

  ctx.translate(w / 2 + tx, h / 2 + ty);
  ctx.rotate(rot);
  ctx.scale(scale, scale);
  ctx.translate(-w / 2, -h / 2);

  // 3. Visual Subject: Local Reference Image OR Spoken-Word-Synced Multi-Image Cycling
  const refImg = scene.referenceImageId ? images[scene.referenceImageId] : undefined;
  const subCount = scene.sceneImages && scene.sceneImages.length > 1 ? scene.sceneImages.length : 1;
  const { subIdx, subLocalT, subSlotDur } = resolveSyncedSubBeat(scene, localT, subCount);
  const subProgress = Math.min(1, subLocalT / Math.max(0.2, subSlotDur));

  const hasExplicitSubBeats = Boolean(scene.sceneImages && scene.sceneImages.length > 0);
  const subEntry = hasExplicitSubBeats ? scene.sceneImages![subIdx] : undefined;
  const indexedWebImg = hasExplicitSubBeats
    ? subEntry?.url
      ? images[`${scene.id}::${subIdx}`]
      : undefined
    : images[`${scene.id}::${subIdx}`] || images[scene.id];
  const prevSubImg =
    subIdx > 0 && scene.sceneImages?.[subIdx - 1]?.url
      ? images[`${scene.id}::${subIdx - 1}`]
      : undefined;

  const subjectImg =
    subCount > 1 && indexedWebImg && indexedWebImg.complete && indexedWebImg.naturalWidth > 0
      ? indexedWebImg
      : refImg && refImg.complete && refImg.naturalWidth > 0
        ? refImg
        : indexedWebImg && indexedWebImg.complete && indexedWebImg.naturalWidth > 0
          ? indexedWebImg
          : undefined;

  if (subjectImg) {
    const subjRatio = subjectImg.width / Math.max(1, subjectImg.height);
    const isUnsupportedWideRatio = subjRatio > 1.08;

    if (scene.imageFitMode === "contain_ambient" && subjRatio > 0.72) {
      // Bright frosted ambient mirror backdrop (vibrant soft reflection of the image itself)
      ctx.save();
      ctx.filter = "blur(36px) brightness(0.92) saturate(1.12)";
      drawCoverImage(ctx, subjectImg, -40, -40, w + 80, h + 80);
      ctx.restore();

      ctx.save();
      drawContainImage(ctx, subjectImg, 0, h * 0.16, w, h * 0.66);
      ctx.restore();

      const mask = ctx.createLinearGradient(0, 0, 0, h);
      mask.addColorStop(0, "rgba(15,23,42,0.36)");
      mask.addColorStop(0.2, "rgba(15,23,42,0)");
      mask.addColorStop(0.74, "rgba(15,23,42,0)");
      mask.addColorStop(1, "rgba(15,23,42,0.48)");
      ctx.fillStyle = mask;
      ctx.fillRect(0, 0, w, h);
    } else {
      // Full-Bleed 9:16 Edge-to-Edge Visual kept bright and vivid
      const panX = isUnsupportedWideRatio ? 0.2 + subProgress * 0.6 : subjRatio > 0.82 ? 0.38 + subProgress * 0.24 : 0.5;
      ctx.save();
      if (subIdx > 0 && prevSubImg && prevSubImg.complete && prevSubImg.naturalWidth > 0 && subLocalT < 0.32) {
        const fade = easeOutCubic(subLocalT / 0.32);
        drawCoverImage(ctx, prevSubImg, 0, 0, w, h, 0.5);
        ctx.globalAlpha = fade;
        drawCoverImage(ctx, subjectImg, 0, 0, w, h, panX);
      } else {
        drawCoverImage(ctx, subjectImg, 0, 0, w, h, panX);
      }
      ctx.globalAlpha = 1;
      const mask = ctx.createLinearGradient(0, 0, 0, h);
      mask.addColorStop(0, "rgba(15,23,42,0.32)");
      mask.addColorStop(0.2, "rgba(15,23,42,0)");
      mask.addColorStop(0.74, "rgba(15,23,42,0)");
      mask.addColorStop(1, "rgba(15,23,42,0.46)");
      ctx.fillStyle = mask;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
  } else {
    // Context-Matched Animated Explainer Scene (dark stage, synced directly to spoken word timings)
    renderContextAnimatedScene(ctx, w, h, scene, subIdx, localT, subLocalT);
  }

  ctx.restore();

  // 4. Subtle Particle & Light Effects
  renderParticles(ctx, w, h, clampedTime, scene);

  // 5. Flash transition overlay
  if (localT < 0.14 && scene.transitionIn === "flash_fade" && scene.index > 0) {
    ctx.fillStyle = `rgba(255, 255, 255, ${(1 - localT / 0.14) * 0.45})`;
    ctx.fillRect(0, 0, w, h);
  }

  // 6. Top Safe-Zone Headline (Clean viewer-facing title; internal subLabels omitted from rendered frames)
  const enterT = easeOutBack(Math.min(1, localT / 0.28));
  ctx.save();
  ctx.translate(w / 2, h * 0.13);
  ctx.scale(0.94 + 0.06 * enterT, 0.94 + 0.06 * enterT);
  ctx.globalAlpha = 0.78 + 0.22 * Math.min(1, localT / 0.16);

  let headFont = 46;
  ctx.font = `900 ${headFont}px Inter, system-ui, sans-serif`;
  let headLines = wrapTextLines(ctx, scene.headlineText, w * 0.84);
  while (headLines.length > 3 && headFont > 28) {
    headFont -= 4;
    ctx.font = `900 ${headFont}px Inter, system-ui, sans-serif`;
    headLines = wrapTextLines(ctx, scene.headlineText, w * 0.84);
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  headLines.forEach((line, idx) => {
    const yOff = idx * (headFont * 1.18);
    ctx.lineWidth = 9;
    ctx.strokeStyle = "rgba(0,0,0,0.88)";
    ctx.lineJoin = "round";
    ctx.strokeText(line, 0, yOff);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(line, 0, yOff);
  });
  ctx.restore();

  // 7. Word-by-Word Auto-Wrapped Captions (Never stripped or clipped)
  renderCaptions(
    ctx,
    w,
    h,
    clampedTime,
    scene,
    project.captionStyle,
    project.captionPosition || "lower_safe",
    project.captionSize || "large"
  );

  // 8. End-screen CTA pill when scene has endScreenText
  if (scene.endScreenText && progress > 0.5) {
    ctx.save();
    ctx.font = "900 26px Inter, system-ui, sans-serif";
    const ctaW = Math.min(w * 0.88, ctx.measureText(scene.endScreenText).width + 52);
    const ctaX = (w - ctaW) / 2;
    const ctaY = h * 0.86;
    ctx.fillStyle = "#facc15";
    drawRoundedRect(ctx, ctaX, ctaY - 26, ctaW, 52, 26);
    ctx.fill();
    ctx.fillStyle = "#090a0f";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(scene.endScreenText, w / 2, ctaY, ctaW - 32);
    ctx.restore();
  }

  // 9. Top Progress Bar (Stories/Shorts aesthetic)
  ctx.save();
  const barY = 24;
  const barGap = 8;
  const totalBarW = w - 64;
  const segW = (totalBarW - barGap * (project.scenes.length - 1)) / project.scenes.length;
  project.scenes.forEach((s, idx) => {
    const sx = 32 + idx * (segW + barGap);
    ctx.fillStyle = "rgba(255,255,255,0.22)";
    drawRoundedRect(ctx, sx, barY, segW, 6, 3);
    ctx.fill();

    let fillRatio = 0;
    if (clampedTime >= s.endSec) fillRatio = 1;
    else if (clampedTime > s.startSec) fillRatio = (clampedTime - s.startSec) / s.durationSec;

    if (fillRatio > 0) {
      ctx.fillStyle = "#ffffff";
      drawRoundedRect(ctx, sx, barY, segW * fillRatio, 6, 3);
      ctx.fill();
    }
  });
  ctx.restore();

  // 10. Continuous subtle copyright watermark throughout the entire video
  renderCopyrightWatermark(ctx, w, h, branding.copyrightName);

  return scene;
}
