import { NextRequest, NextResponse } from "next/server";
import { requireAuth, revokeSessionToken, SESSION_COOKIE_NAME, signSessionToken } from "@/lib/auth";

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response || !clientId) {
    return response || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const prevCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  revokeSessionToken(prevCookie);

  const rotatedCookie = signSessionToken(clientId);
  const res = NextResponse.json({
    rotated: true,
    previousRevoked: Boolean(prevCookie),
    clientId,
    rotatedAt: new Date().toISOString(),
  });
  res.cookies.set(SESSION_COOKIE_NAME, rotatedCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https",
    path: "/",
    maxAge: 7 * 24 * 60 * 60,
  });
  return res;
}
