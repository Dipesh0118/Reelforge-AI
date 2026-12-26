import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { verifyMediaOwnership } from "@/lib/asset-store";
import { requireAuth } from "@/lib/auth";

const GENERATED_ROOT = path.resolve(process.cwd(), "public", "generated");
const PRIVATE_MEDIA_ROOT = path.resolve(process.cwd(), "data", "private_media");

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
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  const { path: segments } = await context.params;
  if (!Array.isArray(segments) || segments.length === 0) {
    return NextResponse.json({ error: "Missing media path." }, { status: 400 });
  }

  const joined = segments.join("/");
  if (joined.includes("..")) {
    return NextResponse.json({ error: "Invalid path." }, { status: 400 });
  }

  const privateResolved = path.resolve(PRIVATE_MEDIA_ROOT, joined);
  const publicResolved = path.resolve(GENERATED_ROOT, joined);
  const isPrivateValid = privateResolved.startsWith(`${PRIVATE_MEDIA_ROOT}${path.sep}`) && fs.existsSync(privateResolved) && fs.statSync(privateResolved).isFile();
  const isPublicValid = publicResolved.startsWith(`${GENERATED_ROOT}${path.sep}`) && fs.existsSync(publicResolved) && fs.statSync(publicResolved).isFile();

  if (!privateResolved.startsWith(`${PRIVATE_MEDIA_ROOT}${path.sep}`) && !publicResolved.startsWith(`${GENERATED_ROOT}${path.sep}`)) {
    return NextResponse.json({ error: "Forbidden path." }, { status: 403 });
  }

  if (!isPrivateValid && !isPublicValid) {
    return NextResponse.json({ error: "Media file not found." }, { status: 404 });
  }

  const ownership = verifyMediaOwnership(joined, clientId);
  if (!ownership.authorized) {
    return NextResponse.json({ error: "Forbidden: media asset belongs to another client." }, { status: 403 });
  }

  const resolved = isPrivateValid ? privateResolved : publicResolved;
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
