import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { checkIntelligenceHealth } from "@/lib/intelligence-client";
import { listRecentJobs } from "@/lib/job-manager";
import { getResourceSnapshot } from "@/lib/resource-scheduler";

export async function GET(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  const health = await checkIntelligenceHealth();
  const recentJobs = listRecentJobs(6);
  return NextResponse.json({
    mlHealth: health,
    recentJobs,
    resources: getResourceSnapshot(),
  });
}
