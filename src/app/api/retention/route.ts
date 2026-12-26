import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { callRecordRetention } from "@/lib/intelligence-client";
import { readDb } from "@/lib/storage";

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      projectId: string;
      first3sRetention: number;
      completionRate: number;
      avgWatchDurationSec: number;
      rewatchRate?: number;
      sceneDropoff?: Record<string, number>;
    };
    if (!body.projectId) {
      return NextResponse.json({ error: "projectId is required." }, { status: 400 });
    }
    const proj = readDb().projects.find((p) => p.id === body.projectId);
    const result = await callRecordRetention({
      project_id: body.projectId,
      topic_slug: proj?.archetype || "general",
      visual_style: proj?.intelligenceMeta ? "ml_directed" : "manual_studio",
      first_3s_retention: body.first3sRetention,
      completion_rate: body.completionRate,
      avg_watch_duration_sec: body.avgWatchDurationSec,
      rewatch_rate: body.rewatchRate ?? 0.0,
      scene_dropoff: body.sceneDropoff ?? {},
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to record retention telemetry" },
      { status: 502 }
    );
  }
}
