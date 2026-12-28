import { NextRequest, NextResponse } from "next/server";
import { logApiExchange } from "@/lib/api-logger";

export function middleware(req: NextRequest) {
  logApiExchange({
    provider: "nextjs_api",
    method: req.method,
    url: req.nextUrl.pathname,
    statusCode: 200,
    elapsedMs: 0,
    reqSummary: req.nextUrl.search || "-",
    resSummary: "dispatched",
  });
  return NextResponse.next();
}

export const config = {
  matcher: ["/api/:path*"],
};
