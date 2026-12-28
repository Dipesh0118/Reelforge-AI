import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, requireAuth } from "@/lib/auth";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import type { ReferenceImage, ReferenceMapping } from "@/types/studio";

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;

  const limited = checkRateLimit(clientId, "reference_ingest", 30, 60_000);
  if (limited) return limited;

  try {
    const body = (await req.json()) as {
      id?: string;
      name?: string;
      sourceType?: "URL" | "UPLOAD";
      sourceUrl?: string;
      dataUrl?: string;
      mimeType?: string;
      role?: ReferenceImage["role"];
      mapping?: ReferenceMapping;
    };

    const refId = (body.id || `ref_${crypto.randomBytes(4).toString("hex")}`).replace(/[^a-zA-Z0-9_-]/g, "");
    const sourceType: "URL" | "UPLOAD" = body.sourceType === "URL" || body.sourceUrl ? "URL" : "UPLOAD";

    if (sourceType === "URL") {
      const u = (body.sourceUrl || "").trim();
      if (!u.startsWith("http://") && !u.startsWith("https://")) {
        return NextResponse.json({
          reference: {
            id: refId,
            name: body.name || u || "URL Reference",
            dataUrl: "",
            mimeType: "image/jpeg",
            role: body.role || "subject",
            sourceType: "URL",
            sourceUrl: u,
            mapping: body.mapping || { sceneIds: [], mode: "AUTO" },
            processingStatus: "NOT_READABLE",
            failureReason: "Only http:// and https:// image URLs are allowed.",
          } satisfies ReferenceImage,
        });
      }
    }

    const mlBase = getEnvUrl("VIDEO_INTELLIGENCE_API_URL");
    const mlToken = (getEnvVar("VIDEO_INTELLIGENCE_API_TOKEN") || "").trim();
    const mlClientId = (getEnvVar("STUDIO_CLIENT_ID") || "reelforge-nextjs-studio").trim();
    const mlClientToken = (getEnvVar("STUDIO_CLIENT_TOKEN") || "").trim();

    if (mlBase && mlToken) {
      try {
        const res = await fetch(`${mlBase.replace(/\/+$/, "")}/api/v1/references/ingest`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Intelligence-Token": mlToken,
            "X-Client-Id": mlClientId,
            ...(mlClientToken ? { "X-Client-Token": mlClientToken } : {}),
          },
          body: JSON.stringify({
            ref_id: refId,
            source_type: sourceType,
            source_url: body.sourceUrl,
            data_url: body.dataUrl,
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) {
          const pyRes = (await res.json()) as Partial<ReferenceImage>;
          const ref: ReferenceImage = {
            id: refId,
            name: body.name || body.sourceUrl?.split("/").pop()?.split("?")[0] || "Reference",
            dataUrl: pyRes.normalizedAssetUrl || body.dataUrl || "",
            mimeType: body.mimeType || "image/jpeg",
            role: body.role || "subject",
            sourceType,
            sourceUrl: body.sourceUrl,
            originalFileName: body.name,
            mapping: body.mapping || { sceneIds: [], mode: "AUTO" },
            ...pyRes,
          };
          return NextResponse.json({ reference: ref });
        }
      } catch {
        // fall through to safe fallback below
      }
    }

    // Safe local fallback when Python ML ingestion service is offline
    if (sourceType === "UPLOAD" && body.dataUrl?.startsWith("data:image/")) {
      const ref: ReferenceImage = {
        id: refId,
        name: body.name || "Uploaded Reference",
        dataUrl: body.dataUrl,
        mimeType: body.mimeType || "image/jpeg",
        role: body.role || "subject",
        sourceType: "UPLOAD",
        originalFileName: body.name,
        mapping: body.mapping || { sceneIds: [], mode: "AUTO" },
        processingStatus: "READY",
        validationResult: {
          accessible: true,
          validFormat: true,
          validDimensions: true,
          normalized: false,
          relevant: false,
          evaluationApproved: false,
        },
      };
      return NextResponse.json({ reference: ref });
    }

    return NextResponse.json({
      reference: {
        id: refId,
        name: body.name || body.sourceUrl || "Reference",
        dataUrl: "",
        mimeType: "image/jpeg",
        role: body.role || "subject",
        sourceType,
        sourceUrl: body.sourceUrl,
        mapping: body.mapping || { sceneIds: [], mode: "AUTO" },
        processingStatus: "NOT_READABLE",
        failureReason: "Reference ingestion service offline; remote URL ignored safely.",
      } satisfies ReferenceImage,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Reference ingestion failed" },
      { status: 500 }
    );
  }
}
