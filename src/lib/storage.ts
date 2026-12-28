import fs from "fs";
import path from "path";
import { getEnvVar } from "@/lib/env-loader";
import type { BanditArm, LearnedRule, MemoryState, VideoProject } from "@/types/studio";

export interface CachedGeneration {
  hash: string;
  projectSnapshot: Omit<VideoProject, "id" | "createdAt" | "updatedAt" | "referenceImages">;
  createdAt: string;
}

export interface CachedChatDirective {
  hash: string;
  directive: unknown;
  createdAt: string;
}

export interface ProjectIndexEntry {
  id: string;
  title: string;
  archetype: VideoProject["archetype"];
  totalDurationSec: number;
  hookScore: number;
  updatedAt: string;
}

export interface StudioDatabase {
  projects: VideoProject[];
  memory: MemoryState;
  cache: Record<string, CachedGeneration>;
  chatCache?: Record<string, CachedChatDirective>;
}

const DATA_DIR = path.join(process.cwd(), "data");
const LEGACY_DB_PATH = path.join(DATA_DIR, "studio-db.json");
const MEMORY_PATH = path.join(DATA_DIR, "memory.json");
const PROJECTS_DIR = path.join(DATA_DIR, "projects");
const PROJECTS_INDEX_PATH = path.join(PROJECTS_DIR, "index.json");
const CACHE_DIR = path.join(DATA_DIR, "cache");
const VERSIONS_DIR = path.join(DATA_DIR, "versions");
const BACKUPS_DIR = path.join(DATA_DIR, "backups");

export interface ProjectVersionSnapshot {
  versionId: string;
  projectId: string;
  label: string;
  createdAt: string;
  ownerClientId?: string;
  project: VideoProject;
}

const DEFAULT_RULES: LearnedRule[] = [
  {
    id: "rule-seed-1",
    archetype: "global",
    category: "hook",
    kind: "prefer",
    ruleText: "Open 0-2.5s with bold curiosity gap or visual shock; never start with greetings.",
    weight: 3.2,
    hitCount: 0,
    successRate: 0.92,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: "rule-seed-2",
    archetype: "global",
    category: "pacing",
    kind: "prefer",
    ruleText: "Trigger visual or camera change every 2.2-3.5s to hold Reels/Shorts attention.",
    weight: 3.0,
    hitCount: 0,
    successRate: 0.89,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: "rule-seed-3",
    archetype: "global",
    category: "captions",
    kind: "avoid_mistake",
    ruleText: "Avoid long multi-line paragraphs; keep captions 2-4 punchy words in safe lower-center zone.",
    weight: 2.9,
    hitCount: 0,
    successRate: 0.9,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: "rule-seed-4",
    archetype: "global",
    category: "voiceover",
    kind: "prefer",
    ruleText: "Write natural spoken cadence with short punchy sentences and micro-pauses before reveals.",
    weight: 2.7,
    hitCount: 0,
    successRate: 0.88,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    id: "rule-seed-5",
    archetype: "global",
    category: "voiceover",
    kind: "avoid_mistake",
    ruleText: "Strip markdown backslashes and keep voice speed <=1.08x so narration never sounds rushed.",
    weight: 4.3,
    hitCount: 0,
    successRate: 0.95,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
];

const DEFAULT_ARMS: BanditArm[] = [
  {
    id: "arm-hook-fast",
    archetype: "hook_story",
    name: "Rapid Curiosity Arc",
    pacingLabel: "Fast 2.4s cuts",
    hookFormula: "Pattern interrupt + stakes in 2s",
    captionStyle: "hormozi_pop",
    voiceMood: "energetic",
    pulls: 2,
    totalReward: 1.7,
    avgReward: 0.85,
  },
  {
    id: "arm-hook-cinema",
    archetype: "hook_story",
    name: "Cinematic Tension Build",
    pacingLabel: "Dynamic 3.2s beats",
    hookFormula: "Cold open mystery + dramatic reveal",
    captionStyle: "minimal_editorial",
    voiceMood: "dramatic",
    pulls: 1,
    totalReward: 0.78,
    avgReward: 0.78,
  },
  {
    id: "arm-listicle-snap",
    archetype: "fast_listicle",
    name: "Snap Countdown Engine",
    pacingLabel: "Ultra-tight 2.0s beats",
    hookFormula: "Numbered promise + instant #1",
    captionStyle: "bold_highlighter",
    voiceMood: "energetic",
    pulls: 2,
    totalReward: 1.68,
    avgReward: 0.84,
  },
  {
    id: "arm-explainer-neon",
    archetype: "visual_explainer",
    name: "Visual Metaphor Flow",
    pacingLabel: "Balanced 2.8s beats",
    hookFormula: "Counter-intuitive fact + visual proof",
    captionStyle: "neon_cyber",
    voiceMood: "authoritative",
    pulls: 2,
    totalReward: 1.64,
    avgReward: 0.82,
  },
  {
    id: "arm-product-hero",
    archetype: "product_showcase",
    name: "Hero Problem-Solution",
    pacingLabel: "Punchy 2.3s cuts",
    hookFormula: "Pain point visual + instant glow-up",
    captionStyle: "hormozi_pop",
    voiceMood: "warm",
    pulls: 1,
    totalReward: 0.8,
    avgReward: 0.8,
  },
  {
    id: "arm-myth-breaker",
    archetype: "myth_buster",
    name: "Contrarian Truth Bomb",
    pacingLabel: "Sharp 2.5s contrast",
    hookFormula: "Stop doing X + truth reveal",
    captionStyle: "bold_highlighter",
    voiceMood: "authoritative",
    pulls: 1,
    totalReward: 0.83,
    avgReward: 0.83,
  },
  {
    id: "arm-quote-mood",
    archetype: "cinematic_quote",
    name: "Atmospheric Mindset Cut",
    pacingLabel: "Fluid 3.5s drift",
    hookFormula: "Emotional truth + slow bass drop",
    captionStyle: "minimal_editorial",
    voiceMood: "storyteller",
    pulls: 1,
    totalReward: 0.76,
    avgReward: 0.76,
  },
];

function createInitialMemory(): MemoryState {
  return {
    rules: DEFAULT_RULES,
    arms: DEFAULT_ARMS,
    comments: [],
    totalGenerations: 0,
    totalFixesApplied: 0,
    totalTokensSaved: 0,
    qualityHistory: [],
  };
}

function ensureDirs(): void {
  [DATA_DIR, PROJECTS_DIR, CACHE_DIR, VERSIONS_DIR, BACKUPS_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
}

export function isOwnerAuthorized(recordOwner: string | undefined, callerClientId: string | undefined): boolean {
  if (!callerClientId) return true;
  if (!recordOwner) return false;
  return recordOwner === callerClientId;
}

/**
 * Reconciles `data/projects/*.json` against `index.json` so orphaned files are never dropped
 * and crashed/concurrent partial state recovers cleanly.
 * Explicitly migrates legacy single-user local records missing ownerClientId to STUDIO_CLIENT_ID when configured.
 */
function toPrivateMediaUrl(url: string | null | undefined): string | null | undefined {
  if (!url || !url.startsWith("/generated/")) return url;
  return `/api/media/${url.slice("/generated/".length)}`;
}

function migrateProjectMediaUrls(proj: VideoProject): { proj: VideoProject; changed: boolean } {
  let changed = false;
  const scenes = (proj.scenes || []).map((sc) => {
    const nextGenImg = toPrivateMediaUrl(sc.generatedImageUrl);
    const nextAudio = toPrivateMediaUrl(sc.audioUrl);
    if (nextGenImg !== sc.generatedImageUrl || nextAudio !== sc.audioUrl) changed = true;
    const nextSceneImgs = (sc.sceneImages || []).map((im) => {
      const u = toPrivateMediaUrl(im.url);
      if (u !== im.url) changed = true;
      return u !== im.url ? { ...im, url: u || "" } : im;
    });
    const nextSubBeats = (sc.subBeatAssets || []).map((sb) => {
      const u = toPrivateMediaUrl(sb.url);
      if (u !== sb.url) changed = true;
      return u !== sb.url ? { ...sb, url: u || "" } : sb;
    });
    return {
      ...sc,
      generatedImageUrl: nextGenImg,
      audioUrl: nextAudio,
      sceneImages: nextSceneImgs,
      subBeatAssets: nextSubBeats,
    };
  });
  return { proj: changed ? { ...proj, scenes } : proj, changed };
}

export function reconcileProjectsStartup(): { indexed: number } {
  ensureDirs();
  const defaultLocalOwner = (getEnvVar("STUDIO_CLIENT_ID") || "").trim() || undefined;
  const files = fs
    .readdirSync(PROJECTS_DIR)
    .filter((f) => f.endsWith(".json") && f !== "index.json");
  const rebuilt: ProjectIndexEntry[] = [];
  for (const f of files) {
    try {
      const fullPath = path.join(PROJECTS_DIR, f);
      let proj = JSON.parse(fs.readFileSync(fullPath, "utf-8")) as VideoProject;
      if (proj?.id) {
        let dirty = false;
        if (!proj.ownerClientId && defaultLocalOwner) {
          proj.ownerClientId = defaultLocalOwner;
          dirty = true;
        }
        const migrated = migrateProjectMediaUrls(proj);
        if (migrated.changed) {
          proj = migrated.proj;
          dirty = true;
        }
        if (dirty) {
          atomicWriteJson(fullPath, proj);
        }
        rebuilt.push({
          id: proj.id,
          title: proj.title || "Untitled",
          archetype: proj.archetype,
          totalDurationSec: proj.totalDurationSec || 30,
          hookScore: proj.hookScore || 75,
          updatedAt: proj.updatedAt || new Date().toISOString(),
        });
      }
    } catch {
      // ignore corrupt project file
    }
  }
  rebuilt.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  atomicWriteJson(PROJECTS_INDEX_PATH, rebuilt.slice(0, 50));
  return { indexed: rebuilt.length };
}

/**
 * Creates a timestamped local backup of projects, RL memory, and SQLite job DB (retaining last 5).
 */
export function backupLocalSnapshot(tag = "manual"): string {
  ensureDirs();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeTag = sanitizeId(tag) || "manual";
  const destDir = path.join(BACKUPS_DIR, `${stamp}_${safeTag}`);
  fs.mkdirSync(destDir, { recursive: true });
  if (fs.existsSync(MEMORY_PATH)) {
    fs.copyFileSync(MEMORY_PATH, path.join(destDir, "memory.json"));
  }
  const sqliteFile = path.join(DATA_DIR, "studio-jobs.sqlite");
  if (fs.existsSync(sqliteFile)) {
    fs.copyFileSync(sqliteFile, path.join(destDir, "studio-jobs.sqlite"));
  }
  const projBackupDir = path.join(destDir, "projects");
  fs.mkdirSync(projBackupDir, { recursive: true });
  for (const f of fs.readdirSync(PROJECTS_DIR)) {
    if (f.endsWith(".json")) {
      fs.copyFileSync(path.join(PROJECTS_DIR, f), path.join(projBackupDir, f));
    }
  }
  const existing = fs.readdirSync(BACKUPS_DIR).sort();
  while (existing.length > 5) {
    const oldest = existing.shift();
    if (oldest) {
      fs.rmSync(path.join(BACKUPS_DIR, oldest), { recursive: true, force: true });
    }
  }
  return destDir;
}

export function saveProjectVersion(project: VideoProject, label = "Auto-snapshot"): ProjectVersionSnapshot {
  ensureDirs();
  const safePid = sanitizeId(project.id);
  const projVersionsDir = path.join(VERSIONS_DIR, safePid);
  fs.mkdirSync(projVersionsDir, { recursive: true });
  const versionId = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const snap: ProjectVersionSnapshot = {
    versionId,
    projectId: project.id,
    label: label.slice(0, 100),
    createdAt: new Date().toISOString(),
    ownerClientId: project.ownerClientId,
    project: JSON.parse(JSON.stringify(project)) as VideoProject,
  };
  atomicWriteJson(path.join(projVersionsDir, `${versionId}.json`), snap);
  const files = fs.readdirSync(projVersionsDir).filter((f) => f.endsWith(".json")).sort();
  while (files.length > 30) {
    const oldest = files.shift();
    if (oldest) fs.unlinkSync(path.join(projVersionsDir, oldest));
  }
  return snap;
}

export function listProjectVersions(
  projectId: string,
  ownerClientId?: string
): Array<Omit<ProjectVersionSnapshot, "project"> & { sceneCount: number; totalDurationSec: number }> {
  ensureDirs();
  const projVersionsDir = path.join(VERSIONS_DIR, sanitizeId(projectId));
  if (!fs.existsSync(projVersionsDir)) return [];
  const items: Array<Omit<ProjectVersionSnapshot, "project"> & { sceneCount: number; totalDurationSec: number }> = [];
  for (const f of fs.readdirSync(projVersionsDir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const snapPath = path.join(projVersionsDir, f);
      const snap = JSON.parse(fs.readFileSync(snapPath, "utf-8")) as ProjectVersionSnapshot;
      const defaultLocalOwner = (getEnvVar("STUDIO_CLIENT_ID") || "").trim() || undefined;
      if (!snap.ownerClientId && defaultLocalOwner) {
        snap.ownerClientId = defaultLocalOwner;
        atomicWriteJson(snapPath, snap);
      }
      if (!isOwnerAuthorized(snap.ownerClientId, ownerClientId)) continue;
      items.push({
        versionId: snap.versionId,
        projectId: snap.projectId,
        label: snap.label,
        createdAt: snap.createdAt,
        ownerClientId: snap.ownerClientId,
        sceneCount: snap.project?.scenes?.length || 0,
        totalDurationSec: snap.project?.totalDurationSec || 0,
      });
    } catch {
      // skip corrupt version
    }
  }
  return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export class ConcurrencyConflictError extends Error {
  statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "ConcurrencyConflictError";
  }
}

export async function withProjectWriteLock<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
  ensureDirs();
  const safeId = sanitizeId(projectId) || "global";
  const lockDir = path.join(PROJECTS_DIR, `.lock_${safeId}`);
  const deadline = Date.now() + 2500;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir, { recursive: false });
      acquired = true;
      break;
    } catch {
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // retry immediately
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  if (!acquired) {
    throw new ConcurrencyConflictError(`Concurrent edit lock timeout on project ${safeId}. Please retry.`);
  }
  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function updateProjectAtomic(
  projectId: string,
  mutator: (current: VideoProject) => VideoProject | Promise<VideoProject>,
  options?: {
    ownerClientId?: string;
    expectedRevision?: number;
    expectedUpdatedAt?: string;
    snapshotLabel?: string;
  }
): Promise<VideoProject> {
  return withProjectWriteLock(projectId, async () => {
    const db = readDb(options?.ownerClientId);
    const pIdx = db.projects.findIndex((p) => p.id === projectId);
    if (pIdx === -1) {
      throw new Error(`Project ${projectId} not found.`);
    }
    const current = db.projects[pIdx];
    if (
      options?.expectedRevision !== undefined &&
      (current.revision || 0) !== options.expectedRevision
    ) {
      throw new ConcurrencyConflictError(
        `Stale project revision ${options.expectedRevision}; latest revision is ${current.revision || 0}. Reload and retry.`
      );
    }
    if (
      options?.expectedUpdatedAt &&
      current.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new ConcurrencyConflictError(
        `Concurrent modification detected (expected ${options.expectedUpdatedAt}, found ${current.updatedAt}).`
      );
    }
    if (options?.snapshotLabel) {
      saveProjectVersion(current, options.snapshotLabel);
    }
    const next = await mutator(current);
    const stamped: VideoProject = {
      ...next,
      revision: (current.revision || 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    db.projects[pIdx] = stamped;
    writeDb(db);
    return stamped;
  });
}

function sanitizeMissingLocalAssets(project: VideoProject): { project: VideoProject; missingAssets: string[] } {
  const publicDir = path.join(process.cwd(), "public");
  const privateMediaDir = path.join(process.cwd(), "data", "private_media");
  const missingAssets: string[] = [];
  const existsLocal = (maybeUrl: string | null | undefined): boolean => {
    if (!maybeUrl) return true;
    const clean = maybeUrl.split("?")[0];
    if (clean.startsWith("/api/media/")) {
      const sub = clean.replace(/^\/+api\/media\//, "");
      if (fs.existsSync(path.join(privateMediaDir, sub)) || fs.existsSync(path.join(publicDir, "generated", sub))) {
        return true;
      }
      missingAssets.push(clean);
      return false;
    }
    if (!clean.startsWith("/generated/") && !clean.startsWith("/uploads/")) return true;
    const sub = clean.replace(/^\/+generated\//, "");
    const full = path.join(publicDir, clean.replace(/^\/+/, ""));
    if (fs.existsSync(full) || (clean.startsWith("/generated/") && fs.existsSync(path.join(privateMediaDir, sub)))) {
      return true;
    }
    missingAssets.push(clean);
    return false;
  };

  const scenes = (project.scenes || []).map((sc) => {
    const nextGeneratedImg = existsLocal(sc.generatedImageUrl) ? sc.generatedImageUrl : "";
    const nextAudioUrl = existsLocal(sc.audioUrl) ? sc.audioUrl : null;
    const nextImgs = (sc.sceneImages || []).map((im) =>
      existsLocal(im.url)
        ? im
        : { ...im, url: "", source: "animated_explainer_canvas" as const, preferCanvasDiagram: true }
    );
    return {
      ...sc,
      generatedImageUrl: nextGeneratedImg,
      audioUrl: nextAudioUrl,
      sceneImages: nextImgs,
    };
  });

  const refs = (project.referenceImages || []).filter((ref) => existsLocal(ref.dataUrl));

  return {
    project: { ...project, scenes, referenceImages: refs },
    missingAssets: Array.from(new Set(missingAssets)),
  };
}

export interface RestoreVersionResult {
  project: VideoProject;
  preRollbackVersionId?: string;
  restoredVersionId: string;
  missingAssets: string[];
  preservedLockedSceneIds: string[];
}

export async function restoreProjectVersion(
  projectId: string,
  versionId: string,
  ownerClientId?: string,
  options?: { preserveCurrentLocks?: boolean; expectedRevision?: number; expectedUpdatedAt?: string }
): Promise<RestoreVersionResult | null> {
  ensureDirs();
  const safePid = sanitizeId(projectId);
  const snapPath = path.join(VERSIONS_DIR, safePid, `${sanitizeId(versionId)}.json`);
  if (!fs.existsSync(snapPath)) return null;

  const snap = JSON.parse(fs.readFileSync(snapPath, "utf-8")) as ProjectVersionSnapshot;
  const defaultLocalOwner = (getEnvVar("STUDIO_CLIENT_ID") || "").trim() || undefined;
  if (!snap.ownerClientId && defaultLocalOwner) {
    snap.ownerClientId = defaultLocalOwner;
    atomicWriteJson(snapPath, snap);
  }
  if (!isOwnerAuthorized(snap.ownerClientId, ownerClientId)) return null;

  let preRollbackVersionId: string | undefined;
  let missingAssets: string[] = [];
  const preservedLockedSceneIds: string[] = [];
  const preserveCurrentLocks = options?.preserveCurrentLocks ?? true;

  const restoredProject = await updateProjectAtomic(
    projectId,
    (currentProj) => {
      if (!isOwnerAuthorized(currentProj.ownerClientId, ownerClientId)) {
        throw new Error("Forbidden: project belongs to another client.");
      }
      // Challenge D: Rollback preserves current state as a new pre-rollback snapshot instead of destroying history
      const preSnap = saveProjectVersion(currentProj, `Pre-rollback snapshot before restoring ${versionId}`);
      preRollbackVersionId = preSnap.versionId;

      const currentById = new Map((currentProj.scenes || []).map((s) => [s.id, s]));
      const rawRestoredScenes = (snap.project.scenes || []).map((sc) => {
        const liveMatch = currentById.get(sc.id);
        if (preserveCurrentLocks && liveMatch?.lockedByUser) {
          preservedLockedSceneIds.push(sc.id);
          return { ...JSON.parse(JSON.stringify(liveMatch)), lockedByUser: true };
        }
        if (sc.lockedByUser) {
          preservedLockedSceneIds.push(sc.id);
        }
        return sc;
      });

      const mergedRaw: VideoProject = {
        ...snap.project,
        ownerClientId: currentProj.ownerClientId || snap.ownerClientId,
        scenes: rawRestoredScenes,
        versionTag: versionId,
      };
      const san = sanitizeMissingLocalAssets(mergedRaw);
      missingAssets = san.missingAssets;
      return san.project;
    },
    {
      ownerClientId,
      expectedRevision: options?.expectedRevision,
      expectedUpdatedAt: options?.expectedUpdatedAt,
    }
  );

  const restoredSnap = saveProjectVersion(restoredProject, `Restored from ${versionId} (${snap.label})`);
  return {
    project: restoredProject,
    preRollbackVersionId,
    restoredVersionId: restoredSnap.versionId,
    missingAssets,
    preservedLockedSceneIds: Array.from(new Set(preservedLockedSceneIds)),
  };
}

export interface ProjectVersionDiff {
  versionId: string;
  label: string;
  createdAt: string;
  durationDeltaSec: number;
  sceneCountDelta: number;
  titleChanged: boolean;
  captionStyleChanged: boolean;
  captionPositionChanged: boolean;
  voiceoverChanged: boolean;
  sceneChanges: Array<{
    sceneId: string;
    sceneIndex: number;
    previousIndex?: number;
    changeType: "added" | "removed" | "modified" | "reordered";
    changedFields: string[];
  }>;
}

export function computeProjectVersionDiff(
  projectId: string,
  versionId: string,
  ownerClientId?: string
): ProjectVersionDiff | null {
  ensureDirs();
  const snapPath = path.join(VERSIONS_DIR, sanitizeId(projectId), `${sanitizeId(versionId)}.json`);
  const curPath = path.join(PROJECTS_DIR, `${sanitizeId(projectId)}.json`);
  if (!fs.existsSync(snapPath) || !fs.existsSync(curPath)) return null;
  try {
    const snap = JSON.parse(fs.readFileSync(snapPath, "utf-8")) as ProjectVersionSnapshot;
    const cur = JSON.parse(fs.readFileSync(curPath, "utf-8")) as VideoProject;
    if (!isOwnerAuthorized(snap.ownerClientId, ownerClientId)) return null;
    if (!isOwnerAuthorized(cur.ownerClientId, ownerClientId)) return null;

    const oldP = snap.project;
    const oldById = new Map(oldP.scenes.map((s, pos) => [s.id, { scene: s, pos }]));
    const curById = new Map(cur.scenes.map((s, pos) => [s.id, { scene: s, pos }]));
    const sceneChanges: ProjectVersionDiff["sceneChanges"] = [];

    cur.scenes.forEach((sc, idx) => {
      const prevEntry = oldById.get(sc.id);
      if (!prevEntry) {
        sceneChanges.push({ sceneId: sc.id, sceneIndex: idx, changeType: "added", changedFields: ["new_scene"] });
        return;
      }
      const prev = prevEntry.scene;
      const prevPos = prevEntry.pos;
      const changedFields: string[] = [];
      if (prev.headlineText !== sc.headlineText) changedFields.push("headlineText");
      if (prev.voiceoverText !== sc.voiceoverText) changedFields.push("voiceoverText");
      if (Math.abs((prev.durationSec || 0) - (sc.durationSec || 0)) > 0.05) {
        changedFields.push(`duration (${prev.durationSec.toFixed(1)}s -> ${sc.durationSec.toFixed(1)}s)`);
      }
      if (prev.animation !== sc.animation) changedFields.push(`animation (${prev.animation} -> ${sc.animation})`);
      if ((prev.generatedImageUrl || "") !== (sc.generatedImageUrl || "")) changedFields.push("visualUrl");
      if (Boolean(prev.lockedByUser) !== Boolean(sc.lockedByUser)) changedFields.push("lockedByUser");
      if ((prev.visualPrompt || "") !== (sc.visualPrompt || "")) changedFields.push("visualPrompt");
      if ((prev.searchKeywords || "") !== (sc.searchKeywords || "")) changedFields.push("searchKeywords");
      if (JSON.stringify(prev.subQueries || []) !== JSON.stringify(sc.subQueries || [])) changedFields.push("subQueries");
      if (
        JSON.stringify((prev.sceneImages || []).map((i) => ({ u: i.url, r: i.rights?.status }))) !==
        JSON.stringify((sc.sceneImages || []).map((i) => ({ u: i.url, r: i.rights?.status })))
      ) {
        changedFields.push("sceneImages/rights");
      }
      if ((prev.audioUrl || "") !== (sc.audioUrl || "")) changedFields.push("audioUrl");
      if (Math.abs((prev.audioDurationSec || 0) - (sc.audioDurationSec || 0)) > 0.05) changedFields.push("audioDurationSec");
      if ((prev.wordTimings?.length || 0) !== (sc.wordTimings?.length || 0)) changedFields.push("wordTimings");
      if (prev.transitionIn !== sc.transitionIn) changedFields.push(`transitionIn (${prev.transitionIn} -> ${sc.transitionIn})`);
      if (prev.sfx !== sc.sfx) changedFields.push(`sfx (${prev.sfx} -> ${sc.sfx})`);
      if (Math.abs((prev.motionIntensity || 1) - (sc.motionIntensity || 1)) > 0.02) changedFields.push("motionIntensity");
      if ((prev.referenceImageId || "") !== (sc.referenceImageId || "")) changedFields.push("referenceImageId");
      if (JSON.stringify(prev.palette || []) !== JSON.stringify(sc.palette || [])) changedFields.push("palette");
      if (prev.approvalStatus !== sc.approvalStatus) changedFields.push(`approvalStatus (${prev.approvalStatus} -> ${sc.approvalStatus})`);
      if ((prev.evaluationResult?.op || "") !== (sc.evaluationResult?.op || "")) changedFields.push("evaluationResult");
      const orderMoved = prevPos !== idx || prev.index !== sc.index;
      if (orderMoved) {
        changedFields.push(`order (#${prevPos + 1} -> #${idx + 1})`);
      }
      if (changedFields.length > 0) {
        sceneChanges.push({
          sceneId: sc.id,
          sceneIndex: idx,
          previousIndex: prevPos,
          changeType: orderMoved && changedFields.length === 1 ? "reordered" : "modified",
          changedFields,
        });
      }
    });

    oldP.scenes.forEach((prev, prevIdx) => {
      if (!curById.has(prev.id)) {
        sceneChanges.push({
          sceneId: prev.id,
          sceneIndex: prevIdx,
          previousIndex: prevIdx,
          changeType: "removed",
          changedFields: ["removed_scene"],
        });
      }
    });

    return {
      versionId: snap.versionId,
      label: snap.label,
      createdAt: snap.createdAt,
      durationDeltaSec: Number(((cur.totalDurationSec || 0) - (oldP.totalDurationSec || 0)).toFixed(2)),
      sceneCountDelta: (cur.scenes?.length || 0) - (oldP.scenes?.length || 0),
      titleChanged: cur.title !== oldP.title,
      captionStyleChanged: cur.captionStyle !== oldP.captionStyle,
      captionPositionChanged: (cur.captionPosition || "lower_safe") !== (oldP.captionPosition || "lower_safe"),
      voiceoverChanged: cur.voiceover?.mood !== oldP.voiceover?.mood || cur.voiceover?.speed !== oldP.voiceover?.speed,
      sceneChanges,
    };
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "");
}

function normalizeMemoryRules(memory: MemoryState): MemoryState {
  return {
    ...memory,
    rules: memory.rules.map((r) => {
      if (
        r.archetype !== "global" &&
        /(contain_ambient|screen bouncing|corner badges|bright white|wrap long captions|full image)/i.test(
          r.ruleText
        )
      ) {
        return { ...r, archetype: "global" };
      }
      return r;
    }),
  };
}

function migrateLegacyMonolithIfNeeded(): void {
  if (!fs.existsSync(LEGACY_DB_PATH)) return;
  try {
    const raw = fs.readFileSync(LEGACY_DB_PATH, "utf-8");
    const legacy = JSON.parse(raw) as StudioDatabase;
    writeDb({
      projects: Array.isArray(legacy.projects) ? legacy.projects : [],
      memory: legacy.memory?.rules ? legacy.memory : createInitialMemory(),
      cache: legacy.cache || {},
      chatCache: legacy.chatCache || {},
    });
    fs.unlinkSync(LEGACY_DB_PATH);
  } catch {
    // If legacy file is corrupt, leave safe sharded files
  }
}

/**
 * Reads sharded storage:
 * - data/memory.json (compact RL rules & arms)
 * - data/projects/<projectId>.json (one readable JSON per video/session)
 * - data/cache/gen-*.json & chat-*.json
 */
let startupReconciled = false;

export function readDb(ownerClientId?: string): StudioDatabase {
  ensureDirs();
  migrateLegacyMonolithIfNeeded();
  if (!startupReconciled) {
    startupReconciled = true;
    reconcileProjectsStartup();
  }

  let memory: MemoryState;
  if (fs.existsSync(MEMORY_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(MEMORY_PATH, "utf-8")) as MemoryState;
      memory = Array.isArray(parsed.rules) ? normalizeMemoryRules(parsed) : createInitialMemory();
    } catch {
      memory = createInitialMemory();
    }
  } else {
    memory = createInitialMemory();
    atomicWriteJson(MEMORY_PATH, memory);
  }

  // Load projects using index order (up to 25 recent videos)
  const projects: VideoProject[] = [];
  let indexEntries: ProjectIndexEntry[] = [];
  if (fs.existsSync(PROJECTS_INDEX_PATH)) {
    try {
      indexEntries = JSON.parse(fs.readFileSync(PROJECTS_INDEX_PATH, "utf-8")) as ProjectIndexEntry[];
    } catch {
      indexEntries = [];
    }
  }

  const diskIds = fs
    .readdirSync(PROJECTS_DIR)
    .filter((f) => f.endsWith(".json") && f !== "index.json")
    .map((f) => f.replace(/\.json$/, ""));
  const indexedIds = indexEntries.map((e) => e.id);
  const indexedSet = new Set(indexedIds);
  const unindexedIds = diskIds.filter((id) => !indexedSet.has(id));
  const projectIds = [...unindexedIds, ...indexedIds];

  for (const id of projectIds.slice(0, 50)) {
    const filePath = path.join(PROJECTS_DIR, `${sanitizeId(id)}.json`);
    if (!fs.existsSync(filePath)) continue;
    try {
      const proj = JSON.parse(fs.readFileSync(filePath, "utf-8")) as VideoProject;
      if (!isOwnerAuthorized(proj.ownerClientId, ownerClientId)) {
        continue;
      }
      projects.push(proj);
    } catch {
      // skip corrupt project file
    }
  }

  // Load lightweight sharded caches
  const cache: Record<string, CachedGeneration> = {};
  const chatCache: Record<string, CachedChatDirective> = {};
  for (const file of fs.readdirSync(CACHE_DIR)) {
    if (!file.endsWith(".json")) continue;
    const full = path.join(CACHE_DIR, file);
    try {
      if (file.startsWith("gen-")) {
        const entry = JSON.parse(fs.readFileSync(full, "utf-8")) as CachedGeneration;
        if (entry?.hash) cache[entry.hash] = entry;
      } else if (file.startsWith("chat-")) {
        const entry = JSON.parse(fs.readFileSync(full, "utf-8")) as CachedChatDirective;
        if (entry?.hash) chatCache[entry.hash] = entry;
      }
    } catch {
      // skip corrupt cache entry
    }
  }

  return { projects, memory, cache, chatCache };
}

/**
 * Writes sharded storage cleanly:
 * - Only updates project files whose updatedAt changed (or new files)
 * - Strips redundant wordTimings inside cache snapshots to keep cache files tiny (~2KB)
 */
export function writeDb(db: StudioDatabase): void {
  ensureDirs();

  atomicWriteJson(MEMORY_PATH, normalizeMemoryRules(db.memory));

  // Preserve existing index entries owned by other clients when readDb was tenant-filtered
  let existingIndex: ProjectIndexEntry[] = [];
  if (fs.existsSync(PROJECTS_INDEX_PATH)) {
    try {
      existingIndex = JSON.parse(fs.readFileSync(PROJECTS_INDEX_PATH, "utf-8")) as ProjectIndexEntry[];
    } catch {
      existingIndex = [];
    }
  }
  const mergedMap = new Map<string, ProjectIndexEntry>();
  for (const e of existingIndex) {
    if (e?.id && fs.existsSync(path.join(PROJECTS_DIR, `${sanitizeId(e.id)}.json`))) {
      mergedMap.set(e.id, e);
    }
  }
  for (const p of db.projects.slice(0, 50)) {
    mergedMap.set(p.id, {
      id: p.id,
      title: p.title,
      archetype: p.archetype,
      totalDurationSec: p.totalDurationSec,
      hookScore: p.hookScore,
      updatedAt: p.updatedAt,
    });
  }
  const mergedEntries = Array.from(mergedMap.values())
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 50);
  atomicWriteJson(PROJECTS_INDEX_PATH, mergedEntries);

  for (const proj of db.projects.slice(0, 25)) {
    const projPath = path.join(PROJECTS_DIR, `${sanitizeId(proj.id)}.json`);
    let needsWrite = true;
    if (fs.existsSync(projPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(projPath, "utf-8")) as { updatedAt?: string };
        if (prev.updatedAt === proj.updatedAt) {
          needsWrite = false;
        }
      } catch {
        needsWrite = true;
      }
    }
    if (needsWrite) {
      atomicWriteJson(projPath, proj);
    }
  }

  for (const [hash, entry] of Object.entries(db.cache || {})) {
    const cachePath = path.join(CACHE_DIR, `gen-${sanitizeId(hash)}.json`);
    if (!fs.existsSync(cachePath)) {
      // Strip derived wordTimings from cached snapshots (recomputed on cache hit)
      const compactEntry: CachedGeneration = {
        ...entry,
        projectSnapshot: {
          ...entry.projectSnapshot,
          scenes: entry.projectSnapshot.scenes.map((s) => ({
            ...s,
            wordTimings: [],
          })),
        },
      };
      atomicWriteJson(cachePath, compactEntry);
    }
  }

  for (const [hash, entry] of Object.entries(db.chatCache || {})) {
    const chatPath = path.join(CACHE_DIR, `chat-${sanitizeId(hash)}.json`);
    if (!fs.existsSync(chatPath)) {
      atomicWriteJson(chatPath, entry);
    }
  }
}
