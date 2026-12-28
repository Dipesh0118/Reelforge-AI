import crypto from "crypto";
import fs from "fs";
import path from "path";
import { decodeJsonB64, encodeJsonB64, runSqlExec, runSqlQuery, sqlEscape } from "@/lib/sqlite-db";
import { isOwnerAuthorized, readDb } from "@/lib/storage";
import type { AssetRecord } from "@/types/intelligence";

export interface MediaRegistryEntry {
  storageUri: string;
  projectId: string;
  ownerClientId?: string;
  mimeType?: string;
  visibility: "private" | "public";
}

export function verifyMediaOwnership(
  relPath: string,
  callerClientId: string | undefined
): { authorized: boolean; knownOwner?: string; projectId?: string } {
  const cleanRel = relPath.split("?")[0].replace(/^\/+/, "");
  const stripped = cleanRel.replace(/^(?:api\/media|generated)\//, "");
  const candidateUrls = new Set([`/api/media/${stripped}`, `/generated/${stripped}`]);

  // Allow creator's own voice-audition sample clips
  if (stripped.startsWith("audio/audition_")) {
    const expectedPrefix = `audio/audition_${(callerClientId || "local").replace(/[^a-zA-Z0-9_-]/g, "")}_`;
    return {
      authorized: !callerClientId || stripped.startsWith(expectedPrefix),
      knownOwner: callerClientId,
    };
  }

  // 1. Check authoritative projects on disk for matching scene visuals, sub-beats, audio, or exports
  const allProjects = readDb().projects;
  for (const proj of allProjects) {
    const matchesExport = stripped === `exports/${proj.id}.mp4`;
    const matchesScene = proj.scenes.some(
      (s) =>
        (s.generatedImageUrl && candidateUrls.has(s.generatedImageUrl.split("?")[0])) ||
        (s.audioUrl && candidateUrls.has(s.audioUrl.split("?")[0])) ||
        (s.sceneImages || []).some((im) => im.url && candidateUrls.has(im.url.split("?")[0])) ||
        (s.subBeatAssets || []).some((sb) => sb.url && candidateUrls.has(sb.url.split("?")[0]))
    );
    const matchesRef = (proj.referenceImages || []).some(
      (r) =>
        (r.normalizedAssetUrl && candidateUrls.has(r.normalizedAssetUrl.split("?")[0])) ||
        (r.originalAssetUrl && candidateUrls.has(r.originalAssetUrl.split("?")[0])) ||
        (r.dataUrl && candidateUrls.has(r.dataUrl.split("?")[0]))
    );
    if (matchesExport || matchesScene || matchesRef) {
      return {
        authorized: isOwnerAuthorized(proj.ownerClientId, callerClientId),
        knownOwner: proj.ownerClientId,
        projectId: proj.id,
      };
    }
  }

  // 2. Check SQLite asset records
  const rows = runSqlQuery<{ project_id: string; payload_b64: string }>(
    `SELECT project_id, payload_b64 FROM assets ORDER BY created_at DESC LIMIT 300;`
  );
  for (const row of rows) {
    const rec = decodeJsonB64<AssetRecord>(row.payload_b64);
    if (rec && rec.storageUri && candidateUrls.has(rec.storageUri.split("?")[0])) {
      const ownerProj = allProjects.find((p) => p.id === rec.projectId);
      return {
        authorized: isOwnerAuthorized(ownerProj?.ownerClientId, callerClientId),
        knownOwner: ownerProj?.ownerClientId,
        projectId: rec.projectId,
      };
    }
  }

  // Fail closed when an authenticated caller requests an unowned/unknown media file
  return { authorized: !callerClientId };
}

export function saveAssetRecord(record: AssetRecord): AssetRecord {
  const payloadB64 = encodeJsonB64(record);
  runSqlExec(`
    INSERT INTO assets (asset_id, project_id, scene_id, created_at, payload_b64)
    VALUES (${sqlEscape(record.assetId)}, ${sqlEscape(record.projectId)}, ${sqlEscape(record.sceneId)}, ${sqlEscape(record.createdAt)}, ${sqlEscape(payloadB64)})
    ON CONFLICT(asset_id) DO UPDATE SET
      project_id = excluded.project_id,
      scene_id = excluded.scene_id,
      created_at = excluded.created_at,
      payload_b64 = excluded.payload_b64;
  `);
  return record;
}

export function listProjectAssets(projectId: string): AssetRecord[] {
  const rows = runSqlQuery<{ payload_b64: string }>(
    `SELECT payload_b64 FROM assets WHERE project_id = ${sqlEscape(projectId)} ORDER BY created_at DESC LIMIT 200;`
  );
  const out: AssetRecord[] = [];
  for (const r of rows) {
    const parsed = decodeJsonB64<AssetRecord>(r.payload_b64);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Resolves a Next.js visual asset (`/generated/visuals/foo.jpg?...`) into base64 bytes
 * so the standalone FastAPI intelligence service can inspect pixels over HTTP without shared disk assumptions.
 */
export function readPublicVisualAsBase64(urlOrPath?: string | null): string | undefined {
  if (!urlOrPath) return undefined;
  if (urlOrPath.startsWith("data:image/")) {
    return urlOrPath;
  }
  if (!urlOrPath.startsWith("/api/media/") && !urlOrPath.startsWith("/generated/")) return undefined;

  const cleanSub = urlOrPath.split("?")[0].replace(/^\/+(?:api\/media|generated)\//, "");
  const privatePath = path.join(process.cwd(), "data", "private_media", cleanSub);
  const legacyPath = path.join(process.cwd(), "public", "generated", cleanSub);
  const absPath = fs.existsSync(privatePath) ? privatePath : legacyPath;
  try {
    if (!fs.existsSync(absPath)) return undefined;
    const buf = fs.readFileSync(absPath);
    if (buf.length > 2_500_000) return undefined;
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export interface VisualAssetIdentity {
  assetHash: string | null;
  assetId: string | null;
  exists: boolean;
}

/**
 * Computes immutable SHA-256 identity from the actual bytes of a local media file or data URL.
 * Returns exists=false when a local media file is missing/deleted or escapes media roots.
 */
export function computeVisualAssetIdentity(urlOrPath?: string | null): VisualAssetIdentity {
  if (!urlOrPath || !urlOrPath.trim()) {
    return { assetHash: null, assetId: null, exists: false };
  }
  const trimmed = urlOrPath.trim();
  if (trimmed.startsWith("data:image/")) {
    const rawB64 = trimmed.includes(",") ? trimmed.split(",", 2)[1] : trimmed;
    const buf = Buffer.from(rawB64, "base64");
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    return { assetHash: hash, assetId: `data:${hash.slice(0, 16)}`, exists: buf.length > 0 };
  }
  if (trimmed.startsWith("/api/media/") || trimmed.startsWith("/generated/")) {
    const cleanSub = trimmed.split("?")[0].replace(/^\/+(?:api\/media|generated)\//, "");
    const privateRoot = path.resolve(process.cwd(), "data", "private_media");
    const legacyRoot = path.resolve(process.cwd(), "public", "generated");
    const privCandidate = path.resolve(privateRoot, cleanSub);
    const legCandidate = path.resolve(legacyRoot, cleanSub);
    const absPath =
      privCandidate.startsWith(privateRoot + path.sep) && fs.existsSync(privCandidate)
        ? privCandidate
        : legCandidate.startsWith(legacyRoot + path.sep) && fs.existsSync(legCandidate)
          ? legCandidate
          : null;
    if (!absPath) {
      return { assetHash: null, assetId: cleanSub, exists: false };
    }
    try {
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { assetHash: null, assetId: cleanSub, exists: false };
      }
      const buf = fs.readFileSync(absPath);
      const hash = crypto.createHash("sha256").update(buf).digest("hex");
      return { assetHash: hash, assetId: cleanSub, exists: true };
    } catch {
      return { assetHash: null, assetId: cleanSub, exists: false };
    }
  }
  // External URL: deterministic identity over canonical URL string
  const hash = crypto.createHash("sha256").update(`external:${trimmed}`).digest("hex");
  return { assetHash: hash, assetId: trimmed, exists: true };
}
