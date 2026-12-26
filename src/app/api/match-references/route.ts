import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { callMatchReferencesToScenes } from "@/lib/intelligence-client";
import type { ReferenceImage } from "@/types/studio";

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;

  try {
    const body = (await req.json()) as {
      scriptText?: string;
      references?: ReferenceImage[];
      scenes?: Array<{ scene_id: string; scene_index: number; narration: string; visual_intent?: string }>;
    };
    const refs = Array.isArray(body.references) ? body.references : [];
    if (refs.length === 0) {
      return NextResponse.json({ references: [], scene_assignments: {} });
    }
    const result = await callMatchReferencesToScenes({
      scriptText: body.scriptText,
      references: refs,
      scenes: body.scenes,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Reference analysis failed" },
      { status: 502 }
    );
  }
}
