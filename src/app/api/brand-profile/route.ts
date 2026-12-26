import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { readBrandProfile, readEnvBranding, writeBrandProfile } from "@/lib/brand-profile";
import type { BrandProfile } from "@/types/studio";

export async function GET(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  return NextResponse.json({
    brandProfile: readBrandProfile(),
    envBranding: readEnvBranding(),
  });
}

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as Partial<BrandProfile>;
    const updated = writeBrandProfile(body);
    return NextResponse.json({
      brandProfile: updated,
      envBranding: readEnvBranding(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save brand profile" },
      { status: 500 }
    );
  }
}
