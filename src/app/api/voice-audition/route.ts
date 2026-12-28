import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, requireAuth } from "@/lib/auth";
import { synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import type { VoiceMood } from "@/types/studio";

const SUPPORTED_LANGUAGES = new Set(["en-US", "en-GB", "en-IN", "en"]);

function cleanupStaleAuditions(clientId: string) {
  try {
    const dir = path.join(process.cwd(), "data", "private_media", "audio");
    if (!fs.existsSync(dir)) return;
    const prefix = `audition_${clientId.replace(/[^a-zA-Z0-9_-]/g, "")}_`;
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(prefix)) continue;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoff) fs.unlinkSync(full);
    }
  } catch {
    // non-fatal cleanup
  }
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  const limited = checkRateLimit(clientId, "voice_audition", 20, 60_000);
  if (limited) return limited;

  try {
    const body = (await req.json()) as {
      mood?: VoiceMood;
      speed?: number;
      sampleText?: string;
      language?: string;
    };
    const language = (body.language || "en-US").trim();
    if (!SUPPORTED_LANGUAGES.has(language)) {
      return NextResponse.json(
        { error: `Language '${language}' is not supported yet. Supported English voices: en-US, en-GB, en-IN.` },
        { status: 400 }
      );
    }

    cleanupStaleAuditions(clientId || "local");

    const mood: VoiceMood = body.mood || "dramatic";
    const speed = Math.max(0.88, Math.min(1.12, Number(body.speed) || 1.0));
    const sampleText = (
      body.sampleText ||
      "Imagine waking up tomorrow... and realizing everything you trusted just changed."
    )
      .trim()
      .slice(0, 180);

    const synth = await synthesizeSceneVoiceover({
      sceneId: `audition_${clientId || "local"}_${mood}`,
      text: sampleText,
      mood,
      speed,
    });

    return NextResponse.json({
      ok: Boolean(synth.audioUrl),
      audioUrl: synth.audioUrl,
      voiceName: synth.voiceName,
      provider: synth.provider,
      durationSec: synth.durationSec,
      language,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Voice audition failed" },
      { status: 500 }
    );
  }
}
