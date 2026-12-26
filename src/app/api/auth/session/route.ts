import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest } from "@/lib/auth";

export async function GET(req: NextRequest) {
  const auth = authenticateRequest(req);
  return NextResponse.json({
    authenticated: auth.authenticated,
    clientId: auth.clientId || null,
  });
}
