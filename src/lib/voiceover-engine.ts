import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { registerJobChildProcess } from "@/lib/job-manager";
import { withResourceSlot } from "@/lib/resource-scheduler";
import type { VideoScene, VoiceDirection, VoiceMood, WordTiming } from "@/types/studio";

const execFileAsync = promisify(execFile);
const AUDIO_DIR = path.join(process.cwd(), "data", "private_media", "audio");

function execFileTracked(
  cmd: string,
  args: string[],
  timeoutMs: number,
  jobId?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    registerJobChildProcess(jobId, child);
  });
}

function parseVttTimestampSec(ts: string): number {
  const m = ts.trim().match(/(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/);
  if (!m) return 0;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const s = Number(m[3] || 0);
  const ms = Number(m[4] || 0);
  return h * 3600 + min * 60 + s + ms / 1000;
}

/**
 * Parses real neural phrase/word boundaries emitted by `edge_tts --write-subtitles` (.vtt)
 * and aligns caption words accurately to actual synthesized speech windows.
 */
function parseEdgeVttWordTimings(
  vttPath: string,
  voiceoverText: string,
  emphasisWords: string[] = []
): WordTiming[] {
  if (!fs.existsSync(vttPath)) return [];
  const raw = fs.readFileSync(vttPath, "utf-8");
  const blocks = raw.split(/\r?\n\r?\n+/);
  const empSet = new Set(emphasisWords.map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "")));
  const timings: WordTiming[] = [];

  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx === -1) continue;
    const [startRaw, endRaw] = lines[arrowIdx].split("-->").map((p) => p.trim().split(" ")[0]);
    const t0 = parseVttTimestampSec(startRaw);
    const t1 = Math.max(t0 + 0.08, parseVttTimestampSec(endRaw));
    const cueText = lines.slice(arrowIdx + 1).join(" ").replace(/<[^>]+>/g, "").trim();
    const words = cueText.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;

    // Distribute within the true Edge TTS cue span proportionally to syllable length
    const weights = words.map((w) => Math.max(1.0, Math.sqrt(w.replace(/[^a-zA-Z0-9]/g, "").length)));
    const totalW = weights.reduce((a, b) => a + b, 0);
    let cursor = t0;
    for (let i = 0; i < words.length; i++) {
      const span = ((t1 - t0) * weights[i]) / totalW;
      const word = words[i];
      const clean = word.toLowerCase().replace(/[^a-z0-9]/g, "");
      timings.push({
        word,
        startSec: Number(cursor.toFixed(3)),
        endSec: Number((cursor + span).toFixed(3)),
        isEmphasis: empSet.has(clean),
      });
      cursor += span;
    }
  }
  return timings.length > 0 || !voiceoverText.trim() ? timings : [];
}

export interface VoiceSynthesisResult {
  audioUrl: string | null;
  durationSec: number | null;
  voiceName: string;
  provider: "edge_neural_tts" | "macos_neural" | "web_speech_synth";
  wordTimings?: WordTiming[];
  alignmentSource?: "edge_tts_vtt" | "acoustic_energy_weighted";
  alignmentGranularity?: "PHRASE" | "ESTIMATED";
  alignmentConfidence?: number;
  timingStatus?: "phrase_aligned" | "estimated";
  alignmentNote?: string;
  cueCount?: number;
}

const EDGE_VOICE_MAP: Record<
  VoiceMood,
  { voice: string; backupVoice: string; label: string; rateOffset: number; pitch: string }
> = {
  energetic: {
    voice: "en-US-AndrewMultilingualNeural",
    backupVoice: "en-US-BrianMultilingualNeural",
    label: "Andrew Neural (Explainer)",
    rateOffset: 4,
    pitch: "+1Hz",
  },
  storyteller: {
    voice: "en-US-AndrewMultilingualNeural",
    backupVoice: "en-US-AvaMultilingualNeural",
    label: "Andrew Neural (Storyteller)",
    rateOffset: 2,
    pitch: "+0Hz",
  },
  authoritative: {
    voice: "en-US-BrianMultilingualNeural",
    backupVoice: "en-US-AndrewMultilingualNeural",
    label: "Brian Neural (Director)",
    rateOffset: 2,
    pitch: "-1Hz",
  },
  warm: {
    voice: "en-US-EmmaMultilingualNeural",
    backupVoice: "en-US-AvaMultilingualNeural",
    label: "Emma Neural (Warm Guide)",
    rateOffset: 1,
    pitch: "+1Hz",
  },
  dramatic: {
    voice: "en-US-AndrewMultilingualNeural",
    backupVoice: "en-GB-RyanNeural",
    label: "Andrew Neural (Suspense Storyteller)",
    rateOffset: 1,
    pitch: "-1Hz",
  },
};

const MACOS_FALLBACK_MAP: Record<VoiceMood, { voice: string; baseRate: number }> = {
  energetic: { voice: "Samantha", baseRate: 196 },
  storyteller: { voice: "Daniel", baseRate: 174 },
  authoritative: { voice: "Daniel", baseRate: 184 },
  warm: { voice: "Karen", baseRate: 178 },
  dramatic: { voice: "Rishi", baseRate: 166 },
};

function ensureAudioDir() {
  if (!fs.existsSync(AUDIO_DIR)) {
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
  }
}

function parseWavDurationSec(filePath: string): number | null {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 44) return null;
    const byteRate = buf.readUInt32LE(28);
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      if (chunkId === "data" && byteRate > 0) {
        return Number((chunkSize / byteRate).toFixed(2));
      }
      offset += 8 + chunkSize;
    }
    return null;
  } catch {
    return null;
  }
}

function formatConversationalText(text: string): string {
  return text
    .replace(/\\([.*_~`!#+\-()[\]{}>|\\])/g, "$1")
    .replace(/\\/g, "")
    .replace(/\s*\.\.\.\s*/g, "... ")
    .replace(/\s*[—–]\s*/g, " — ")
    .replace(/\?\s+/g, "? ")
    .replace(/\.\s+/g, ". ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export async function synthesizeSceneVoiceover(params: {
  sceneId: string;
  text: string;
  emphasisWords?: string[];
  mood: VoiceMood;
  speed: number;
  voiceDirection?: VoiceDirection;
  lockedEdgeVoice?: string;
  forceMacOsOnly?: boolean;
  jobId?: string;
}): Promise<VoiceSynthesisResult> {
  ensureAudioDir();
  const safeId = params.sceneId.replace(/[^a-zA-Z0-9_-]/g, "");
  const cleanText = formatConversationalText(params.text);
  const edgePreset = EDGE_VOICE_MAP[params.mood] || EDGE_VOICE_MAP.energetic;

  const mp3Path = path.join(AUDIO_DIR, `${safeId}.mp3`);
  const wavPath = path.join(AUDIO_DIR, `${safeId}.wav`);
  const vttPath = path.join(AUDIO_DIR, `${safeId}.vtt`);

  // 1. Primary: Microsoft Edge Neural TTS — if lockedEdgeVoice is set, NEVER switch to another speaker mid-video
  const voicesToTry = params.forceMacOsOnly
    ? []
    : params.lockedEdgeVoice
      ? [params.lockedEdgeVoice, params.lockedEdgeVoice]
      : [edgePreset.voice, edgePreset.backupVoice];
  const vdirPace = params.voiceDirection?.pace ? Math.max(0.92, Math.min(1.06, params.voiceDirection.pace)) : 1.0;
  const clampedSpeed = Math.max(0.88, Math.min(1.14, (params.speed || 1.0) * vdirPace));
  const speedDelta = Math.round((clampedSpeed - 1.0) * 100) + Math.min(2, edgePreset.rateOffset);
  const rateArg = `${speedDelta >= 0 ? "+" : ""}${Math.max(-12, Math.min(14, speedDelta))}%`;
  const pitchArg =
    params.voiceDirection?.mood === "excited"
      ? "+1Hz"
      : params.voiceDirection?.mood === "suspenseful" || params.voiceDirection?.mood === "serious"
        ? "-2Hz"
        : edgePreset.pitch;

  for (const voiceName of voicesToTry) {
    try {
      await withResourceSlot(
        "tts",
        () =>
          execFileTracked(
            "python3",
            [
              "-m",
              "edge_tts",
              "--voice",
              voiceName,
              `--rate=${rateArg}`,
              `--pitch=${pitchArg}`,
              "--text",
              cleanText,
              "--write-media",
              mp3Path,
              "--write-subtitles",
              vttPath,
            ],
            14000,
            params.jobId
          ),
        `edge_tts:${safeId}`
      );

      if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 500) {
        const vttTimings = parseEdgeVttWordTimings(vttPath, cleanText, params.emphasisWords || []);
        if (fs.existsSync(vttPath)) {
          try {
            fs.unlinkSync(vttPath);
          } catch {
            // ignore
          }
        }
        if (process.platform === "darwin") {
          await execFileAsync(
            "/usr/bin/afconvert",
            ["-f", "WAVE", "-d", "LEI16@44100", mp3Path, wavPath],
            { timeout: 12000 }
          );
          fs.unlinkSync(mp3Path);
          const durationSec = parseWavDurationSec(wavPath);
          return {
            audioUrl: `/api/media/audio/${safeId}.wav?v=${Date.now()}`,
            durationSec,
            voiceName,
            provider: "edge_neural_tts",
            wordTimings: vttTimings.length > 0 ? vttTimings : undefined,
            alignmentSource: vttTimings.length > 0 ? "edge_tts_vtt" : "acoustic_energy_weighted",
            alignmentGranularity: vttTimings.length > 0 ? "PHRASE" : "ESTIMATED",
            timingStatus: vttTimings.length > 0 ? "phrase_aligned" : "estimated",
            alignmentNote:
              vttTimings.length > 0
                ? "Phrase-level VTT boundary estimation (not forced word alignment)"
                : "Estimated timing fallback (no VTT boundaries)",
            cueCount: vttTimings.length,
          };
        }

        return {
          audioUrl: `/api/media/audio/${safeId}.mp3?v=${Date.now()}`,
          durationSec: null,
          voiceName,
          provider: "edge_neural_tts",
          wordTimings: vttTimings.length > 0 ? vttTimings : undefined,
          alignmentSource: vttTimings.length > 0 ? "edge_tts_vtt" : "acoustic_energy_weighted",
          alignmentGranularity: vttTimings.length > 0 ? "PHRASE" : "ESTIMATED",
          timingStatus: vttTimings.length > 0 ? "phrase_aligned" : "estimated",
          alignmentNote:
            vttTimings.length > 0
              ? "Phrase-level VTT boundary estimation (not forced word alignment)"
              : "Estimated timing fallback (no VTT boundaries)",
          cueCount: vttTimings.length,
        };
      }
    } catch {
      if (fs.existsSync(mp3Path)) {
        try {
          fs.unlinkSync(mp3Path);
        } catch {
          // ignore
        }
      }
      if (params.lockedEdgeVoice) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }

  // If caller locked a specific Edge speaker, never silently switch to macOS `say` mid-video
  if (params.lockedEdgeVoice) {
    return {
      audioUrl: null,
      durationSec: null,
      voiceName: params.lockedEdgeVoice,
      provider: "edge_neural_tts",
    };
  }

  // 2. Fallback: macOS local `say` if offline
  if (process.platform === "darwin") {
    const macPreset = MACOS_FALLBACK_MAP[params.mood] || MACOS_FALLBACK_MAP.energetic;
    const rate = Math.round(macPreset.baseRate * Math.max(0.88, Math.min(1.12, params.speed || 1.0)));
    const aiffPath = path.join(AUDIO_DIR, `${safeId}.aiff`);

    try {
      await withResourceSlot(
        "tts",
        () =>
          execFileAsync(
            "/usr/bin/say",
            ["-v", macPreset.voice, "-r", String(rate), "-o", aiffPath, cleanText],
            { timeout: 15000 }
          ),
        `macos_say:${safeId}`
      );
      await execFileAsync(
        "/usr/bin/afconvert",
        ["-f", "WAVE", "-d", "LEI16@44100", aiffPath, wavPath],
        { timeout: 15000 }
      );
      if (fs.existsSync(aiffPath)) fs.unlinkSync(aiffPath);
      const durationSec = parseWavDurationSec(wavPath);
      return {
        audioUrl: `/api/media/audio/${safeId}.wav?v=${Date.now()}`,
        durationSec,
        voiceName: `${macPreset.voice} (Offline)`,
        provider: "macos_neural",
      };
    } catch {
      if (fs.existsSync(aiffPath)) {
        try {
          fs.unlinkSync(aiffPath);
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    audioUrl: null,
    durationSec: null,
    voiceName: edgePreset.label,
    provider: "web_speech_synth",
  };
}

export async function synthesizeProjectVoiceovers(
  scenes: VideoScene[],
  mood: VoiceMood,
  speed: number,
  jobId?: string
): Promise<{
  scenes: VideoScene[];
  voiceName: string;
  provider: "edge_neural_tts" | "macos_neural" | "web_speech_synth";
}> {
  if (scenes.length === 0) {
    const preset = EDGE_VOICE_MAP[mood] || EDGE_VOICE_MAP.energetic;
    return { scenes, voiceName: preset.label, provider: "edge_neural_tts" };
  }

  // Synthesize Scene #1 first to establish ONE uniform speaker & provider for the full video
  const firstSynth = await synthesizeSceneVoiceover({
    sceneId: scenes[0].id,
    text: scenes[0].voiceoverText,
    emphasisWords: scenes[0].emphasisWords,
    mood,
    speed,
    voiceDirection: scenes[0].voiceDirection,
    jobId,
  });

  const results: Array<{ scene: VideoScene; synth: VoiceSynthesisResult }> = new Array(scenes.length);
  const attachResult = (idx: number, synth: VoiceSynthesisResult) => {
    const nextDuration =
      synth.durationSec && synth.durationSec > 1.2
        ? Math.max(2.0, Number((synth.durationSec + 0.12).toFixed(2)))
        : scenes[idx].durationSec;
    // Offset real Edge VTT relative timings cleanly by scene start cursor later in timeline recompute;
    // store relative timings anchored at scenes[idx].startSec now so captions match neural speech boundaries.
    const baseStart = scenes[idx].startSec || 0;
    const alignedWordTimings =
      synth.wordTimings && synth.wordTimings.length > 0
        ? synth.wordTimings.map((wt) => ({
            ...wt,
            startSec: Number((baseStart + wt.startSec).toFixed(3)),
            endSec: Number((baseStart + wt.endSec).toFixed(3)),
          }))
        : scenes[idx].wordTimings;
    const usesVtt = Boolean(synth.wordTimings && synth.wordTimings.length > 0 && synth.alignmentSource === "edge_tts_vtt");
    const lastCueEnd = usesVtt ? synth.wordTimings![synth.wordTimings!.length - 1].endSec : 0;
    const durationMatched = usesVtt && synth.durationSec ? Math.abs(synth.durationSec - lastCueEnd) <= 1.8 : false;
    results[idx] = {
      scene: {
        ...scenes[idx],
        durationSec: nextDuration,
        audioDurationSec: synth.durationSec ?? undefined,
        audioUrl: synth.audioUrl,
        wordTimings: alignedWordTimings,
        alignmentMetadata: {
          alignmentSource: usesVtt
            ? "EDGE_TTS_VTT"
            : synth.provider === "macos_neural"
              ? "MACOS_SAY_ESTIMATED"
              : "HEURISTIC",
          alignmentGranularity: usesVtt ? "PHRASE" : "ESTIMATED",
          alignmentConfidence: usesVtt ? (durationMatched ? 0.92 : 0.78) : 0.52,
          fallbackUsed: !usesVtt,
          cueCount: synth.cueCount || alignedWordTimings.length,
          durationMatched,
        },
      },
      synth,
    };
  };

  attachResult(0, firstSynth);

  const lockedEdge = firstSynth.provider === "edge_neural_tts" && firstSynth.audioUrl ? firstSynth.voiceName : undefined;
  const forceMac = !lockedEdge;

  // Bounded concurrency (2 workers) locked strictly to that SAME speaker voice
  let cursor = 1;
  let anyLockedFailure = false;

  async function worker() {
    while (cursor < scenes.length) {
      const idx = cursor++;
      const scene = scenes[idx];
      const synth = await synthesizeSceneVoiceover({
        sceneId: scene.id,
        text: scene.voiceoverText,
        emphasisWords: scene.emphasisWords,
        mood,
        speed,
        voiceDirection: scene.voiceDirection,
        lockedEdgeVoice: lockedEdge,
        forceMacOsOnly: forceMac,
        jobId,
      });
      if (lockedEdge && !synth.audioUrl) {
        anyLockedFailure = true;
      }
      attachResult(idx, synth);
    }
  }

  await Promise.all([worker(), worker()]);

  // If the locked Edge voice dropped mid-video on any scene, re-synthesize ALL scenes cleanly
  // in ONE uniform macOS voice so a video NEVER mixes 2-3 different speakers!
  if (anyLockedFailure && process.platform === "darwin") {
    for (let i = 0; i < scenes.length; i++) {
      const macSynth = await synthesizeSceneVoiceover({
        sceneId: scenes[i].id,
        text: scenes[i].voiceoverText,
        emphasisWords: scenes[i].emphasisWords,
        mood,
        speed,
        forceMacOsOnly: true,
        jobId,
      });
      attachResult(i, macSynth);
    }
  }

  // Re-anchor scene wordTimings monotonically across sequential scene start/end boundaries
  let runSec = 0;
  const finalScenes = results.map((r) => {
    const prevStart = r.scene.startSec || 0;
    const delta = runSec - prevStart;
    const sc: VideoScene = {
      ...r.scene,
      startSec: Number(runSec.toFixed(2)),
      endSec: Number((runSec + r.scene.durationSec).toFixed(2)),
      wordTimings:
        Math.abs(delta) > 0.01 && r.scene.wordTimings.length > 0
          ? r.scene.wordTimings.map((wt) => ({
              ...wt,
              startSec: Number((wt.startSec + delta).toFixed(3)),
              endSec: Number((wt.endSec + delta).toFixed(3)),
            }))
          : r.scene.wordTimings,
    };
    runSec = sc.endSec;
    return sc;
  });

  const finalFirst = results[0]?.synth || firstSynth;
  const preset = EDGE_VOICE_MAP[mood] || EDGE_VOICE_MAP.energetic;
  const friendlyName =
    finalFirst.provider === "edge_neural_tts"
      ? `${preset.label} [Single Locked]`
      : finalFirst.voiceName;

  return {
    scenes: finalScenes,
    voiceName: friendlyName,
    provider: finalFirst.provider,
  };
}
