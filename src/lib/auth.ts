import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { getEnvVar } from "@/lib/env-loader";

export const SESSION_COOKIE_NAME = "rf_studio_session";
const AUTH_CLIENTS_PATH = path.join(process.cwd(), "data", "auth-clients.json");
const REVOKED_SESSIONS_PATH = path.join(process.cwd(), "data", "revoked-sessions.json");
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;

function readRevokedJtis(): Record<string, number> {
  try {
    if (!fs.existsSync(REVOKED_SESSIONS_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(REVOKED_SESSIONS_PATH, "utf-8")) as Record<string, number>;
    const nowSec = Math.floor(Date.now() / 1000);
    const live: Record<string, number> = {};
    for (const [k, exp] of Object.entries(parsed)) {
      if (typeof exp === "number" && exp >= nowSec) live[k] = exp;
    }
    return live;
  } catch {
    return {};
  }
}

export function revokeSessionToken(token: string | undefined): void {
  if (!token || !token.includes(".")) return;
  const [payload] = token.split(".");
  if (!payload) return;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { jti?: string; exp?: number };
    if (!parsed.jti || !parsed.exp) return;
    const map = readRevokedJtis();
    map[parsed.jti] = parsed.exp;
    const dir = path.dirname(REVOKED_SESSIONS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${REVOKED_SESSIONS_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), "utf-8");
    fs.renameSync(tmp, REVOKED_SESSIONS_PATH);
  } catch {
    // ignore malformed token
  }
}

interface StoredClient {
  clientId: string;
  tokenHash: string;
  role?: string;
  active: boolean;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

function readRegisteredClients(): StoredClient[] {
  try {
    if (!fs.existsSync(AUTH_CLIENTS_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(AUTH_CLIENTS_PATH, "utf-8")) as {
      clients?: StoredClient[];
    };
    return Array.isArray(parsed.clients) ? parsed.clients : [];
  } catch {
    return [];
  }
}

function getAuthSecret(): string {
  return (getEnvVar("STUDIO_AUTH_SECRET") || "").trim();
}

/**
 * Verifies clientId + clientToken against registered hashed credentials (data/auth-clients.json)
 * and env-provisioned client credentials. Fails closed if empty or unregistered.
 */
export function verifyClientCredentials(clientIdRaw: string, clientTokenRaw: string): boolean {
  const clientId = (clientIdRaw || "").trim();
  const clientToken = (clientTokenRaw || "").trim();
  if (!clientId || !clientToken) return false;

  const candidateHash = sha256Hex(clientToken);
  const clients = readRegisteredClients();
  const matched = clients.find((c) => c.active && c.clientId === clientId);
  if (matched && safeEqualHex(candidateHash, matched.tokenHash)) {
    return true;
  }

  const envClientId = (getEnvVar("STUDIO_CLIENT_ID") || "").trim();
  const envClientToken = (getEnvVar("STUDIO_CLIENT_TOKEN") || "").trim();
  if (envClientId && envClientToken && clientId === envClientId) {
    return safeEqualHex(candidateHash, sha256Hex(envClientToken));
  }

  return false;
}

export function signSessionToken(clientId: string): string {
  const secret = getAuthSecret();
  if (!secret) {
    throw new Error("STUDIO_AUTH_SECRET is not configured in environment.");
  }
  const payload = Buffer.from(
    JSON.stringify({
      sub: clientId,
      jti: crypto.randomBytes(12).toString("hex"),
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined): { valid: boolean; clientId?: string } {
  const secret = getAuthSecret();
  if (!secret || !token || !token.includes(".")) {
    return { valid: false };
  }
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return { valid: false };
  const expectedSig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (!safeEqualHex(sig, expectedSig)) {
    return { valid: false };
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: string;
      jti?: string;
      exp?: number;
    };
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return { valid: false };
    }
    if (parsed.jti) {
      const revoked = readRevokedJtis();
      if (revoked[parsed.jti]) {
        return { valid: false };
      }
    }
    return { valid: true, clientId: parsed.sub };
  } catch {
    return { valid: false };
  }
}

export function authenticateRequest(req: NextRequest): {
  authenticated: boolean;
  clientId?: string;
  reason?: string;
  viaCookie?: boolean;
} {
  const headerClientId = req.headers.get("x-client-id") || "";
  const headerClientToken = req.headers.get("x-client-token") || "";
  const authHeader = req.headers.get("authorization") || "";

  // Explicit client header path takes precedence when supplied
  if (headerClientId || headerClientToken) {
    if (verifyClientCredentials(headerClientId, headerClientToken)) {
      return { authenticated: true, clientId: headerClientId.trim() };
    }
    return { authenticated: false, reason: "Invalid X-Client-Id or X-Client-Token." };
  }

  if (authHeader.startsWith("Bearer ")) {
    const raw = authHeader.slice(7).trim();
    const colonIdx = raw.indexOf(":");
    if (colonIdx > 0) {
      const cid = raw.slice(0, colonIdx);
      const ctok = raw.slice(colonIdx + 1);
      if (verifyClientCredentials(cid, ctok)) {
        return { authenticated: true, clientId: cid };
      }
    }
    return { authenticated: false, reason: "Invalid Bearer client credentials." };
  }

  const cookieVal = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = verifySessionToken(cookieVal);
  if (session.valid && session.clientId) {
    return { authenticated: true, clientId: session.clientId, viaCookie: true };
  }

  return { authenticated: false, reason: "Authentication required (missing client credentials or session)." };
}

/**
 * CSRF protection for cookie-authenticated state-changing requests (POST/PUT/PATCH/DELETE).
 * Skips header-authenticated API clients; blocks cross-site browser origins cleanly.
 */
export function assertSameOriginIfCookieAuth(req: NextRequest): NextResponse | null {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }
  const hasExplicitCreds =
    Boolean(req.headers.get("x-client-id") || req.headers.get("x-client-token")) ||
    (req.headers.get("authorization") || "").startsWith("Bearer ");
  if (hasExplicitCreds) {
    return null;
  }

  const secFetchSite = (req.headers.get("sec-fetch-site") || "").toLowerCase();
  if (secFetchSite === "cross-site") {
    return NextResponse.json(
      { error: "CSRF validation failed: cross-site state mutation blocked." },
      { status: 403 }
    );
  }

  const expectedHost = (req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host || "").toLowerCase();
  const originHeader = req.headers.get("origin");
  const refererHeader = req.headers.get("referer");
  const checkHeader = originHeader || refererHeader;
  if (checkHeader && expectedHost) {
    try {
      const parsed = new URL(checkHeader);
      if (parsed.host.toLowerCase() !== expectedHost) {
        return NextResponse.json(
          { error: `CSRF validation failed: origin ${parsed.host} does not match host ${expectedHost}.` },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json({ error: "Invalid Origin header." }, { status: 403 });
    }
  }
  return null;
}

/**
 * Fail-closed guard for all operational Next.js API routes.
 * Returns a 401/403 NextResponse if unauthenticated or cross-site CSRF, or null when authorized.
 */
export function requireAuth(req: NextRequest): { response: NextResponse | null; clientId?: string } {
  const csrfRes = assertSameOriginIfCookieAuth(req);
  if (csrfRes) {
    return { response: csrfRes };
  }
  const auth = authenticateRequest(req);
  if (!auth.authenticated) {
    return {
      response: NextResponse.json(
        { error: auth.reason || "Unauthorized" },
        { status: 401 }
      ),
    };
  }
  return { response: null, clientId: auth.clientId };
}

const rateBuckets = new Map<string, number[]>();

/**
 * Lightweight sliding-window rate limiter per clientId & bucket.
 */
export function checkRateLimit(
  clientId: string | undefined,
  bucket: string,
  maxRequests = 40,
  windowMs = 60_000
): NextResponse | null {
  const key = `${clientId || "anon"}:${bucket}`;
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxRequests) {
    return NextResponse.json(
      { error: `Rate limit exceeded for ${bucket}. Try again shortly.` },
      { status: 429 }
    );
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  return null;
}
