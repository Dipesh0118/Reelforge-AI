import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE_NAME, signSessionToken, verifyClientCredentials } from "@/lib/auth";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { clientId?: string; clientToken?: string };
    const clientId = (body.clientId || "").trim();
    const clientToken = (body.clientToken || "").trim();

    if (!verifyClientCredentials(clientId, clientToken)) {
      return NextResponse.json(
        { error: "Invalid Client ID or Client Token." },
        { status: 401 }
      );
    }

    const sessionToken = signSessionToken(clientId);
    const res = NextResponse.json({
      authenticated: true,
      clientId,
    });
    res.cookies.set(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https",
      path: "/",
      maxAge: 7 * 24 * 60 * 60,
    });
    return res;
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Authentication failed." },
      { status: 500 }
    );
  }
}
