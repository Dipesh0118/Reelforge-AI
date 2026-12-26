import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import {
  executeGeminiWithKeyFailover,
  getCachedGeminiOutput,
  getGeminiApiKeys,
  getGeminiDiagnostics,
  getGeminiKeyUsageAudit,
  updateGeminiCache,
} from "@/lib/gemini-cache";
import { readDb } from "@/lib/storage";

export async function GET(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  return NextResponse.json({
    ok: true,
    configuredKeys: getGeminiApiKeys().map((k) => ({ slot: k.slot, masked: k.masked })),
    keyUsageToday: getGeminiKeyUsageAudit(),
    diagnostics: getGeminiDiagnostics(),
  });
}

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  let prompt = "Give 3 scroll-stopping 2-second Reels hooks for AI tools.";
  let model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";

  try {
    const body = (await req.json()) as { prompt?: string; model?: string };
    if (body.prompt?.trim()) prompt = body.prompt.trim();
    if (body.model?.trim()) model = body.model.trim();
  } catch {
    // use defaults if body malformed
  }

  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    return NextResponse.json({
      ok: false,
      fallbackUsed: true,
      model,
      text: buildLocalHookFallback(prompt),
      note: "GEMINI_API_KEY missing — generated with RL Hook Engine.",
    });
  }

  const cachedTest = getCachedGeminiOutput<{ text: string; usageMetadata?: unknown }>("gemini_test", {
    prompt: prompt.toLowerCase().trim(),
    model,
  });
  if (cachedTest.hit && cachedTest.entry?.output?.text) {
    return NextResponse.json({
      ok: true,
      fallbackUsed: false,
      cacheHit: true,
      status: 200,
      model,
      text: cachedTest.entry.output.text,
      usageMetadata: cachedTest.entry.output.usageMetadata || null,
    });
  }

  try {
    const endpointUrl = `${getEnvUrl("GEMINI_API_BASE_URL")}/${model}:generateContent`;
    const execRes = await executeGeminiWithKeyFailover({
      url: endpointUrl,
      model,
      source: "api/gemini-test",
      timeoutMs: 9000,
      body: {
        contents: [{ parts: [{ text: prompt }] }],
      },
    });

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = execRes.rawText ? JSON.parse(execRes.rawText) : null;
    } catch {
      parsed = null;
    }

    const candidates = parsed?.candidates as
      | Array<{ content?: { parts?: Array<{ text?: string }> } }>
      | undefined;
    const answerText = candidates?.[0]?.content?.parts
      ?.map((p) => p.text)
      .filter(Boolean)
      .join("\n");

    if (execRes.ok && answerText) {
      updateGeminiCache({
        kind: "gemini_test",
        keyPayload: { prompt: prompt.toLowerCase().trim(), model },
        queryText: prompt,
        output: { text: answerText, usageMetadata: parsed?.usageMetadata || null },
        model,
      });
      return NextResponse.json({
        ok: true,
        fallbackUsed: false,
        cacheHit: false,
        status: execRes.status,
        usedKeySlot: execRes.usedKeySlot,
        usedKeyMasked: execRes.usedKeyMasked,
        attempts: execRes.attempts,
        model,
        text: answerText,
        usageMetadata: parsed?.usageMetadata || null,
        keyUsageToday: getGeminiKeyUsageAudit(),
      });
    }

    return NextResponse.json({
      ok: false,
      fallbackUsed: true,
      status: execRes.status,
      usedKeySlot: execRes.usedKeySlot,
      usedKeyMasked: execRes.usedKeyMasked,
      attempts: execRes.attempts,
      model,
      text: buildLocalHookFallback(prompt),
      note: `Gemini returned HTTP ${execRes.status} across ${execRes.attempts.length} key(s) — served RL Hook Engine fallback.`,
      diagnostics: getGeminiDiagnostics(),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Network timeout";
    return NextResponse.json({
      ok: false,
      fallbackUsed: true,
      model,
      text: buildLocalHookFallback(prompt),
      note: `Gemini unreachable (${reason}) — served RL Hook Engine fallback.`,
    });
  }
}

function buildLocalHookFallback(prompt: string): string {
  const db = readDb();
  const topRules = db.memory.rules.slice(0, 2).map((r) => r.ruleText).join(" | ");
  const topic = prompt.slice(0, 70);
  return [
    `[RL Hook Engine — Offline Fallback for: "${topic}"]`,
    "",
    `1. "Stop using AI like a search bar—watch this 3-second workflow instead."`,
    `2. "Most people waste 90% of their tokens doing this one mistake..."`,
    `3. "I tested this hidden automation for 7 days—here is the exact result."`,
    topRules ? `\nApplied Memory Rules: ${topRules}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
