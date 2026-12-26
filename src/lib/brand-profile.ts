import fs from "fs";
import path from "path";
import { getEnvVar } from "@/lib/env-loader";
import type { BrandProfile, EnvBrandingConfig } from "@/types/studio";

const BRAND_FILE = path.join(process.cwd(), "data", "brand-profile.json");

export const DEFAULT_BRAND_PROFILE: BrandProfile = {
  accountName: "ReelForge Studio",
  primaryColor: "#0f172a",
  secondaryColor: "#38bdf8",
  accentColor: "#facc15",
  preferredCaptionStyle: "bold_highlighter",
  preferredVoiceMood: "energetic",
  preferredVoiceSpeed: 1.0,
  musicEnabled: true,
  preferredMusicMood: "suspense_electronic",
  transitionStyle: "whip_cut",
  endingCtaStyle: "question",
  endingStrategy: "branded_card",
  safeAreaTopPx: 140,
  safeAreaBottomPx: 250,
  updatedAt: new Date().toISOString(),
};

export function readBrandProfile(): BrandProfile {
  try {
    if (!fs.existsSync(BRAND_FILE)) return DEFAULT_BRAND_PROFILE;
    const raw = JSON.parse(fs.readFileSync(BRAND_FILE, "utf-8")) as Partial<BrandProfile>;
    return { ...DEFAULT_BRAND_PROFILE, ...raw };
  } catch {
    return DEFAULT_BRAND_PROFILE;
  }
}

export function readEnvBranding(): EnvBrandingConfig {
  const rawCopy = (getEnvVar("BRAND_COPYRIGHT_NAME") || "ReelForge Studio").trim();
  const copyrightName = rawCopy.startsWith("©") ? rawCopy : `© ${rawCopy}`;
  const rawIg = (getEnvVar("BRAND_INSTAGRAM_HANDLE") || "@reelforge.ai").trim();
  const instagramHandle = rawIg ? (rawIg.startsWith("@") ? rawIg : `@${rawIg}`) : "@reelforge.ai";
  const rawSwitch = (getEnvVar("ENABLE_FORCED_OUTRO") ?? "true").trim().toLowerCase();
  const forcedOutroEnabled = !["false", "0", "no", "off"].includes(rawSwitch);
  return {
    copyrightName,
    instagramHandle,
    forcedOutroEnabled,
    outroDurationSec: forcedOutroEnabled ? 2.4 : 0,
  };
}

export function writeBrandProfile(patch: Partial<BrandProfile>): BrandProfile {
  const current = readBrandProfile();
  const next: BrandProfile = {
    ...current,
    ...patch,
    preferredVoiceSpeed: Math.max(0.85, Math.min(1.25, Number(patch.preferredVoiceSpeed ?? current.preferredVoiceSpeed) || 1.0)),
    safeAreaTopPx: Math.max(90, Math.min(240, Number(patch.safeAreaTopPx ?? current.safeAreaTopPx) || 140)),
    safeAreaBottomPx: Math.max(160, Math.min(340, Number(patch.safeAreaBottomPx ?? current.safeAreaBottomPx) || 250)),
    updatedAt: new Date().toISOString(),
  };
  const dir = path.dirname(BRAND_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${BRAND_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
  fs.renameSync(tmp, BRAND_FILE);
  return next;
}
