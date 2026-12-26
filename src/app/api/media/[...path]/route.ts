import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";

const GENERATED_ROOT = path.resolve(process.cwd(), "public", "generated");

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  const { response } = requireAuth(req);
  if (response) return response;

  const { path: segments } = await context.params;
  if (!Array.isArray(segments) || segments.length === 0) {
    return NextResponse.json({ error: "Missing media path." }, { status: 400 });
  }

  const joined = segments.join("/");
  if (joined.includes("..")) {
    return NextResponse.json({ error: "Invalid path." }, { status: 400 });
  }

  const resolved = path.resolve(GENERATED_ROOT, joined);
  if (!resolved.startsWith(`${GENERATED_ROOT}${path.sep}`)) {
    return NextResponse.json({ error: "Forbidden path." }, { status: 403 });
  }

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return NextResponse.json({ error: "Media file not found." }, { status: 404 });
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  const bytes = fs.readFileSync(resolved);

  return new NextResponse(bytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=3600",
    },
  });
}
