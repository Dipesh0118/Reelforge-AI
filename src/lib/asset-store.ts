import fs from "fs";
import path from "path";
import { decodeJsonB64, encodeJsonB64, runSqlExec, runSqlQuery, sqlEscape } from "@/lib/sqlite-db";
import type { AssetRecord } from "@/types/intelligence";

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
  if (!urlOrPath.startsWith("/generated/")) return undefined;

  const cleanRel = urlOrPath.split("?")[0].replace(/^\/+/, "");
  const absPath = path.join(process.cwd(), "public", cleanRel);
  try {
    if (!fs.existsSync(absPath)) return undefined;
    const buf = fs.readFileSync(absPath);
    if (buf.length > 2_500_000) return undefined;
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}
