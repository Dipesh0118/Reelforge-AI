import fs from "fs";
import path from "path";
import { isOwnerAuthorized } from "@/lib/storage";
import type { FramePin, VideoProject } from "@/types/studio";

export interface SceneAuditEntry {
  index: number;
  beatType: string;
  headlineText: string;
  searchKeywords?: string;
  visualPrompt: string;
  imageSource: string;
  imageUrl?: string | null;
  sceneImagesCount?: number;
  sceneImages?: Array<{
    url: string;
    keywords: string;
    source: string;
    attribution?: { photographerName: string; photographerUrl: string; sourceName: string };
  }>;
  imageBytes?: number;
  audioUrl?: string | null;
  durationSec: number;
}

export interface ChatFixAuditEntry {
  timestamp: string;
  userMessage: string;
  pins: Array<{ number: number; sceneIndex: number; timestampSec: number; x: number; y: number }>;
  directorReply: string;
  learnedRulesAdded: string[];
}

export interface VideoAuditRecord {
  projectId: string;
  ownerClientId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  providerNote: string;
  scriptMode: string;
  archetype: string;
  voiceMood: string;
  voiceName: string;
  voiceSpeed: number;
  captionStyle: string;
  totalDurationSec: number;
  targetDurationSec?: number;
  appliedRulesCount: number;
  tokenMetrics: VideoProject["tokenMetrics"];
  scenes: SceneAuditEntry[];
  fixesApplied: ChatFixAuditEntry[];
}

export interface AuditIndexEntry {
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  fixCount: number;
}

const DATA_DIR = path.join(process.cwd(), "data");
const LEGACY_AUDIT_PATH = path.join(DATA_DIR, "audit-log.json");
const AUDITS_DIR = path.join(DATA_DIR, "audits");
const AUDITS_INDEX_PATH = path.join(AUDITS_DIR, "index.json");

const MAX_AUDIT_VIDEOS = 20;
const MAX_TOTAL_AUDIT_BYTES = 450 * 1024; // 450KB cap across all audit files

function ensureAuditsDir() {
  if (!fs.existsSync(AUDITS_DIR)) {
    fs.mkdirSync(AUDITS_DIR, { recursive: true });
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "");
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmp, filePath);
}

function getLocalVisualBytes(imageUrl?: string | null): number | undefined {
  if (!imageUrl) return undefined;
  const clean = imageUrl.split("?")[0];
  let cleanName = "";
  if (clean.startsWith("/api/media/visuals/")) {
    cleanName = clean.replace("/api/media/visuals/", "");
  } else if (clean.startsWith("/generated/visuals/")) {
    cleanName = clean.replace("/generated/visuals/", "");
  } else {
    return undefined;
  }
  const privPath = path.join(process.cwd(), "data", "private_media", "visuals", cleanName);
  const pubPath = path.join(process.cwd(), "public", "generated", "visuals", cleanName);
  const fullPath = fs.existsSync(privPath) ? privPath : pubPath;
  try {
    return fs.existsSync(fullPath) ? fs.statSync(fullPath).size : undefined;
  } catch {
    return undefined;
  }
}

function readIndex(): AuditIndexEntry[] {
  ensureAuditsDir();
  if (!fs.existsSync(AUDITS_INDEX_PATH)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(AUDITS_INDEX_PATH, "utf-8"));
    return Array.isArray(parsed) ? (parsed as AuditIndexEntry[]) : [];
  } catch {
    return [];
  }
}

function pruneOldAudits(entries: AuditIndexEntry[]): AuditIndexEntry[] {
  let kept = entries.slice(0, MAX_AUDIT_VIDEOS);
  const removed = entries.slice(MAX_AUDIT_VIDEOS);
  for (const r of removed) {
    const f = path.join(AUDITS_DIR, `${sanitizeId(r.projectId)}.json`);
    if (fs.existsSync(f)) {
      try {
        fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
  }

  // Also enforce total folder byte cap by dropping oldest entries if exceeded
  const calcTotalBytes = (list: AuditIndexEntry[]) =>
    list.reduce((sum, item) => {
      const f = path.join(AUDITS_DIR, `${sanitizeId(item.projectId)}.json`);
      try {
        return sum + (fs.existsSync(f) ? fs.statSync(f).size : 0);
      } catch {
        return sum;
      }
    }, 0);

  while (kept.length > 1 && calcTotalBytes(kept) > MAX_TOTAL_AUDIT_BYTES) {
    const oldest = kept.pop();
    if (oldest) {
      const f = path.join(AUDITS_DIR, `${sanitizeId(oldest.projectId)}.json`);
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {
          // ignore
        }
      }
    }
  }

  return kept;
}

function migrateLegacyAuditIfNeeded(): void {
  if (!fs.existsSync(LEGACY_AUDIT_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(LEGACY_AUDIT_PATH, "utf-8"));
    if (Array.isArray(raw)) {
      ensureAuditsDir();
      const index: AuditIndexEntry[] = [];
      for (const item of raw.slice(0, MAX_AUDIT_VIDEOS)) {
        if (!item?.projectId) continue;
        const normalized: VideoAuditRecord = {
          ...item,
          fixesApplied: Array.isArray(item.fixesApplied)
            ? item.fixesApplied.map((fx: string | ChatFixAuditEntry) =>
                typeof fx === "string"
                  ? {
                      timestamp: item.updatedAt || new Date().toISOString(),
                      userMessage: fx,
                      pins: [],
                      directorReply: fx,
                      learnedRulesAdded: [],
                    }
                  : fx
              )
            : [],
        };
        atomicWriteJson(
          path.join(AUDITS_DIR, `${sanitizeId(normalized.projectId)}.json`),
          normalized
        );
        index.push({
          projectId: normalized.projectId,
          title: normalized.title,
          createdAt: normalized.createdAt,
          updatedAt: normalized.updatedAt,
          fixCount: normalized.fixesApplied.length,
        });
      }
      atomicWriteJson(AUDITS_INDEX_PATH, pruneOldAudits(index));
    }
    fs.unlinkSync(LEGACY_AUDIT_PATH);
  } catch {
    // ignore corrupt legacy audit
  }
}

export function readAuditByProjectId(projectId: string, ownerClientId?: string): VideoAuditRecord | null {
  ensureAuditsDir();
  migrateLegacyAuditIfNeeded();
  const file = path.join(AUDITS_DIR, `${sanitizeId(projectId)}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(file, "utf-8")) as VideoAuditRecord;
    if (!isOwnerAuthorized(rec.ownerClientId, ownerClientId)) return null;
    return rec;
  } catch {
    return null;
  }
}

export function readAuditLog(ownerClientId?: string): VideoAuditRecord[] {
  ensureAuditsDir();
  migrateLegacyAuditIfNeeded();
  const index = readIndex();
  const records: VideoAuditRecord[] = [];
  for (const entry of index) {
    const rec = readAuditByProjectId(entry.projectId, ownerClientId);
    if (rec) records.push(rec);
  }
  return records;
}

export function recordGenerationAudit(params: {
  project: VideoProject;
  providerNote: string;
  imageSources?: Record<string, string>;
}): VideoAuditRecord {
  ensureAuditsDir();
  migrateLegacyAuditIfNeeded();

  const { project, providerNote, imageSources = {} } = params;
  const existing = readAuditByProjectId(project.id);

  const entry: VideoAuditRecord = {
    projectId: project.id,
    ownerClientId: project.ownerClientId,
    title: project.title,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    providerNote,
    scriptMode: project.scriptMode || "auto_expand",
    archetype: project.archetype,
    voiceMood: project.voiceover.mood,
    voiceName: project.voiceover.voiceName,
    voiceSpeed: project.voiceover.speed,
    captionStyle: project.captionStyle,
    totalDurationSec: project.totalDurationSec,
    targetDurationSec: project.targetDurationSec,
    appliedRulesCount: project.appliedRuleIds.length,
    tokenMetrics: project.tokenMetrics,
    scenes: project.scenes.map((s) => ({
      index: s.index,
      beatType: s.beatType,
      headlineText: s.headlineText,
      searchKeywords: s.searchKeywords,
      visualPrompt: s.visualPrompt.slice(0, 160),
      imageSource:
        imageSources[s.id] ||
        (s.referenceImageId
          ? "user_reference"
          : s.generatedImageUrl
            ? "web_or_ai_visual"
            : "gradient_fallback"),
      imageUrl: s.generatedImageUrl,
      sceneImagesCount: s.sceneImages?.length || (s.generatedImageUrl ? 1 : 0),
      sceneImages: s.sceneImages,
      imageBytes: getLocalVisualBytes(s.generatedImageUrl),
      audioUrl: s.audioUrl,
      durationSec: s.durationSec,
    })),
    fixesApplied: existing?.fixesApplied || [],
  };

  atomicWriteJson(path.join(AUDITS_DIR, `${sanitizeId(project.id)}.json`), entry);

  const index = readIndex().filter((i) => i.projectId !== project.id);
  const nextIndex = pruneOldAudits([
    {
      projectId: entry.projectId,
      title: entry.title,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      fixCount: entry.fixesApplied.length,
    },
    ...index,
  ]);
  atomicWriteJson(AUDITS_INDEX_PATH, nextIndex);

  return entry;
}

export function appendAuditFix(params: {
  projectId: string;
  userMessage: string;
  pins: FramePin[];
  directorReply: string;
  learnedRulesAdded: string[];
  updatedProject: VideoProject;
  refreshedImageSources?: Record<string, string>;
}): void {
  ensureAuditsDir();
  migrateLegacyAuditIfNeeded();

  const {
    projectId,
    userMessage,
    pins,
    directorReply,
    learnedRulesAdded,
    updatedProject,
    refreshedImageSources = {},
  } = params;

  let record = readAuditByProjectId(projectId);
  if (!record) {
    record = recordGenerationAudit({
      project: updatedProject,
      providerNote: "Created on Director Chat fix",
      imageSources: refreshedImageSources,
    });
  }

  const fixEntry: ChatFixAuditEntry = {
    timestamp: new Date().toISOString(),
    userMessage,
    pins: pins.map((p) => ({
      number: p.number,
      sceneIndex: p.sceneIndex,
      timestampSec: p.timestampSec,
      x: p.x,
      y: p.y,
    })),
    directorReply,
    learnedRulesAdded,
  };

  const updated: VideoAuditRecord = {
    ...record,
    updatedAt: new Date().toISOString(),
    captionStyle: updatedProject.captionStyle,
    voiceMood: updatedProject.voiceover.mood,
    voiceName: updatedProject.voiceover.voiceName,
    totalDurationSec: updatedProject.totalDurationSec,
    scenes: updatedProject.scenes.map((s, sIdx) => ({
      ...(record.scenes[sIdx] || {}),
      index: s.index,
      beatType: s.beatType,
      headlineText: s.headlineText,
      searchKeywords: s.searchKeywords,
      visualPrompt: s.visualPrompt.slice(0, 160),
      imageSource:
        refreshedImageSources[s.id] ||
        record.scenes[sIdx]?.imageSource ||
        (s.generatedImageUrl ? "web_or_ai_visual" : "gradient_fallback"),
      imageUrl: s.generatedImageUrl,
      sceneImagesCount: s.sceneImages?.length || (s.generatedImageUrl ? 1 : 0),
      sceneImages: s.sceneImages,
      imageBytes: getLocalVisualBytes(s.generatedImageUrl),
      audioUrl: s.audioUrl,
      durationSec: s.durationSec,
    })),
    fixesApplied: [fixEntry, ...record.fixesApplied].slice(0, 20),
  };

  atomicWriteJson(path.join(AUDITS_DIR, `${sanitizeId(projectId)}.json`), updated);

  const index = readIndex().filter((i) => i.projectId !== projectId);
  const nextIndex = pruneOldAudits([
    {
      projectId: updated.projectId,
      title: updated.title,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      fixCount: updated.fixesApplied.length,
    },
    ...index,
  ]);
  atomicWriteJson(AUDITS_INDEX_PATH, nextIndex);
}
