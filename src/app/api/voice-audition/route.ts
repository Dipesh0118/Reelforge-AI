import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, requireAuth } from "@/lib/auth";
import { synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import type { VoiceMood } from "@/types/studio";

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
    };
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
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Voice audition failed" },
      { status: 500 }
    );
  }
}
