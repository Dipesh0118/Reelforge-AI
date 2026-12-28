import type { SfxCue, VideoProject } from "@/types/studio";

/**
 * Broadcast vocal mastering chain (high-pass 85Hz + warm clarity EQ + compressor)
 * so AI voiceovers sound crisp, full, and appealing in preview & exported videos.
 */
export function createVocalMasteringBus(ctx: AudioContext, destination: AudioNode): AudioNode {
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 85;

  const warmth = ctx.createBiquadFilter();
  warmth.type = "peaking";
  warmth.frequency.value = 210;
  warmth.Q.value = 1.1;
  warmth.gain.value = 2.5;

  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = 3100;
  presence.Q.value = 1.2;
  presence.gain.value = 3.2;

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -18;
  compressor.knee.value = 12;
  compressor.ratio.value = 3.5;
  compressor.attack.value = 0.008;
  compressor.release.value = 0.16;

  highpass.connect(warmth);
  warmth.connect(presence);
  presence.connect(compressor);
  compressor.connect(destination);

  return highpass;
}

export function triggerSfx(
  ctx: AudioContext,
  dest: AudioNode,
  cue: SfxCue,
  whenSec: number
): void {
  if (cue === "none") return;
  const now = Math.max(ctx.currentTime, whenSec);

  if (cue === "bass_drop") {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(38, now + 0.42);
    gain.gain.setValueAtTime(0.32, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.48);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + 0.5);
    return;
  }

  if (cue === "pop") {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.exponentialRampToValueAtTime(180, now + 0.09);
    gain.gain.setValueAtTime(0.22, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + 0.12);
    return;
  }

  if (cue === "sparkle") {
    [784, 987.77, 1318.5].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      const t = now + idx * 0.045;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.09, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(gain);
      gain.connect(dest);
      osc.start(t);
      osc.stop(t + 0.36);
    });
    return;
  }

  // whoosh or riser: filtered noise sweep
  const duration = cue === "riser" ? 0.55 : 0.28;
  const bufferSize = Math.floor(ctx.sampleRate * duration);
  const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i++) {
    data[i] = (Math.random() * 2 - 1) * (1 - i / bufferSize);
  }
  const noise = ctx.createBufferSource();
  noise.buffer = buffer;

  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(cue === "riser" ? 280 : 1200, now);
  filter.frequency.exponentialRampToValueAtTime(cue === "riser" ? 2400 : 320, now + duration);
  filter.Q.value = 1.8;

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.16, now);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  noise.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  noise.start(now);
  noise.stop(now + duration);
}

export async function loadSceneAudioBuffers(
  ctx: AudioContext,
  project: VideoProject
): Promise<Map<string, AudioBuffer>> {
  const map = new Map<string, AudioBuffer>();
  await Promise.all(
    project.scenes.map(async (scene) => {
      if (!scene.audioUrl) return;
      try {
        const safeUrl = scene.audioUrl.startsWith("/generated/")
          ? `/api/media/${scene.audioUrl.slice("/generated/".length)}`
          : scene.audioUrl;
        const res = await fetch(safeUrl);
        if (!res.ok) return;
        const arr = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arr);
        map.set(scene.id, decoded);
      } catch {
        // Fallback silently if audio decode fails
      }
    })
  );
  return map;
}

export function generateSrtCaptions(project: VideoProject): string {
  const formatTime = (sec: number) => {
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const secs = Math.floor(sec % 60);
    const ms = Math.round((sec % 1) * 1000);
    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)},${pad(ms, 3)}`;
  };

  return project.scenes
    .map(
      (scene, idx) =>
        `${idx + 1}\n${formatTime(scene.startSec)} --> ${formatTime(scene.endSec)}\n${scene.voiceoverText}\n`
    )
    .join("\n");
}

/**
 * Generates a subtle background electronic/ambient underscore kept well below
 * the voiceover (gain ~0.05) so spoken narration remains 100% clear.
 */
export function startBackgroundMusicBed(
  ctx: AudioContext,
  dest: AudioNode,
  mood: VideoProject["musicMood"],
  startWhen: number,
  durationSec: number
): AudioNode[] {
  if (!mood || mood === "none" || durationSec <= 0.5) return [];

  const nodes: AudioNode[] = [];
  const master = ctx.createGain();
  const baseGain = mood === "suspense_electronic" ? 0.055 : 0.045;
  master.gain.setValueAtTime(0.001, startWhen);
  master.gain.linearRampToValueAtTime(baseGain, startWhen + 0.8);
  master.gain.setValueAtTime(baseGain, Math.max(startWhen + 0.9, startWhen + durationSec - 0.6));
  master.gain.linearRampToValueAtTime(0.001, startWhen + durationSec);
  master.connect(dest);
  nodes.push(master);

  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(mood === "suspense_electronic" ? 260 : 420, startWhen);
  filter.frequency.linearRampToValueAtTime(
    mood === "suspense_electronic" ? 680 : 540,
    startWhen + durationSec
  );
  filter.connect(master);
  nodes.push(filter);

  const freqs =
    mood === "suspense_electronic"
      ? [55, 82.41, 110] // A1, E2, A2 dark electronic fifths
      : mood === "warm_ambient"
        ? [130.81, 196.0, 261.63] // C3, G3, C4
        : [73.42, 110.0, 146.83]; // D2, A2, D3

  freqs.forEach((f, idx) => {
    const osc = ctx.createOscillator();
    osc.type = idx === 0 ? "sawtooth" : "triangle";
    osc.frequency.setValueAtTime(f, startWhen);
    const oscGain = ctx.createGain();
    oscGain.gain.value = idx === 0 ? 0.5 : 0.28;
    osc.connect(oscGain);
    oscGain.connect(filter);
    osc.start(startWhen);
    osc.stop(startWhen + durationSec + 0.05);
    nodes.push(osc);
  });

  return nodes;
}
