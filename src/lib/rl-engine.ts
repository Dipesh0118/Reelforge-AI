import type {
  BanditArm,
  LearnedRule,
  MemoryState,
  VideoArchetype,
  VideoProject,
} from "@/types/studio";

/**
 * Lightweight structural fallback for offline mode only; semantic archetype selection
 * is performed by inferScriptMetaWithGeminiCached.
 */
export function classifyArchetypeWithConfidence(
  ideaOrScript: string,
  instructions: string
): { archetype: VideoArchetype; confident: boolean } {
  const titleLine = ideaOrScript.split("\n")[0]?.toLowerCase() || "";
  if (/^\s*(?:\*{0,2})\d+\s+/.test(titleLine) || /^\s*(?:\*{0,2})top\s+\d+\b/.test(titleLine)) {
    return { archetype: "fast_listicle", confident: true };
  }
  if (instructions.toLowerCase().includes("listicle")) {
    return { archetype: "fast_listicle", confident: true };
  }
  return { archetype: "hook_story", confident: false };
}

export function classifyArchetype(ideaOrScript: string, instructions: string): VideoArchetype {
  return classifyArchetypeWithConfidence(ideaOrScript, instructions).archetype;
}

/**
 * UCB1 Contextual Bandit Arm Selection for the detected video archetype.
 * Balances exploitation of highest-reward styles with lightweight exploration.
 */
export function selectBestBanditArm(arms: BanditArm[], archetype: VideoArchetype): BanditArm {
  const candidates = arms.filter((a) => a.archetype === archetype);
  if (candidates.length === 0) {
    return arms[0];
  }
  const totalPulls = candidates.reduce((acc, a) => acc + Math.max(1, a.pulls), 0);
  let best = candidates[0];
  let bestUcb = -Infinity;

  for (const arm of candidates) {
    const pulls = Math.max(1, arm.pulls);
    const exploreBonus = Math.sqrt((0.85 * Math.log(totalPulls + 1)) / pulls);
    const ucb = arm.avgReward + exploreBonus;
    if (ucb > bestUcb) {
      bestUcb = ucb;
      best = arm;
    }
  }
  return best;
}

export function applyBanditReward(
  memory: MemoryState,
  armId: string,
  rewardDelta: number
): MemoryState {
  const arms = memory.arms.map((arm) => {
    if (arm.id !== armId) return arm;
    const pulls = arm.pulls + 1;
    const clampedReward = Math.max(0, Math.min(1, 0.5 + rewardDelta * 0.5));
    const totalReward = Number((arm.totalReward + clampedReward).toFixed(3));
    const avgReward = Number((totalReward / pulls).toFixed(3));
    return { ...arm, pulls, totalReward, avgReward };
  });
  return { ...memory, arms };
}

export function reinforceAppliedRules(
  memory: MemoryState,
  ruleIds: string[],
  rewardDelta: number
): MemoryState {
  const now = new Date().toISOString();
  const rules = memory.rules.map((rule) => {
    if (!ruleIds.includes(rule.id)) return rule;
    const hitCount = rule.hitCount + 1;
    const weight = Number(Math.max(0.4, Math.min(5.0, rule.weight + rewardDelta * 0.35)).toFixed(2));
    const successSignal = rewardDelta >= 0 ? 1 : 0;
    const successRate = Number(
      ((rule.successRate * Math.max(1, rule.hitCount) + successSignal) / (Math.max(1, rule.hitCount) + 1)).toFixed(2)
    );
    return { ...rule, hitCount, weight, successRate, updatedAt: now };
  });
  return { ...memory, rules };
}

/**
 * Adds or strengthens a learned rule extracted from user review comments.
 * Prevents duplicate bloat by merging similar rules (Token Optimization!).
 */
export function upsertLearnedRule(
  memory: MemoryState,
  candidate: {
    archetype: VideoArchetype | "global";
    category: LearnedRule["category"];
    kind: LearnedRule["kind"];
    ruleText: string;
    sourceComment?: string;
  }
): { memory: MemoryState; rule: LearnedRule } {
  const now = new Date().toISOString();
  const normalizedNew = candidate.ruleText.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
  const newWords = new Set(normalizedNew.split(/\s+/).filter((w) => w.length > 3));

  const existing = memory.rules.find((r) => {
    if (r.category !== candidate.category || r.kind !== candidate.kind) return false;
    const existingWords = r.ruleText
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 3);
    const overlap = existingWords.filter((w) => newWords.has(w)).length;
    return overlap >= Math.max(3, Math.floor(existingWords.length * 0.55));
  });

  if (existing) {
    const updated: LearnedRule = {
      ...existing,
      archetype: candidate.archetype === "global" ? "global" : existing.archetype,
      weight: Number(Math.min(5.0, Math.max(4.1, existing.weight + 0.55)).toFixed(2)),
      ruleText: candidate.ruleText.slice(0, 140),
      sourceComment: candidate.sourceComment || existing.sourceComment,
      updatedAt: now,
    };
    return {
      rule: updated,
      memory: {
        ...memory,
        rules: memory.rules.map((r) => (r.id === existing.id ? updated : r)),
      },
    };
  }

  const created: LearnedRule = {
    id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    archetype: candidate.archetype,
    category: candidate.category,
    kind: candidate.kind,
    ruleText: candidate.ruleText.slice(0, 140),
    weight: 4.1,
    hitCount: 1,
    successRate: 0.95,
    sourceComment: candidate.sourceComment,
    createdAt: now,
    updatedAt: now,
  };

  // Demote conflicting older rules in the same category when user issues a new correction
  // (e.g., switching from "faster/glitch" to "smooth ken_burns_zoom, no bouncing")
  const demotedRules = memory.rules.map((r) => {
    if (r.category === candidate.category && r.id !== created.id) {
      return { ...r, weight: Number(Math.max(1.0, r.weight - 0.85).toFixed(2)) };
    }
    return r;
  });

  return {
    rule: created,
    memory: {
      ...memory,
      rules: [created, ...demotedRules],
    },
  };
}

export function fallbackExtractRuleFromComment(
  comment: string,
  archetype: VideoArchetype
): {
  archetype: VideoArchetype | "global";
  category: LearnedRule["category"];
  kind: LearnedRule["kind"];
  ruleText: string;
} {
  const lower = comment.toLowerCase();
  let category: LearnedRule["category"] = "visuals";
  if (/(voice|audio|fast|slow|tone|narrat|speech|sound)/.test(lower)) category = "voiceover";
  else if (/(caption|subtitle|text|font|read|word)/.test(lower)) category = "captions";
  else if (/(anim|motion|zoom|pan|transition|shake|static|boring)/.test(lower)) category = "animation";
  else if (/(hook|start|first|opening|scroll|boring)/.test(lower)) category = "hook";
  else if (/(pace|cut|long|short|duration|timing)/.test(lower)) category = "pacing";

  const isNegative = /(too|don't|never|stop|bad|wrong|slow|boring|block|ugly|fix|remove|avoid|not)/.test(lower);
  const cleaned = comment.replace(/\s+/g, " ").trim().slice(0, 105);

  return {
    archetype,
    category,
    kind: isNegative ? "avoid_mistake" : "prefer",
    ruleText: isNegative ? `Fix mistake: ${cleaned}` : `Prefer user style: ${cleaned}`,
  };
}

export function computeWordTimings(voiceoverText: string, startSec: number, durationSec: number, emphasisWords: string[]) {
  const words = voiceoverText.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const emphSet = new Set(emphasisWords.map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "")));

  // Phonetic/punctuation weight so longer words and clause boundaries track real speech cadence
  const weights = words.map((word) => {
    const cleanLen = Math.max(2, word.replace(/[^a-zA-Z0-9]/g, "").length);
    const pauseBoost = /[.!?]$/.test(word) ? 3.2 : /[,;:—]$/.test(word) ? 1.8 : 0.0;
    return cleanLen + pauseBoost;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || words.length;

  let cursor = startSec;
  return words.map((word, idx) => {
    const clean = word.toLowerCase().replace(/[^a-z0-9]/g, "");
    const slice = idx === words.length - 1 ? Math.max(0.08, startSec + durationSec - cursor) : (durationSec * weights[idx]) / totalWeight;
    const wStart = Number(cursor.toFixed(2));
    const wEnd = Number((cursor + slice).toFixed(2));
    cursor += slice;
    return {
      word,
      startSec: wStart,
      endSec: wEnd,
      isEmphasis: emphSet.has(clean),
    };
  });
}

export function recalculateSceneTimeline(project: VideoProject): VideoProject {
  const rawTotal = project.scenes.reduce(
    (acc, s) => acc + Math.max(1.8, Math.min(25.0, s.durationSec), s.audioDurationSec ? s.audioDurationSec + 0.1 : 0),
    0
  );
  const maxDur = project.targetDurationSec;
  const scaleFactor =
    maxDur && maxDur > 4 && rawTotal > maxDur ? maxDur / rawTotal : 1.0;

  let cursor = 0;
  const scenes = project.scenes.map((scene, index) => {
    const audioFloor = scene.audioDurationSec ? Number((scene.audioDurationSec + 0.1).toFixed(2)) : 1.8;
    const baseDur = Math.max(audioFloor, Math.min(25.0, scene.durationSec));
    // Never shrink a scene shorter than its spoken audio file (prevents cross-scene audio/visual bleed)
    const scaled = scaleFactor < 1.0 ? Number((baseDur * scaleFactor).toFixed(2)) : Number(baseDur.toFixed(2));
    const duration = Math.max(audioFloor, scaled);
    const startSec = Number(cursor.toFixed(2));
    const endSec = Number((cursor + duration).toFixed(2));
    cursor = endSec;
    return {
      ...scene,
      index,
      durationSec: duration,
      startSec,
      endSec,
      wordTimings: computeWordTimings(scene.voiceoverText, startSec, duration, scene.emphasisWords || []),
    };
  });

  return {
    ...project,
    scenes,
    totalDurationSec: Number(cursor.toFixed(2)),
    updatedAt: new Date().toISOString(),
  };
}
