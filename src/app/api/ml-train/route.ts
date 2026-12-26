import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { callEnrichAndTrainMl } from "@/lib/intelligence-client";

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json().catch(() => ({}))) as {
      topicsCount?: number;
      runTrain?: boolean;
    };
    const result = await callEnrichAndTrainMl({
      geminiTopicsCount: body.topicsCount ?? 6,
      runTrain: body.runTrain ?? true,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to run Gemini ML training" },
      { status: 502 }
    );
  }
}
