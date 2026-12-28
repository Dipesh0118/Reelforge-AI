import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { verifyMediaOwnership } from "@/lib/asset-store";
import { requireAuth } from "@/lib/auth";

const PRIVATE_MEDIA_ROOT = path.resolve(process.cwd(), "data", "private_media");
const LEGACY_PUBLIC_GENERATED_ROOT = path.resolve(process.cwd(), "public", "generated");

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

function hasSymlinkComponent(rootDir: string, relSegments: string[]): boolean {
  let cursor = rootDir;
  for (const seg of relSegments) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) return false;
    if (fs.lstatSync(cursor).isSymbolicLink()) return true;
  }
  return false;
}

function isRealPathInsideRoot(rootDir: string, targetPath: string): boolean {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    return realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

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
  if (joined.includes("..") || joined.includes("\0")) {
    return NextResponse.json({ error: "Invalid path." }, { status: 400 });
  }

  fs.mkdirSync(PRIVATE_MEDIA_ROOT, { recursive: true });
  const privateResolved = path.resolve(PRIVATE_MEDIA_ROOT, joined);
  const legacyResolved = path.resolve(LEGACY_PUBLIC_GENERATED_ROOT, joined);

  if (!privateResolved.startsWith(`${PRIVATE_MEDIA_ROOT}${path.sep}`)) {
    return NextResponse.json({ error: "Forbidden path." }, { status: 403 });
  }

  // Reject symbolic links anywhere in the path and verify realpath containment
  if (hasSymlinkComponent(PRIVATE_MEDIA_ROOT, segments)) {
    return NextResponse.json({ error: "Forbidden: symbolic links are not permitted." }, { status: 403 });
  }

  // Migrate any legacy file still in public/generated into private storage on authorized access
  if (!fs.existsSync(privateResolved) && legacyResolved.startsWith(`${LEGACY_PUBLIC_GENERATED_ROOT}${path.sep}`) && fs.existsSync(legacyResolved)) {
    if (hasSymlinkComponent(LEGACY_PUBLIC_GENERATED_ROOT, segments) || !isRealPathInsideRoot(LEGACY_PUBLIC_GENERATED_ROOT, legacyResolved)) {
      return NextResponse.json({ error: "Forbidden: invalid legacy media symlink." }, { status: 403 });
    }
    const ownershipBeforeMove = verifyMediaOwnership(joined, clientId);
    if (!ownershipBeforeMove.authorized) {
      return NextResponse.json({ error: "Forbidden: media asset belongs to another client." }, { status: 403 });
    }
    fs.mkdirSync(path.dirname(privateResolved), { recursive: true });
    fs.renameSync(legacyResolved, privateResolved);
  }

  if (!fs.existsSync(privateResolved) || !fs.statSync(privateResolved).isFile()) {
    return NextResponse.json({ error: "Media file not found." }, { status: 404 });
  }

  if (!isRealPathInsideRoot(PRIVATE_MEDIA_ROOT, privateResolved)) {
    return NextResponse.json({ error: "Forbidden: resolved path escapes media root." }, { status: 403 });
  }

  const ownership = verifyMediaOwnership(joined, clientId);
  if (!ownership.authorized) {
    return NextResponse.json({ error: "Forbidden: media asset belongs to another client." }, { status: 403 });
  }

  const ext = path.extname(privateResolved).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  const bytes = fs.readFileSync(privateResolved);

  return new NextResponse(bytes, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=3600",
    },
  });
}
