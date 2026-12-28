/**
 * Common human-readable, secret-redacted external API request/response logger.
 */

const SECRET_TOKEN_RE =
  /(sk-proj-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{12,}|AQ\.Ab8RN[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]+)/g;

export function redactApiSecrets(text: string): string {
  if (!text) return "";
  return text
    .replace(SECRET_TOKEN_RE, "[REDACTED]")
    .replace(/((?:key|api_key|apikey|token|access_token)=)([^&\s]+)/gi, "$1[REDACTED]");
}

export function logApiExchange(params: {
  provider: string;
  method: string;
  url: string;
  statusCode: number | null;
  elapsedMs: number;
  reqSummary?: string;
  resSummary?: string;
}): void {
  const safeUrl = redactApiSecrets(params.url.split("?")[0]);
  const reqTxt = redactApiSecrets((params.reqSummary || "-").replace(/\s+/g, " ")).slice(0, 160);
  const resTxt = redactApiSecrets((params.resSummary || "-").replace(/\s+/g, " ")).slice(0, 220);
  const statusLbl = params.statusCode !== null ? String(params.statusCode) : "ERR";
  console.info(
    `[API] ${params.provider.toUpperCase()} | ${params.method.toUpperCase()} ${safeUrl} -> ${statusLbl} (${params.elapsedMs}ms) | req: ${reqTxt} | res: ${resTxt}`
  );
}

/**
 * Drop-in fetch wrapper that logs all internal/external API requests & responses
 * via the common secret-redacted logger without consuming the caller's response stream.
 */
export async function loggedFetch(
  provider: string,
  url: string,
  init?: RequestInit,
  reqSummary?: string
): Promise<Response> {
  const method = (init?.method || "GET").toUpperCase();
  const t0 = Date.now();
  try {
    const res = await fetch(url, init);
    const elapsedMs = Date.now() - t0;
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    let resSummary = ctype || "ok";
    if (ctype.includes("json") || ctype.includes("text")) {
      try {
        const preview = await res.clone().text();
        resSummary = preview || `empty (${res.status})`;
      } catch {
        resSummary = `status=${res.status}`;
      }
    }
    logApiExchange({
      provider,
      method,
      url,
      statusCode: res.status,
      elapsedMs,
      reqSummary: reqSummary || (typeof init?.body === "string" ? init.body.slice(0, 140) : "-"),
      resSummary,
    });
    return res;
  } catch (err) {
    const elapsedMs = Date.now() - t0;
    logApiExchange({
      provider,
      method,
      url,
      statusCode: null,
      elapsedMs,
      reqSummary: reqSummary || "-",
      resSummary: `error=${err instanceof Error ? err.message : "network_error"}`,
    });
    throw err;
  }
}
