import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import {
  getCachedGeminiOutput,
  searchGeminiCache,
  updateGeminiCache,
  type GeminiCacheKind,
} from "@/lib/gemini-cache";

const VALID_KINDS = new Set<GeminiCacheKind>([
  "generate",
  "keywords",
  "script_classify",
  "script_heal",
  "suggest_ideas",
  "director_chat",
  "patch",
  "gemini_test",
]);

/**
 * Fast cache search & inspection endpoint:
 * - GET /api/cache?q=internet+shut+down&kind=keywords&limit=10
 * - GET /api/cache?kind=suggest_ideas&key=creators|instagram_reels
 */
export async function GET(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  try {
    const q = req.nextUrl.searchParams.get("q") || "";
    const kindRaw = req.nextUrl.searchParams.get("kind") || "";
    const keyRaw = req.nextUrl.searchParams.get("key") || "";
    const limit = Math.max(1, Math.min(50, Number(req.nextUrl.searchParams.get("limit") || 20)));

    const kind = VALID_KINDS.has(kindRaw as GeminiCacheKind) ? (kindRaw as GeminiCacheKind) : undefined;

    if (kind && keyRaw) {
      const exact = getCachedGeminiOutput(kind, keyRaw);
      return NextResponse.json({
        hit: exact.hit,
        hash: exact.hash,
        entry: exact.entry || null,
      });
    }

    const searchRes = searchGeminiCache(q, kind, limit);
    return NextResponse.json({
      total: searchRes.total,
      count: searchRes.results.length,
      results: searchRes.results,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Cache lookup failed" },
      { status: 500 }
    );
  }
}

/**
 * Update/upsert Gemini API output into unified disk+memory cache so future calls reuse it at 0 tokens.
 */
export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      kind?: GeminiCacheKind;
      keyPayload?: unknown;
      queryText?: string;
      output?: unknown;
      model?: string;
      promptTokens?: number;
      outputTokens?: number;
    };

    if (!body.kind || !VALID_KINDS.has(body.kind)) {
      return NextResponse.json({ error: "Valid cache kind is required." }, { status: 400 });
    }
    if (body.keyPayload === undefined || body.output === undefined) {
      return NextResponse.json({ error: "keyPayload and output are required." }, { status: 400 });
    }

    const saved = updateGeminiCache({
      kind: body.kind,
      keyPayload: body.keyPayload,
      queryText: body.queryText || (typeof body.keyPayload === "string" ? body.keyPayload : JSON.stringify(body.keyPayload)),
      output: body.output,
      model: body.model,
      promptTokens: body.promptTokens,
      outputTokens: body.outputTokens,
    });

    return NextResponse.json({
      ok: true,
      hash: saved.hash,
      entry: saved.entry,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update cache" },
      { status: 500 }
    );
  }
}
