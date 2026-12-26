import { EXPLAINER_MOTIFS, type ExplainerMotif, type VideoScene } from "@/types/studio";

export type { ExplainerMotif };

const VALID_MOTIF_SET = new Set<string>(EXPLAINER_MOTIFS);

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/**
 * Resolves the explainer motif strictly from Gemini/cache-assigned scene metadata
 * (zero hardcoded keyword regex matching). Falls back safely to neutral kinetic stage.
 */
export function detectExplainerMotif(scene: VideoScene, subIdx: number): ExplainerMotif {
  const subMotif = scene.sceneImages?.[subIdx]?.motif;
  if (subMotif && VALID_MOTIF_SET.has(subMotif)) {
    return subMotif;
  }
  if (scene.motif && VALID_MOTIF_SET.has(scene.motif)) {
    return scene.motif;
  }
  return "kinetic_explainer_stage";
}

function drawWifiOffIcon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  slashColor: string
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(3, size * 0.11);
  ctx.lineCap = "round";

  for (let i = 1; i <= 3; i++) {
    const r = size * (0.28 * i);
    ctx.globalAlpha = i === 3 ? 0.45 : 0.85;
    ctx.beginPath();
    ctx.arc(cx, cy + size * 0.18, r, -Math.PI * 0.78, -Math.PI * 0.22);
    ctx.stroke();
  }

  ctx.globalAlpha = 1;
  ctx.fillStyle = slashColor;
  ctx.beginPath();
  ctx.arc(cx, cy + size * 0.24, size * 0.08, 0, Math.PI * 2);
  ctx.fill();

  // Diagonal red slash
  ctx.strokeStyle = slashColor;
  ctx.lineWidth = Math.max(4, size * 0.12);
  ctx.beginPath();
  ctx.moveTo(cx - size * 0.48, cy - size * 0.36);
  ctx.lineTo(cx + size * 0.48, cy + size * 0.38);
  ctx.stroke();
  ctx.restore();
}

function drawPhoneShell(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  pw: number,
  ph: number,
  accent: string,
  tilt = 0
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);

  // Soft outer glow
  ctx.shadowColor = `${accent}66`;
  ctx.shadowBlur = pw * 0.22;

  // Outer bezel
  const x = -pw / 2;
  const y = -ph / 2;
  const bodyGrad = ctx.createLinearGradient(x, y, x + pw, y + ph);
  bodyGrad.addColorStop(0, "#1e2433");
  bodyGrad.addColorStop(1, "#0b0e17");
  ctx.fillStyle = bodyGrad;
  roundedRect(ctx, x, y, pw, ph, pw * 0.12);
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.strokeStyle = "rgba(255,255,255,0.22)";
  ctx.lineWidth = Math.max(2, pw * 0.012);
  ctx.stroke();

  // Inner screen
  const pad = pw * 0.045;
  const sx = x + pad;
  const sy = y + pad;
  const sw = pw - pad * 2;
  const sh = ph - pad * 2;

  ctx.fillStyle = "#090c14";
  roundedRect(ctx, sx, sy, sw, sh, pw * 0.085);
  ctx.fill();

  // Dynamic Island notch
  ctx.fillStyle = "#030408";
  roundedRect(ctx, -pw * 0.16, sy + sh * 0.025, pw * 0.32, sh * 0.036, sh * 0.018);
  ctx.fill();

  ctx.restore();
}

function renderWhatsappStuck(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: [string, string, string]
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const pw = w * 0.52;
  const ph = pw * 1.62;
  const tilt = Math.sin(t * 1.4) * 0.022;

  drawPhoneShell(ctx, cx, cy, pw, ph, "#ef4444", tilt);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);

  const sw = pw * 0.91;
  const sh = ph * 0.94;
  const left = -sw / 2;
  const top = -sh / 2;

  // Chat header bar
  ctx.fillStyle = "#111b21";
  roundedRect(ctx, left + 8, top + sh * 0.075, sw - 16, sh * 0.1, 14);
  ctx.fill();

  ctx.fillStyle = "#22c55e";
  ctx.beginPath();
  ctx.arc(left + sw * 0.16, top + sh * 0.125, sw * 0.055, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#f8fafc";
  ctx.font = `700 ${Math.round(sw * 0.062)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Messages", left + sw * 0.25, top + sh * 0.114);

  ctx.fillStyle = "#ef4444";
  ctx.font = `600 ${Math.round(sw * 0.044)}px Inter, system-ui, sans-serif`;
  ctx.fillText("Waiting for network...", left + sw * 0.25, top + sh * 0.145);

  // Incoming bubble
  ctx.fillStyle = "#1f2c34";
  roundedRect(ctx, left + sw * 0.07, top + sh * 0.22, sw * 0.64, sh * 0.12, 16);
  ctx.fill();
  ctx.fillStyle = "#cbd5e1";
  ctx.font = `600 ${Math.round(sw * 0.052)}px Inter, system-ui, sans-serif`;
  ctx.fillText("Are you there?", left + sw * 0.12, top + sh * 0.28);

  // Outgoing stuck bubbles with SINGLE GREY TICK (never blue)
  const bubbles = [
    { y: 0.39, text: "Sending urgent update...", delay: 0 },
    { y: 0.55, text: "Hello?! Why won't it send?", delay: 0.4 },
  ];

  bubbles.forEach((b) => {
    const enter = Math.min(1, Math.max(0, (t - b.delay) * 2.2));
    ctx.save();
    ctx.globalAlpha = 0.35 + 0.65 * enter;
    const bw = sw * 0.74;
    const bh = sh * 0.125;
    const bx = left + sw * 0.19;
    const by = top + sh * b.y;
    ctx.fillStyle = "#064e3b";
    roundedRect(ctx, bx, by, bw, bh, 16);
    ctx.fill();

    ctx.fillStyle = "#ecfdf5";
    ctx.font = `600 ${Math.round(sw * 0.048)}px Inter, system-ui, sans-serif`;
    ctx.fillText(b.text, bx + sw * 0.05, by + bh * 0.42);

    // Single grey check + pulsing clock dot
    ctx.fillStyle = "#94a3b8";
    ctx.font = `700 ${Math.round(sw * 0.052)}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "right";
    ctx.fillText("✓", bx + bw - sw * 0.05, by + bh * 0.74);
    ctx.restore();
  });

  // Prominent pulsing OFFLINE / STUCK pill
  const pulse = 0.8 + 0.2 * Math.sin(t * 7);
  ctx.fillStyle = `rgba(239, 68, 68, ${0.9 * pulse})`;
  roundedRect(ctx, -sw * 0.42, top + sh * 0.75, sw * 0.84, sh * 0.12, 16);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(sw * 0.056)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText("OFFLINE • 1 TICK STUCK", 0, top + sh * 0.81);

  ctx.restore();

  // Floating WiFi Off badge
  drawWifiOffIcon(ctx, cx + pw * 0.42, cy - ph * 0.34, w * 0.11, palette[2], "#ef4444");
}

function renderUpiQrFail(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const cardW = w * 0.58;
  const cardH = cardW * 1.24;
  const x = cx - cardW / 2;
  const y = cy - cardH / 2;

  ctx.save();
  ctx.shadowColor = "rgba(239, 68, 68, 0.35)";
  ctx.shadowBlur = 40;
  ctx.fillStyle = "#0f172a";
  roundedRect(ctx, x, y, cardW, cardH, 28);
  ctx.fill();
  ctx.shadowBlur = 0;

  ctx.strokeStyle = "rgba(239, 68, 68, 0.65)";
  ctx.lineWidth = 4;
  ctx.stroke();

  // Top UPI / Scan badge
  ctx.fillStyle = "#1e293b";
  roundedRect(ctx, x + cardW * 0.14, y + cardH * 0.07, cardW * 0.72, cardH * 0.11, 14);
  ctx.fill();
  ctx.fillStyle = "#e2e8f0";
  ctx.font = `800 ${Math.round(cardW * 0.068)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("SCAN & PAY • UPI", cx, y + cardH * 0.125);

  // White QR container
  const qrSize = cardW * 0.52;
  const qx = cx - qrSize / 2;
  const qy = y + cardH * 0.24;
  ctx.fillStyle = "#f8fafc";
  roundedRect(ctx, qx - 14, qy - 14, qrSize + 28, qrSize + 28, 18);
  ctx.fill();

  // Crisp deterministic QR pattern
  const cells = 9;
  const cell = qrSize / cells;
  ctx.fillStyle = "#090d16";
  for (let r = 0; r < cells; r++) {
    for (let c = 0; c < cells; c++) {
      const isCorner =
        (r < 3 && c < 3) ||
        (r < 3 && c >= cells - 3) ||
        (r >= cells - 3 && c < 3);
      const pseudo = ((r * 7 + c * 13) % 5) < 3;
      if (isCorner || pseudo) {
        ctx.fillRect(qx + c * cell + 1.5, qy + r * cell + 1.5, cell - 3, cell - 3);
      }
    }
  }

  // Animated laser line sweeping vertically
  const scanY = qy + ((Math.sin(t * 3.5) + 1) / 2) * qrSize;
  ctx.strokeStyle = "#22d3ee";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(qx - 10, scanY);
  ctx.lineTo(qx + qrSize + 10, scanY);
  ctx.stroke();

  // Pulsing RED X Error Overlay
  const errPulse = 0.92 + 0.08 * Math.sin(t * 7);
  ctx.save();
  ctx.translate(cx, qy + qrSize * 0.5);
  ctx.scale(errPulse, errPulse);
  ctx.fillStyle = "rgba(220, 38, 38, 0.92)";
  ctx.beginPath();
  ctx.arc(0, 0, qrSize * 0.28, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = Math.max(5, qrSize * 0.055);
  ctx.lineCap = "round";
  const arm = qrSize * 0.12;
  ctx.beginPath();
  ctx.moveTo(-arm, -arm);
  ctx.lineTo(arm, arm);
  ctx.moveTo(arm, -arm);
  ctx.lineTo(-arm, arm);
  ctx.stroke();
  ctx.restore();

  // Bottom Status Banner
  ctx.fillStyle = "#ef4444";
  roundedRect(ctx, x + cardW * 0.1, y + cardH * 0.78, cardW * 0.8, cardH * 0.14, 16);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(cardW * 0.072)}px Inter, system-ui, sans-serif`;
  ctx.fillText("✕ PAYMENT FAILED", cx, y + cardH * 0.85);

  ctx.restore();
}

function renderFoodDeliveryOffline(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const cw = w * 0.66;
  const ch = cw * 1.12;
  const x = cx - cw / 2;
  const y = cy - ch / 2;

  ctx.save();
  ctx.fillStyle = "#111625";
  roundedRect(ctx, x, y, cw, ch, 28);
  ctx.fill();
  ctx.strokeStyle = "rgba(249, 115, 22, 0.55)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Header
  ctx.fillStyle = "#1e293b";
  roundedRect(ctx, x + 16, y + 16, cw - 32, ch * 0.14, 16);
  ctx.fill();
  ctx.fillStyle = "#fdba74";
  ctx.font = `800 ${Math.round(cw * 0.056)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("FOOD DELIVERY TRACKER", cx, y + 16 + ch * 0.07);

  // Delivery Bag / Package Icon in center fading/pulsing
  const fade = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(t * 4));
  ctx.save();
  ctx.globalAlpha = fade;
  const bw = cw * 0.36;
  const bh = cw * 0.34;
  ctx.fillStyle = "#f97316";
  roundedRect(ctx, cx - bw / 2, cy - bh * 0.52, bw, bh, 18);
  ctx.fill();
  // Bag handle
  ctx.strokeStyle = "#fed7aa";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(cx, cy - bh * 0.52, bw * 0.24, Math.PI, 0);
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(cw * 0.078)}px Inter, system-ui, sans-serif`;
  ctx.fillText("ORDER", cx, cy - bh * 0.02);
  ctx.restore();

  // Diagonal cancel / disappeared badge
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 7;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(cx, cy - ch * 0.04, cw * 0.24, 0, Math.PI * 2);
  ctx.moveTo(cx - cw * 0.16, cy - ch * 0.04 - cw * 0.16);
  ctx.lineTo(cx + cw * 0.16, cy - ch * 0.04 + cw * 0.16);
  ctx.stroke();

  // Status banner
  ctx.fillStyle = "rgba(220, 38, 38, 0.92)";
  roundedRect(ctx, x + cw * 0.1, y + ch * 0.77, cw * 0.8, ch * 0.15, 16);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(cw * 0.058)}px Inter, system-ui, sans-serif`;
  ctx.fillText("DELIVERY DISAPPEARED", cx, y + ch * 0.845);

  ctx.restore();
}

function renderMapsDeliveryOffline(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const mw = w * 0.68;
  const mh = mw * 1.05;
  const mx = cx - mw / 2;
  const my = cy - mh / 2;

  ctx.save();
  ctx.fillStyle = "#0b1322";
  roundedRect(ctx, mx, my, mw, mh, 28);
  ctx.fill();
  ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Clipped map street grid
  ctx.save();
  roundedRect(ctx, mx + 6, my + 6, mw - 12, mh - 12, 24);
  ctx.clip();

  ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
  ctx.lineWidth = 3;
  for (let i = 1; i <= 6; i++) {
    const gx = mx + (mw / 7) * i;
    const gy = my + (mh / 7) * i;
    ctx.beginPath();
    ctx.moveTo(gx, my);
    ctx.lineTo(gx, my + mh);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(mx, gy);
    ctx.lineTo(mx + mw, gy);
    ctx.stroke();
  }

  // Diagonal road
  ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(mx, my + mh * 0.72);
  ctx.lineTo(mx + mw, my + mh * 0.22);
  ctx.stroke();

  // Broken route path
  ctx.setLineDash([14, 12]);
  ctx.lineDashOffset = -t * 36;
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(mx + mw * 0.2, my + mh * 0.75);
  ctx.quadraticCurveTo(cx, my + mh * 0.55, cx + mw * 0.04, cy - mh * 0.04);
  ctx.stroke();
  ctx.setLineDash([]);

  // Pulsing GPS Lost Pin
  const ping = ((t * 1.4) % 1) * mw * 0.24;
  ctx.strokeStyle = "rgba(239, 68, 68, 0.55)";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx + mw * 0.04, cy - mh * 0.04, ping + 12, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = "#ef4444";
  ctx.beginPath();
  ctx.arc(cx + mw * 0.04, cy - mh * 0.04, mw * 0.065, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(mw * 0.065)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("?", cx + mw * 0.04, cy - mh * 0.04);

  // Offline banner
  ctx.fillStyle = "rgba(15, 23, 42, 0.94)";
  roundedRect(ctx, mx + mw * 0.08, my + mh * 0.77, mw * 0.84, mh * 0.16, 16);
  ctx.fill();
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "#f87171";
  ctx.font = `900 ${Math.round(mw * 0.064)}px Inter, system-ui, sans-serif`;
  ctx.fillText("GPS & MAPS OFFLINE", cx, my + mh * 0.835);
  ctx.fillStyle = "#cbd5e1";
  ctx.font = `600 ${Math.round(mw * 0.044)}px Inter, system-ui, sans-serif`;
  ctx.fillText("Deliveries & routes frozen", cx, my + mh * 0.888);

  ctx.restore();
  ctx.restore();
}

function renderPhoneNoInternet(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const pw = w * 0.5;
  const ph = pw * 1.62;
  const tilt = Math.sin(t * 1.2) * 0.025;

  drawPhoneShell(ctx, cx, cy, pw, ph, "#ef4444", tilt);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);

  const sw = pw * 0.91;
  const sh = ph * 0.94;

  // Pulsing Red Alert Glow inside phone
  const pulse = 0.78 + 0.22 * Math.sin(t * 6);
  drawWifiOffIcon(ctx, 0, -sh * 0.16, sw * 0.44, "#94a3b8", `rgba(239, 68, 68, ${pulse})`);

  // Time display above
  ctx.fillStyle = "#f8fafc";
  ctx.font = `900 ${Math.round(sw * 0.16)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("07:00", 0, -sh * 0.34);

  // Red Alert Box
  ctx.fillStyle = "rgba(220, 38, 38, 0.2)";
  roundedRect(ctx, -sw * 0.42, sh * 0.02, sw * 0.84, sh * 0.2, 16);
  ctx.fill();
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(sw * 0.072)}px Inter, system-ui, sans-serif`;
  ctx.fillText("NO INTERNET", 0, sh * 0.09);
  ctx.fillStyle = "#fca5a5";
  ctx.font = `700 ${Math.round(sw * 0.056)}px Inter, system-ui, sans-serif`;
  ctx.fillText("CONNECTION", 0, sh * 0.16);

  // Fading greyed-out app icons at bottom
  const iconColors = ["#22c55e", "#3b82f6", "#f59e0b", "#ec4899"];
  iconColors.forEach((col, i) => {
    const ix = -sw * 0.3 + i * (sw * 0.2);
    const iy = sh * 0.32;
    ctx.save();
    ctx.globalAlpha = Math.max(0.18, 0.85 - (t * 0.2 + i * 0.1));
    ctx.fillStyle = col;
    roundedRect(ctx, ix - sw * 0.07, iy, sw * 0.14, sw * 0.14, 12);
    ctx.fill();
    ctx.restore();
  });

  ctx.restore();
}

function renderStockBankFreeze(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const cw = w * 0.72;
  const ch = cw * 0.86;
  const x = cx - cw / 2;
  const y = cy - ch / 2;

  ctx.save();
  ctx.fillStyle = "#090f1e";
  roundedRect(ctx, x, y, cw, ch, 26);
  ctx.fill();
  ctx.strokeStyle = "rgba(244, 63, 94, 0.5)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Header
  ctx.fillStyle = "#11192e";
  roundedRect(ctx, x + 16, y + 16, cw - 32, ch * 0.16, 16);
  ctx.fill();
  ctx.fillStyle = "#f8fafc";
  ctx.font = `800 ${Math.round(cw * 0.05)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("BANKING & MARKETS", x + 34, y + 16 + ch * 0.08);

  ctx.fillStyle = "#ef4444";
  ctx.textAlign = "right";
  ctx.fillText("FROZEN", x + cw - 34, y + 16 + ch * 0.08);

  // Dropping line chart
  const pts = [0.68, 0.58, 0.62, 0.48, 0.52, 0.36, 0.39, 0.25];
  ctx.strokeStyle = "#f43f5e";
  ctx.lineWidth = 6;
  ctx.lineJoin = "round";
  ctx.beginPath();
  pts.forEach((p, idx) => {
    const px = x + cw * (0.1 + (idx / (pts.length - 1)) * 0.8);
    const py = y + ch * (0.86 - p * 0.48);
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();

  // Spinning loading circle in center
  ctx.save();
  ctx.translate(cx, cy + ch * 0.04);
  ctx.rotate(t * 4.5);
  ctx.strokeStyle = "#facc15";
  ctx.lineWidth = 6;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(0, 0, cw * 0.09, 0, Math.PI * 1.45);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = "#facc15";
  ctx.font = `800 ${Math.round(cw * 0.048)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText("CONNECTION TIMED OUT", cx, y + ch * 0.86);
  ctx.restore();
}

function renderSupplyChainShipping(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const mw = w * 0.72;
  const mh = mw * 0.82;
  const mx = cx - mw / 2;
  const my = cy - mh / 2;

  ctx.save();
  ctx.fillStyle = "#08121f";
  roundedRect(ctx, mx, my, mw, mh, 28);
  ctx.fill();
  ctx.strokeStyle = "rgba(56, 189, 248, 0.4)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Stylized continent blocks
  ctx.fillStyle = "rgba(30, 58, 95, 0.8)";
  roundedRect(ctx, mx + mw * 0.1, my + mh * 0.24, mw * 0.24, mh * 0.36, 18);
  ctx.fill();
  roundedRect(ctx, mx + mw * 0.42, my + mh * 0.18, mw * 0.26, mh * 0.32, 18);
  ctx.fill();
  roundedRect(ctx, mx + mw * 0.7, my + mh * 0.35, mw * 0.2, mh * 0.34, 18);
  ctx.fill();

  // Breaking shipping routes
  const nodes = [
    { x: mx + mw * 0.22, y: my + mh * 0.42, label: "FACTORY" },
    { x: mx + mw * 0.52, y: my + mh * 0.34, label: "PORT" },
    { x: mx + mw * 0.78, y: my + mh * 0.52, label: "STORE" },
  ];

  ctx.setLineDash([12, 10]);
  ctx.lineDashOffset = -t * 30;
  ctx.strokeStyle = "#f97316";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(nodes[0].x, nodes[0].y);
  ctx.quadraticCurveTo(cx - mw * 0.12, my + mh * 0.16, nodes[1].x, nodes[1].y);
  ctx.quadraticCurveTo(cx + mw * 0.16, my + mh * 0.2, nodes[2].x, nodes[2].y);
  ctx.stroke();
  ctx.setLineDash([]);

  nodes.forEach((n, i) => {
    const pulse = 1 + 0.14 * Math.sin(t * 4 + i);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.arc(n.x, n.y, mw * 0.042 * pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#f8fafc";
    ctx.font = `800 ${Math.round(mw * 0.038)}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.fillText(n.label, n.x, n.y + mw * 0.085);
  });

  ctx.fillStyle = "rgba(239, 68, 68, 0.92)";
  roundedRect(ctx, mx + mw * 0.12, my + mh * 0.78, mw * 0.76, mh * 0.14, 14);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(mw * 0.05)}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.fillText("SUPPLY CHAIN DISRUPTED", cx, my + mh * 0.85);
  ctx.restore();
}

function renderHospitalEcgRadio(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const cw = w * 0.72;
  const ch = cw * 0.82;
  const x = cx - cw / 2;
  const y = cy - ch / 2;

  ctx.save();
  ctx.fillStyle = "#061114";
  roundedRect(ctx, x, y, cw, ch, 26);
  ctx.fill();
  ctx.strokeStyle = "rgba(16, 185, 129, 0.55)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // ECG grid
  ctx.strokeStyle = "rgba(16, 185, 129, 0.12)";
  ctx.lineWidth = 1.5;
  for (let i = 1; i < 8; i++) {
    ctx.beginPath();
    ctx.moveTo(x + (cw / 8) * i, y);
    ctx.lineTo(x + (cw / 8) * i, y + ch);
    ctx.stroke();
  }

  // Animated sweeping heartbeat pulse line
  const baseY = cy;
  ctx.strokeStyle = "#34d399";
  ctx.lineWidth = 5;
  ctx.lineJoin = "round";
  ctx.beginPath();
  const sweep = (t * 0.65) % 1;
  const maxW = cw * 0.86;
  const startX = x + cw * 0.07;

  for (let i = 0; i <= 70; i++) {
    const ratio = i / 70;
    const px = startX + ratio * maxW;
    const phase = (ratio - sweep + 1) % 1;
    let py = baseY;
    if (phase < 0.06) py = baseY - Math.sin((phase / 0.06) * Math.PI) * ch * 0.28;
    else if (phase < 0.11) py = baseY + Math.sin(((phase - 0.06) / 0.05) * Math.PI) * ch * 0.14;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Emergency Cross + Radio badge
  ctx.fillStyle = "#ef4444";
  const crossSize = cw * 0.13;
  ctx.fillRect(x + cw * 0.12 - crossSize * 0.18, y + ch * 0.14, crossSize * 0.36, crossSize);
  ctx.fillRect(x + cw * 0.12 - crossSize * 0.5, y + ch * 0.14 + crossSize * 0.32, crossSize, crossSize * 0.36);

  ctx.fillStyle = "#f8fafc";
  ctx.font = `800 ${Math.round(cw * 0.052)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("EMERGENCY BACKUP MODE", x + cw * 0.24, y + ch * 0.22);

  ctx.fillStyle = "#fbbf24";
  ctx.font = `700 ${Math.round(cw * 0.044)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText("RADIO + PAPER RECORDS ACTIVE", cx, y + ch * 0.85);
  ctx.restore();
}

function renderEarthSatelliteNetwork(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: [string, string, string]
) {
  const cx = w * 0.5;
  const cy = h * 0.46;
  const r = w * 0.24;

  ctx.save();
  // Outer atmospheric halo
  const halo = ctx.createRadialGradient(cx, cy, r * 0.7, cx, cy, r * 1.65);
  halo.addColorStop(0, "rgba(56, 189, 248, 0.38)");
  halo.addColorStop(1, "rgba(15, 23, 42, 0)");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 1.65, 0, Math.PI * 2);
  ctx.fill();

  // Earth sphere
  const sphereGrad = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.35, r * 0.15, cx, cy, r);
  sphereGrad.addColorStop(0, "#1d4ed8");
  sphereGrad.addColorStop(0.55, "#0f172a");
  sphereGrad.addColorStop(1, "#020617");
  ctx.fillStyle = sphereGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // Rotating meridian ellipses inside clipped sphere
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
  ctx.lineWidth = 2;
  for (let i = -2; i <= 2; i++) {
    const offset = Math.sin(t * 0.7 + i * 0.65) * r * 0.85;
    ctx.beginPath();
    ctx.ellipse(cx + offset * 0.35, cy, Math.abs(offset) * 0.55 + 14, r, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // City lights cluster on Earth
  const lights = [
    [-0.45, -0.25], [-0.25, -0.15], [0.15, -0.32], [0.35, -0.1],
    [-0.1, 0.22], [0.42, 0.28], [0.05, -0.05], [-0.52, 0.14],
  ];
  lights.forEach(([lx, ly], idx) => {
    const blink = 0.55 + 0.45 * Math.sin(t * 3 + idx);
    ctx.fillStyle = `rgba(250, 204, 21, ${blink})`;
    ctx.beginPath();
    ctx.arc(cx + lx * r, cy + ly * r, 5, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();

  // Orbiting satellite
  const satAngle = -0.8 + Math.sin(t * 0.9) * 0.45;
  const sx = cx + Math.cos(satAngle) * r * 1.42;
  const sy = cy + Math.sin(satAngle) * r * 1.18;

  // Signal wave from satellite to Earth
  ctx.strokeStyle = palette[2];
  ctx.setLineDash([8, 8]);
  ctx.lineDashOffset = -t * 40;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(cx, cy);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = "#e2e8f0";
  roundedRect(ctx, sx - 16, sy - 9, 32, 18, 6);
  ctx.fill();
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(sx - 34, sy - 5, 16, 10);
  ctx.fillRect(sx + 18, sy - 5, 16, 10);

  ctx.restore();
}

function renderCityOfflineAdapt(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const baseY = h * 0.62;
  const buildings = [
    { x: 0.14, bw: 0.12, bh: 0.24 },
    { x: 0.27, bw: 0.15, bh: 0.34 },
    { x: 0.43, bw: 0.14, bh: 0.29 },
    { x: 0.58, bw: 0.16, bh: 0.37 },
    { x: 0.75, bw: 0.12, bh: 0.22 },
  ];

  ctx.save();
  buildings.forEach((b, bi) => {
    const bx = w * b.x;
    const bw = w * b.bw;
    const bh = h * b.bh;
    const by = baseY - bh;
    ctx.fillStyle = "#0f172a";
    roundedRect(ctx, bx, by, bw, bh, 8);
    ctx.fill();
    ctx.strokeStyle = "rgba(250, 204, 21, 0.25)";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Lit golden windows
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        const lit = ((r + c + bi) % 3) !== 0;
        if (!lit) continue;
        const glow = 0.6 + 0.4 * Math.sin(t * 2 + r + bi);
        ctx.fillStyle = `rgba(251, 191, 36, ${glow})`;
        ctx.fillRect(bx + bw * (0.18 + c * 0.26), by + bh * (0.12 + r * 0.16), bw * 0.15, bh * 0.08);
      }
    }
  });

  // Floating "CASH • PAPER • OFFLINE" chips
  const chips = ["CASH", "PAPER MAPS", "OFFLINE"];
  chips.forEach((label, idx) => {
    const cx = w * (0.25 + idx * 0.25);
    const cy = h * 0.31 + Math.sin(t * 2.5 + idx) * 8;
    ctx.fillStyle = "rgba(15, 23, 42, 0.9)";
    roundedRect(ctx, cx - w * 0.11, cy - 20, w * 0.22, 40, 20);
    ctx.fill();
    ctx.strokeStyle = "#facc15";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#fef08a";
    ctx.font = `800 ${Math.round(w * 0.024)}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, cx, cy);
  });
  ctx.restore();
}

function renderLaptopOfflineFiles(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.47;
  const lw = w * 0.66;
  const lh = lw * 0.64;

  ctx.save();
  ctx.fillStyle = "#1e293b";
  roundedRect(ctx, cx - lw / 2, cy - lh / 2, lw, lh, 18);
  ctx.fill();
  ctx.fillStyle = "#090d16";
  roundedRect(ctx, cx - lw * 0.45, cy - lh * 0.42, lw * 0.9, lh * 0.84, 12);
  ctx.fill();

  // Document lines
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = i === 0 ? "#38bdf8" : "rgba(226, 232, 240, 0.35)";
    roundedRect(ctx, cx - lw * 0.36, cy - lh * 0.25 + i * lh * 0.14, lw * (i === 0 ? 0.45 : 0.65), 14, 7);
    ctx.fill();
  }

  // Green Saved Locally Pill
  const pulse = 0.88 + 0.12 * Math.sin(t * 4);
  ctx.fillStyle = `rgba(16, 185, 129, ${pulse})`;
  roundedRect(ctx, cx - lw * 0.28, cy + lh * 0.18, lw * 0.56, lh * 0.16, 14);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `900 ${Math.round(lw * 0.055)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("LOCAL FILES READY ✓", cx, cy + lh * 0.26);

  // Laptop base
  ctx.fillStyle = "#334155";
  roundedRect(ctx, cx - lw * 0.58, cy + lh * 0.5, lw * 1.16, lh * 0.08, 10);
  ctx.fill();
  ctx.restore();
}

function renderMorningBiohack(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number
) {
  const cx = w * 0.5;
  const cy = h * 0.45;
  const sunR = w * 0.18;

  ctx.save();
  const sunGlow = ctx.createRadialGradient(cx, cy, sunR * 0.2, cx, cy, sunR * 2.1);
  sunGlow.addColorStop(0, "#fde047");
  sunGlow.addColorStop(0.45, "rgba(251, 146, 60, 0.55)");
  sunGlow.addColorStop(1, "rgba(251, 146, 60, 0)");
  ctx.fillStyle = sunGlow;
  ctx.beginPath();
  ctx.arc(cx, cy, sunR * 2.1, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#facc15";
  ctx.beginPath();
  ctx.arc(cx, cy, sunR * (0.95 + 0.05 * Math.sin(t * 3)), 0, Math.PI * 2);
  ctx.fill();

  // Animated rays
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + t * 0.35;
    ctx.strokeStyle = "rgba(253, 224, 71, 0.65)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * sunR * 1.15, cy + Math.sin(a) * sunR * 1.15);
    ctx.lineTo(cx + Math.cos(a) * sunR * 1.55, cy + Math.sin(a) * sunR * 1.55);
    ctx.stroke();
  }
  ctx.restore();
}

function renderAiNeuralTech(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: [string, string, string]
) {
  const cx = w * 0.5;
  const cy = h * 0.46;
  const rx = w * 0.29;
  const ry = w * 0.22;

  ctx.save();
  // Luminous halo behind the brain
  const halo = ctx.createRadialGradient(cx, cy, w * 0.05, cx, cy, w * 0.44);
  halo.addColorStop(0, `${palette[2] || "#38bdf8"}aa`);
  halo.addColorStop(0.55, `${palette[1] || "#0ea5e9"}44`);
  halo.addColorStop(1, "transparent");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, w * 0.44, 0, Math.PI * 2);
  ctx.fill();

  const pulseScale = 1 + 0.025 * Math.sin(t * 3.2);
  ctx.translate(cx, cy);
  ctx.scale(pulseScale, pulseScale);

  // Left & Right Cerebral Hemispheres
  for (const side of [-1, 1]) {
    ctx.save();
    const brainGrad = ctx.createLinearGradient(-rx, -ry, rx, ry);
    brainGrad.addColorStop(0, "#fdf4ff");
    brainGrad.addColorStop(0.45, "#f9a8d4");
    brainGrad.addColorStop(1, "#a855f7");
    ctx.fillStyle = brainGrad;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 4;

    ctx.beginPath();
    ctx.moveTo(side * 4, -ry * 0.88);
    ctx.bezierCurveTo(side * rx * 0.62, -ry * 1.05, side * rx * 1.15, -ry * 0.45, side * rx * 1.02, ry * 0.15);
    ctx.bezierCurveTo(side * rx * 0.98, ry * 0.65, side * rx * 0.55, ry * 0.92, side * rx * 0.18, ry * 0.72);
    ctx.quadraticCurveTo(side * 8, ry * 0.55, side * 4, -ry * 0.88);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Organic cortical folds (gyri)
    ctx.strokeStyle = "rgba(126, 34, 206, 0.55)";
    ctx.lineWidth = 3.2;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(side * rx * 0.25, -ry * 0.55);
    ctx.quadraticCurveTo(side * rx * 0.65, -ry * 0.35, side * rx * 0.45, -ry * 0.05);
    ctx.moveTo(side * rx * 0.75, -ry * 0.22);
    ctx.quadraticCurveTo(side * rx * 0.55, ry * 0.1, side * rx * 0.75, ry * 0.35);
    ctx.moveTo(side * rx * 0.22, ry * 0.18);
    ctx.quadraticCurveTo(side * rx * 0.48, ry * 0.35, side * rx * 0.32, ry * 0.58);
    ctx.stroke();
    ctx.restore();
  }

  // Firing synapse pathways & glowing neural nodes overlaid
  const pts = [
    [-0.18, -0.11], [0.18, -0.11], [-0.22, 0.03], [0, -0.02], [0.22, 0.03],
    [-0.13, 0.11], [0.13, 0.11],
  ].map(([dx, dy]) => ({ x: dx * w, y: dy * h }));

  ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
  ctx.lineWidth = 2.6;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      ctx.beginPath();
      ctx.moveTo(pts[i].x, pts[i].y);
      ctx.lineTo(pts[j].x, pts[j].y);
      ctx.stroke();
    }
  }
  pts.forEach((p, idx) => {
    const r = 9 + 4 * Math.sin(t * 4.5 + idx);
    ctx.fillStyle = idx === 3 ? "#facc15" : "#22d3ee";
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.stroke();
  });
  ctx.restore();
}

function renderKineticExplainerStage(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  scene: VideoScene,
  palette: [string, string, string]
) {
  const cx = w * 0.5;
  const cy = h * 0.46;
  ctx.save();

  // Soft radiant backdrop halo
  const halo = ctx.createRadialGradient(cx, cy, w * 0.04, cx, cy, w * 0.42);
  halo.addColorStop(0, `${palette[2] || "#38bdf8"}99`);
  halo.addColorStop(0.55, `${palette[1] || "#6366f1"}40`);
  halo.addColorStop(1, "transparent");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, w * 0.42, 0, Math.PI * 2);
  ctx.fill();

  // Animated concentric orbit rings (purely visual — never prints raw searchKeywords debug text)
  for (let i = 1; i <= 3; i++) {
    const r = w * (0.12 * i) + Math.sin(t * 2.2 + i) * 7;
    ctx.strokeStyle = i === 2 ? `${palette[2] || "#38bdf8"}cc` : "rgba(255,255,255,0.42)";
    ctx.lineWidth = i === 2 ? 4 : 2.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r, t * (i % 2 === 0 ? 0.8 : -0.6), t * (i % 2 === 0 ? 0.8 : -0.6) + Math.PI * 1.55);
    ctx.stroke();
  }

  // Luminous dynamic center emblem with animated equalizer/waveform bars
  const coreR = w * 0.14 + Math.sin(t * 3.5) * 4;
  const coreGrad = ctx.createLinearGradient(cx - coreR, cy - coreR, cx + coreR, cy + coreR);
  coreGrad.addColorStop(0, palette[1] || "#38bdf8");
  coreGrad.addColorStop(1, palette[2] || "#6366f1");
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.lineWidth = 3.5;
  ctx.stroke();

  // Animated audio/motion wave bars inside core
  const barCount = 5;
  const barW = Math.max(6, Math.round(coreR * 0.14));
  const gap = barW * 1.65;
  const startX = cx - ((barCount - 1) * gap) / 2;
  ctx.fillStyle = "#ffffff";
  for (let i = 0; i < barCount; i++) {
    const amp = 0.35 + 0.55 * Math.abs(Math.sin(t * 4.5 + i * 0.9 + scene.index));
    const bh = coreR * 0.95 * amp;
    roundedRect(ctx, startX + i * gap - barW / 2, cy - bh / 2, barW, bh, barW / 2);
    ctx.fill();
  }

  ctx.restore();
}

function renderEyeOpticalIllusion(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: [string, string, string]
) {
  const cx = w * 0.5;
  const cy = h * 0.46;
  const rx = w * 0.34;
  const ry = w * 0.18;

  ctx.save();
  // Optical depth rings
  for (let i = 1; i <= 3; i++) {
    const rad = w * (0.2 + i * 0.08) + Math.sin(t * 2.2 + i) * 6;
    ctx.strokeStyle = i === 2 ? `${palette[2]}99` : "rgba(56, 189, 248, 0.35)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Crisp bright ivory sclera inside almond eye contour
  const scleraGrad = ctx.createRadialGradient(cx, cy, rx * 0.1, cx, cy, rx);
  scleraGrad.addColorStop(0, "#ffffff");
  scleraGrad.addColorStop(0.75, "#e2e8f0");
  scleraGrad.addColorStop(1, "#94a3b8");
  ctx.fillStyle = scleraGrad;
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(cx - rx, cy);
  ctx.quadraticCurveTo(cx, cy - ry * 1.45, cx + rx, cy);
  ctx.quadraticCurveTo(cx, cy + ry * 1.45, cx - rx, cy);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Glowing vivid azure iris + animated dilating pupil
  const irisR = w * 0.125;
  const irisGrad = ctx.createRadialGradient(cx, cy, irisR * 0.15, cx, cy, irisR);
  irisGrad.addColorStop(0, "#020617");
  irisGrad.addColorStop(0.42, "#38bdf8");
  irisGrad.addColorStop(0.78, "#0284c7");
  irisGrad.addColorStop(1, "#1e3a8a");
  ctx.fillStyle = irisGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, irisR, 0, Math.PI * 2);
  ctx.fill();

  const pupilR = irisR * (0.38 + 0.12 * Math.sin(t * 3.2));
  ctx.fillStyle = "#02040a";
  ctx.beginPath();
  ctx.arc(cx, cy, pupilR, 0, Math.PI * 2);
  ctx.fill();

  // Bright dual specular eye catchlights
  ctx.fillStyle = "rgba(255,255,255,0.94)";
  ctx.beginPath();
  ctx.arc(cx - irisR * 0.28, cy - irisR * 0.28, irisR * 0.16, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx + irisR * 0.24, cy + irisR * 0.2, irisR * 0.08, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/**
 * Draws a context-matched animated explainer scene in the central visual stage
 * whenever no reference or verified photo is used for the active sub-beat.
 */
export function renderContextAnimatedScene(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  scene: VideoScene,
  subIdx: number,
  localT: number,
  subLocalT: number
) {
  const palette = scene.palette;
  const motif = detectExplainerMotif(scene, subIdx);

  // Subtle cross-fade entrance for smooth multi-beat transitions inside long scenes
  ctx.save();
  if (subIdx > 0 && subLocalT < 0.28) {
    ctx.globalAlpha = Math.min(1, 0.25 + (subLocalT / 0.28) * 0.75);
  }

  switch (motif) {
    case "whatsapp_stuck":
      renderWhatsappStuck(ctx, w, h, localT, palette);
      break;
    case "upi_qr_fail":
      renderUpiQrFail(ctx, w, h, localT);
      break;
    case "maps_delivery_offline":
      renderMapsDeliveryOffline(ctx, w, h, localT);
      break;
    case "food_delivery_offline":
      renderFoodDeliveryOffline(ctx, w, h, localT);
      break;
    case "phone_no_internet":
      renderPhoneNoInternet(ctx, w, h, localT);
      break;
    case "stock_bank_freeze":
      renderStockBankFreeze(ctx, w, h, localT);
      break;
    case "supply_chain_shipping":
      renderSupplyChainShipping(ctx, w, h, localT);
      break;
    case "hospital_ecg_radio":
      renderHospitalEcgRadio(ctx, w, h, localT);
      break;
    case "earth_satellite_network":
      renderEarthSatelliteNetwork(ctx, w, h, localT, palette);
      break;
    case "city_offline_adapt":
      renderCityOfflineAdapt(ctx, w, h, localT);
      break;
    case "laptop_offline_files":
      renderLaptopOfflineFiles(ctx, w, h, localT);
      break;
    case "morning_biohack":
      renderMorningBiohack(ctx, w, h, localT);
      break;
    case "eye_optical_illusion":
      renderEyeOpticalIllusion(ctx, w, h, localT, palette);
      break;
    case "ai_neural_tech":
      renderAiNeuralTech(ctx, w, h, localT, palette);
      break;
    case "kinetic_explainer_stage":
    default:
      renderKineticExplainerStage(ctx, w, h, localT, scene, palette);
      break;
  }

  ctx.restore();
}
