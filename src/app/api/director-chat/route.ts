import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { appendAuditFix } from "@/lib/audit";
import { requireAuth } from "@/lib/auth";
import { submitVdpdHumanFeedback } from "@/lib/intelligence-client";
import {
  applyBanditReward,
  computeWordTimings,
  recalculateSceneTimeline,
  reinforceAppliedRules,
  upsertLearnedRule,
} from "@/lib/rl-engine";
import { applyVoiceoverFeedbackFix } from "@/lib/script-fixer";
import { isOwnerAuthorized, readDb, updateProjectAtomic, writeDb } from "@/lib/storage";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import {
  executeGeminiWithKeyFailover,
  getCachedGeminiOutput,
  getGeminiApiKeys,
  updateGeminiCache,
} from "@/lib/gemini-cache";
import { extractKeywordsWithGeminiCached } from "@/lib/keyword-parser-cache";
import { selectTopKCompactRules } from "@/lib/token-optimizer";
import { attachWebVisualsToScenesWithAudit } from "@/lib/visual-fetcher";
import { synthesizeProjectVoiceovers, synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import {
  EXPLAINER_MOTIFS,
  type AnimationPreset,
  type CaptionStyle,
  type ExplainerMotif,
  type FeedbackComment,
  type FramePin,
  type VideoProject,
  type VideoScene,
  type VoiceMood,
} from "@/types/studio";

function getGeminiEndpoint(): string {
  return getEnvUrl("GEMINI_API_BASE_URL");
}

interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

interface ScenePatchItem {
  sceneIndex: number;
  voiceoverText?: string;
  headlineText?: string;
  animation?: AnimationPreset;
  motionIntensity?: number;
  durationSec?: number;
  searchKeywords?: string;
  visualPrompt?: string;
  motif?: ExplainerMotif;
  preferCanvasDiagram?: boolean;
  imageFitMode?: "cover" | "contain_ambient";
  refreshVisual?: boolean;
  hideOverlays?: boolean;
  referenceImageId?: string | null;
  calloutTag?: string;
}

interface DirectorActionResponse {
  reply: string;
  shouldEditVideo: boolean;
  globalChanges?: {
    voiceMood?: VoiceMood;
    voiceSpeed?: number;
    captionStyle?: CaptionStyle;
    captionPosition?: "lower_safe" | "center_punch";
    captionSize?: "medium" | "large";
    palette?: [string, string, string];
    animation?: AnimationPreset;
    motionIntensity?: number;
    imageFitMode?: "cover" | "contain_ambient";
    hideOverlays?: boolean;
    refreshAllVisuals?: boolean;
  };
  scenePatches?: ScenePatchItem[];
  learnedPreferences?: Array<{
    category: "hook" | "animation" | "voiceover" | "captions" | "visuals" | "pacing";
    kind: "prefer" | "avoid_mistake";
    ruleText: string;
  }>;
}

function extractJson(raw: string): DirectorActionResponse | null {
  try {
    return JSON.parse(raw.trim()) as DirectorActionResponse;
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1)) as DirectorActionResponse;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function computeChatCacheHash(
  archetype: string,
  pins: FramePin[],
  message: string
): string {
  const normalized = JSON.stringify({
    a: archetype,
    p: pins.map((p) => `${p.sceneIndex}:${p.y < 26 ? "T" : p.y > 64 ? "B" : "M"}`),
    m: message.toLowerCase().replace(/\s+/g, " ").trim(),
  });
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 20);
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      message?: string;
      projectId?: string;
      pins?: FramePin[];
      history?: ChatTurn[];
    };

    const message = (body.message || "").trim();
    const pins = Array.isArray(body.pins) ? body.pins : [];

    if (!message && pins.length === 0) {
      return NextResponse.json({ error: "Message or frame pin is required." }, { status: 400 });
    }

    const effectiveMsg =
      message || `Fix the ${pins.length} pinned frame(s) to improve motion, visuals, and clarity.`;

    const db = readDb(clientId);
    if (!db.chatCache) db.chatCache = {};

    const projIdx = body.projectId ? db.projects.findIndex((p) => p.id === body.projectId) : -1;
    let project: VideoProject | null = projIdx >= 0 ? db.projects[projIdx] : null;
    if (project && !isOwnerAuthorized(project.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }

    const { compactBlock } = project
      ? selectTopKCompactRules(db.memory.rules, project.archetype, 4, 4)
      : { compactBlock: "" };

    const pinsSummary =
      pins.length > 0
        ? pins
          .map(
            (p) =>
              `Pin #${p.number}: Scene #${p.sceneIndex + 1} @ ${p.timestampSec.toFixed(1)}s (pos x=${Math.round(p.x)}%, y=${Math.round(p.y)}%; region=${p.y < 26 ? "TOP_HEADLINE" : p.y > 64 ? "LOWER_CAPTIONS" : "CENTER_VISUAL"})`
          )
          .join("\n")
        : "None";

    const cacheKey = computeChatCacheHash(project?.archetype || "global", pins, effectiveMsg);
    let directive: DirectorActionResponse | null = null;
    let cacheHit = false;

    // 1. Check Token-Optimized Chat Cache first (avoids duplicate Gemini calls)
    if (!/(suggest|ideas|hooks)/.test(effectiveMsg.toLowerCase())) {
      if (db.chatCache[cacheKey]) {
        directive = db.chatCache[cacheKey].directive as DirectorActionResponse;
        cacheHit = true;
      } else {
        const unifiedHit = getCachedGeminiOutput<DirectorActionResponse>("director_chat", cacheKey);
        if (unifiedHit.hit && unifiedHit.entry?.output) {
          directive = unifiedHit.entry.output;
          cacheHit = true;
        }
      }
    }

    // 2. Call Gemini API with compact token-optimized context if not cached
    const apiKey = getEnvVar("GEMINI_API_KEY") || "";
    const keys = getGeminiApiKeys();
    const model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";

    if (!directive && keys.length > 0) {
      try {
        const compactProject = project
          ? JSON.stringify({
            title: project.title,
            voiceMood: project.voiceover.mood,
            captionStyle: project.captionStyle,
            scenes: project.scenes.map((s) => ({
              i: s.index,
              vo: s.voiceoverText.slice(0, 90),
              head: s.headlineText,
              anim: s.animation,
            })),
          })
          : "No active video.";

        const historyLines = (body.history || [])
          .slice(-4)
          .map((h) => `${h.role === "user" ? "U" : "D"}:${h.text.slice(0, 120)}`)
          .join("\n");

        const systemPrompt =
          "You are an AI Video Director. Understand every numbered Pin (#1, #2...) and what the user is complaining about (bouncing->use smooth ken_burns_zoom/cinematic_push, unwanted logo/overlay->hideOverlays:true & refreshVisual:true, irrelevant image->refreshVisual:true & better searchKeywords/visualPrompt/motif, dark theme->palette:['#e0f2fe','#38bdf8','#0284c7'], clipped captions->captionSize:'medium'). " +
          "Return ONLY JSON: { " +
          '"reply": string, ' +
          '"shouldEditVideo": boolean, ' +
          '"globalChanges": { "voiceMood"?: "energetic"|"storyteller"|"authoritative"|"warm"|"dramatic", "voiceSpeed"?: number, "captionStyle"?: "hormozi_pop"|"neon_cyber"|"minimal_editorial"|"bold_highlighter", "captionPosition"?: "lower_safe"|"center_punch", "captionSize"?: "medium"|"large", "palette"?: [string, string, string], "animation"?: "ken_burns_zoom"|"cinematic_push"|"parallax_pan_left"|"parallax_pan_right"|"whip_zoom_punch"|"floating_3d_tilt"|"glitch_pulse", "motionIntensity"?: number, "hideOverlays"?: boolean, "refreshAllVisuals"?: boolean }, ' +
          `"scenePatches": [{ "sceneIndex": number, "voiceoverText"?: string, "headlineText"?: string, "animation"?: same enum, "motionIntensity"?: number, "searchKeywords"?: string, "motif"?: "${EXPLAINER_MOTIFS.join("|")}", "preferCanvasDiagram"?: boolean, "visualPrompt"?: string, "refreshVisual"?: boolean, "hideOverlays"?: boolean, "referenceImageId"?: string|null }], ` +
          '"learnedPreferences": [{ "category": "hook"|"animation"|"voiceover"|"captions"|"visuals"|"pacing", "kind": "prefer"|"avoid_mistake", "ruleText": string(<=16 words) }] ' +
          "}";

        const userContent = [
          `VIDEO:${compactProject}`,
          `PINS:\n${pinsSummary}`,
          compactBlock ? `RULES:\n${compactBlock}` : "",
          historyLines ? `HIST:\n${historyLines}` : "",
          `REQ:${effectiveMsg}`,
        ]
          .filter(Boolean)
          .join("\n");

        const execRes = await executeGeminiWithKeyFailover({
          url: `${getGeminiEndpoint()}/${model}:generateContent`,
          model,
          source: "api/director-chat",
          timeoutMs: 11000,
          body: {
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: userContent }] }],
            generationConfig: {
              temperature: 0.4,
              responseMimeType: "application/json",
            },
          },
        });
        const raw = execRes.rawText;
        if (execRes.ok) {
          const outer = JSON.parse(raw) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const innerText = outer.candidates?.[0]?.content?.parts?.[0]?.text;
          if (innerText) {
            directive = extractJson(innerText);
            if (directive) {
              db.chatCache[cacheKey] = {
                hash: cacheKey,
                directive,
                createdAt: new Date().toISOString(),
              };
              updateGeminiCache({
                kind: "director_chat",
                keyPayload: cacheKey,
                queryText: `${project?.title || "global"} ${effectiveMsg}`,
                output: directive,
                model,
              });
            }
          }
        }
      } catch {
        // fallback to semantic local directive
      }
    }

    // 3. Semantic Local Fallback (when Gemini times out/offline) — also cached!
    if (!directive) {
      directive = buildLocalMultiPinDirective(effectiveMsg, project, pins);
      db.chatCache[cacheKey] = {
        hash: cacheKey,
        directive,
        createdAt: new Date().toISOString(),
      };
    }

    let videoUpdated = false;
    let mlVdpdSyncedCount = 0;
    const newComments: FeedbackComment[] = [];

    if (project && directive.shouldEditVideo) {
      const priorScenes: VideoScene[] = [...project.scenes];
      let nextScenes: VideoScene[] = [...project.scenes];
      const nextVoiceMood = directive.globalChanges?.voiceMood || project.voiceover.mood;
      const nextVoiceSpeed = Math.max(
        0.88,
        Math.min(1.12, Number(directive.globalChanges?.voiceSpeed || project.voiceover.speed || 1.0))
      );
      const voiceSettingsChanged =
        Boolean(directive.globalChanges?.voiceMood) ||
        Boolean(directive.globalChanges?.voiceSpeed);

      if (directive.globalChanges?.animation) {
        const anim = directive.globalChanges.animation;
        const intensity = directive.globalChanges.motionIntensity ?? 1.05;
        nextScenes = nextScenes.map((s) => ({
          ...s,
          animation: anim,
          motionIntensity: intensity,
        }));
      }
      if (directive.globalChanges?.hideOverlays) {
        nextScenes = nextScenes.map((s) => ({ ...s, hideOverlays: true }));
      }
      if (directive.globalChanges?.imageFitMode) {
        const fit = directive.globalChanges.imageFitMode;
        nextScenes = nextScenes.map((s) => ({ ...s, imageFitMode: fit }));
      }
      if (directive.globalChanges?.palette) {
        const pal = directive.globalChanges.palette;
        nextScenes = nextScenes.map((s) => ({ ...s, palette: pal }));
      }

      const modifiedAudioSceneIndices = new Set<number>();
      const scenesNeedingVisualRefresh = new Set<number>();

      if (directive.globalChanges?.refreshAllVisuals) {
        nextScenes.forEach((_, idx) => scenesNeedingVisualRefresh.add(idx));
      }

      const patches = Array.isArray(directive.scenePatches) ? directive.scenePatches : [];
      // Safety net: if user feedback targets leaked directives/unwanted spoken phrases, guarantee voiceover cleanup even on cached/Gemini directives
      nextScenes.forEach((sc, idx) => {
        const voFix = applyVoiceoverFeedbackFix(sc, effectiveMsg);
        if (voFix.shouldFixVoiceover && voFix.changed) {
          const existing = patches.find((p) => p.sceneIndex === idx);
          if (existing) {
            if (!existing.voiceoverText) existing.voiceoverText = voFix.voiceoverText;
            if (!existing.headlineText && voFix.extractedEndText) existing.headlineText = voFix.extractedEndText;
          } else {
            patches.push({
              sceneIndex: idx,
              voiceoverText: voFix.voiceoverText,
              headlineText: voFix.extractedEndText || undefined,
            });
          }
        }
      });

      for (const sp of patches) {
        const idx = Math.max(0, Math.min(nextScenes.length - 1, sp.sceneIndex));
        const orig = nextScenes[idx];
        if (sp.voiceoverText && sp.voiceoverText !== orig.voiceoverText) {
          modifiedAudioSceneIndices.add(idx);
        }
        if (sp.refreshVisual || (sp.searchKeywords && sp.searchKeywords !== orig.searchKeywords)) {
          scenesNeedingVisualRefresh.add(idx);
        }

        const validMotifs = new Set<string>(EXPLAINER_MOTIFS);
        nextScenes[idx] = {
          ...orig,
          voiceoverText: sp.voiceoverText || orig.voiceoverText,
          headlineText: sp.headlineText ? sp.headlineText.slice(0, 56) : orig.headlineText,
          animation: sp.animation || orig.animation,
          motionIntensity: sp.motionIntensity ?? orig.motionIntensity,
          durationSec: sp.durationSec || orig.durationSec,
          searchKeywords: sp.searchKeywords || orig.searchKeywords,
          motif: sp.motif && validMotifs.has(sp.motif) ? sp.motif : orig.motif,
          preferCanvasDiagram: sp.preferCanvasDiagram ?? orig.preferCanvasDiagram,
          visualPrompt: sp.visualPrompt || orig.visualPrompt,
          imageFitMode: sp.imageFitMode || orig.imageFitMode,
          hideOverlays: sp.hideOverlays ?? orig.hideOverlays,
          referenceImageId:
            sp.referenceImageId !== undefined ? sp.referenceImageId : orig.referenceImageId,
          calloutTag: sp.calloutTag !== undefined ? sp.calloutTag : orig.calloutTag,
        };
      }

      // Regenerate relevant 9:16 visuals for any scene marked for refresh
      let refreshedImageSources: Record<string, string> = {};
      if (scenesNeedingVisualRefresh.size > 0) {
        const projTitle = project.title;
        const indices = Array.from(scenesNeedingVisualRefresh);
        const rawToRefresh = indices.map((i) => nextScenes[i]);
        const kwRes = await extractKeywordsWithGeminiCached(projTitle, rawToRefresh, false);
        const refreshed = await attachWebVisualsToScenesWithAudit(
          kwRes.scenes,
          true,
          projTitle,
          true
        );
        refreshedImageSources = refreshed.imageSources;
        indices.forEach((sceneIdx, arrIdx) => {
          nextScenes[sceneIdx] = refreshed.scenes[arrIdx];
        });
      }

      // Re-synthesize audio only where needed
      let voiceName = project.voiceover.voiceName;
      let voiceProvider = project.voiceover.provider;
      if (voiceSettingsChanged) {
        const synthAll = await synthesizeProjectVoiceovers(nextScenes, nextVoiceMood, nextVoiceSpeed);
        nextScenes = synthAll.scenes;
        voiceName = synthAll.voiceName;
        voiceProvider = synthAll.provider;
      } else if (modifiedAudioSceneIndices.size > 0) {
        await Promise.all(
          Array.from(modifiedAudioSceneIndices).map(async (idx) => {
            const target = nextScenes[idx];
            const synthOne = await synthesizeSceneVoiceover({
              sceneId: target.id,
              text: target.voiceoverText,
              emphasisWords: target.emphasisWords,
              mood: nextVoiceMood,
              speed: nextVoiceSpeed,
            });
            const nextVoice = target.voiceoverText;
            const nextDur =
              synthOne.durationSec && synthOne.durationSec > 1.2
                ? Math.max(2.0, Number((synthOne.durationSec + 0.12).toFixed(2)))
                : target.durationSec;
            nextScenes[idx] = {
              ...target,
              audioUrl: synthOne.audioUrl ?? target.audioUrl,
              audioDurationSec: synthOne.durationSec ?? target.audioDurationSec,
              durationSec: nextDur,
              wordTimings:
                synthOne.wordTimings && synthOne.wordTimings.length > 0
                  ? synthOne.wordTimings.map((wt) => ({
                    ...wt,
                    startSec: Number(((target.startSec || 0) + wt.startSec).toFixed(3)),
                    endSec: Number(((target.startSec || 0) + wt.endSec).toFixed(3)),
                  }))
                  : computeWordTimings(nextVoice, target.startSec || 0, nextDur, target.emphasisWords || []),
            };
          })
        );
      }

      project = recalculateSceneTimeline({
        ...project,
        captionStyle: directive.globalChanges?.captionStyle || project.captionStyle,
        captionPosition: directive.globalChanges?.captionPosition || project.captionPosition,
        captionSize: directive.globalChanges?.captionSize || project.captionSize,
        voiceover: {
          ...project.voiceover,
          mood: nextVoiceMood,
          speed: nextVoiceSpeed,
          voiceName,
          provider: voiceProvider,
        },
        scenes: nextScenes,
        hookScore: Math.min(99, project.hookScore + 1),
      });

      project = await updateProjectAtomic(
        project.id,
        (latest) => ({
          ...project!,
          revision: latest.revision,
        }),
        { ownerClientId: clientId }
      );
      db.projects[projIdx] = project;
      videoUpdated = true;

      let nextMem = applyBanditReward(db.memory, project.armId, pins.length > 0 ? -0.15 : 0.35);
      nextMem = reinforceAppliedRules(nextMem, project.appliedRuleIds, 0.25);

      for (const pref of directive.learnedPreferences || []) {
        if (!pref.ruleText) continue;
        // Studio-wide visual, caption, and anti-shake rules apply globally across all video types
        const isGlobalScope =
          pref.category === "captions" ||
          pref.category === "visuals" ||
          /(bounc|shake|logo|overlay|contain_ambient|full image|dark|bright|wrap|clip)/.test(
            pref.ruleText.toLowerCase()
          );
        const res = upsertLearnedRule(nextMem, {
          archetype: isGlobalScope ? "global" : project.archetype,
          category: pref.category,
          kind: pref.kind,
          ruleText: pref.ruleText,
          sourceComment: effectiveMsg,
        });
        nextMem = res.memory;
      }

      for (const pin of pins) {
        const matchedScene = project.scenes[pin.sceneIndex] || project.scenes[0];
        newComments.push({
          id: `cmt-${Date.now().toString(36)}-${pin.number}`,
          projectId: project.id,
          sceneId: matchedScene.id,
          timestampSec: Number(pin.timestampSec.toFixed(2)),
          pinX: Math.round(pin.x),
          pinY: Math.round(pin.y),
          comment: `Pin #${pin.number}: ${effectiveMsg}`,
          severity: "minor",
          status: "fixed",
          fixSummary: `Fixed Scene #${pin.sceneIndex + 1} via AI Director Chat`,
          createdAt: new Date().toISOString(),
        });
      }
      if (newComments.length > 0) {
        nextMem.comments = [...newComments, ...nextMem.comments].slice(0, 80);
      }

      nextMem.totalFixesApplied += Math.max(1, pins.length);
      db.memory = nextMem;
      writeDb(db);
      appendAuditFix({
        projectId: project.id,
        userMessage: effectiveMsg,
        pins,
        directorReply: directive.reply,
        learnedRulesAdded: (directive.learnedPreferences || []).map((p) => p.ruleText),
        updatedProject: project,
        refreshedImageSources,
      });

      // Sync Director Chat & Frame Pin feedback into FastAPI ML VDPD dataset
      const syncedProject = project;
      const targetSceneIndices = Array.from(
        new Set<number>([
          ...pins.map((p) => p.sceneIndex),
          ...(directive.scenePatches || []).map((sp) => sp.sceneIndex),
          ...Array.from(scenesNeedingVisualRefresh),
        ])
      ).filter((idx) => idx >= 0 && idx < syncedProject.scenes.length);
      if (targetSceneIndices.length === 0 && syncedProject.scenes.length > 0) {
        targetSceneIndices.push(0);
      }

      const lowerMsg = effectiveMsg.toLowerCase();
      const inferredReasons: string[] = [];
      if (/(irrelevant|not relevant|wrong|unrelated|relkevant)/.test(lowerMsg)) inferredReasons.push("wrong_subject");
      if (/(logo|watermark|badge)/.test(lowerMsg)) inferredReasons.push("unwanted_text_or_watermark");
      if (/(crop|fit|full image|card|background color|dark|blur)/.test(lowerMsg)) inferredReasons.push("poor_composition");
      if (/(bounc|shake|speed|caption|stripped)/.test(lowerMsg)) inferredReasons.push("poor_visual_clarity");
      if (inferredReasons.length === 0) inferredReasons.push("does_not_match_narration");

      const syncResults = await Promise.allSettled(
        targetSceneIndices.map((idx) => {
          const oldSc = priorScenes[idx] || syncedProject.scenes[idx];
          const newSc = syncedProject.scenes[idx];
          const oldDesc = `${oldSc.headlineText} ${oldSc.searchKeywords || ""}`.trim();
          const newDesc = `${newSc.headlineText} ${newSc.searchKeywords || ""} ${(newSc.sceneImages || []).map((m) => m.keywords).join(" ")}`.trim();
          const visualReplaced = oldSc.generatedImageUrl !== newSc.generatedImageUrl || scenesNeedingVisualRefresh.has(idx);

          return submitVdpdHumanFeedback({
            topic: syncedProject.title,
            scriptSentence: newSc.voiceoverText,
            sceneRole: newSc.beatType,
            visualCandidates: [
              {
                candidate_id: "prior_scene_visual",
                visual_type: oldSc.mlDecision?.visual_plan?.visual_type || "photorealistic",
                description: oldDesc,
                human_relevance: 2,
                human_aesthetic: 2,
                human_clarity: 2,
              },
              ...(visualReplaced
                ? [
                  {
                    candidate_id: "director_fixed_visual",
                    visual_type: newSc.mlDecision?.visual_plan?.visual_type || "photorealistic",
                    description: newDesc,
                    human_relevance: 5,
                    human_aesthetic: 4,
                    human_clarity: 5,
                  },
                ]
                : []),
            ],
            selectedCandidate: visualReplaced ? "director_fixed_visual" : "prior_scene_visual",
            rejectedCandidates: visualReplaced ? ["prior_scene_visual"] : [],
            rejectionReasons: inferredReasons,
            preferenceReason: `AI Director fix: ${effectiveMsg.slice(0, 180)}`,
            replacementPrompt: newSc.visualPrompt,
            approvedFinalScene: true,
            regenerationRequired: visualReplaced,
          });
        })
      );
      mlVdpdSyncedCount = syncResults.filter((r) => r.status === "fulfilled").length;
    } else {
      writeDb(db);
    }

    return NextResponse.json({
      reply: directive.reply,
      videoUpdated,
      cacheHit,
      mlVdpdSyncedCount,
      focusTimestampSec: pins[0]?.timestampSec,
      project: videoUpdated ? project : undefined,
      memory: videoUpdated ? db.memory : undefined,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Director chat failed" },
      { status: 500 }
    );
  }
}

/**
 * Splits multi-line / numbered pin complaints (#1..., #2..., #3..., #4...)
 * and maps each complaint to the exact surgical fix so visible changes happen immediately.
 */
function buildLocalMultiPinDirective(
  message: string,
  project: VideoProject | null,
  pins: FramePin[]
): DirectorActionResponse {
  const lower = message.toLowerCase();

  const isQuestionOnly =
    pins.length === 0 &&
    (!project ||
      (/(\bhook\b|\bideas?\b|\bsuggest\b|\bwhat should\b|\bwhy\b|\bexplain\b|\bhelp me\b|\bbrainstorm\b)/.test(
        lower
      ) &&
        !/(change|fix|make|update|faster|slower|bounc|shake|logo|irrelevant|not relevant|caption|strip|voice|scene|ref|image)/.test(
          lower
        )));

  if (isQuestionOnly) {
    const titleHint = project ? ` for "${project.title}"` : "";
    return {
      shouldEditVideo: false,
      reply:
        `Here are 3 strong angles${titleHint}:\n\n` +
        `1. Curiosity Gap Hook: "Wait—90% of people get this backwards. Watch what happens in 3 seconds."\n` +
        `2. Visual Proof First: Start directly on your sharpest visual with a bold 3-word headline.\n` +
        `3. Direct Challenge: "Stop scrolling if you want to master this in 20 seconds."\n\n` +
        `Pause the video and drop pins on any frame to fix visuals, pacing, or captions.`,
    };
  }

  const globalChanges: DirectorActionResponse["globalChanges"] = {};
  const learnedPreferences: NonNullable<DirectorActionResponse["learnedPreferences"]> = [];
  const appliedActions: string[] = [];

  // Parse per-pin segments if user wrote #1 ..., #2 ..., #3 ..., #4 ...
  const segmentsByPin = new Map<number, string>();
  const lines = message.split(/\n+/);
  for (const line of lines) {
    const m = /#(\d+)\b/.exec(line);
    if (m) {
      const pinNum = Number(m[1]);
      segmentsByPin.set(pinNum, `${segmentsByPin.get(pinNum) || ""} ${line}`.toLowerCase());
    }
  }

  // Global complaints
  if (/(bounc|shake|shaking|jitter|wobbl|dizzy)/.test(lower)) {
    globalChanges.animation = "ken_burns_zoom";
    globalChanges.motionIntensity = 1.0;
    appliedActions.push("replaced bouncing/shake motion with smooth cinematic zoom across scenes");
    learnedPreferences.push({
      category: "animation",
      kind: "avoid_mistake",
      ruleText: "Avoid screen bouncing or shake; use smooth ken_burns_zoom or cinematic_push.",
    });
  }

  if (/(logo|watermark|overlay|badge|not needed)/.test(lower)) {
    globalChanges.hideOverlays = true;
    appliedActions.push("removed unwanted overlay badges/logos");
    learnedPreferences.push({
      category: "visuals",
      kind: "avoid_mistake",
      ruleText: "Avoid distracting corner badges, logos, or watermarks on video frames.",
    });
  }

  if (/(background color|middle|card|box|full screen|edge to edge|full-bleed)/.test(lower)) {
    globalChanges.imageFitMode = "cover";
    appliedActions.push("switched all scenes to edge-to-edge full-bleed 9:16 framing");
    learnedPreferences.push({
      category: "visuals",
      kind: "prefer",
      ruleText: "Always render full-bleed edge-to-edge 9:16 visuals with no middle card or colored frame.",
    });
  } else if (/(uncropped wide photo)/.test(lower)) {
    globalChanges.imageFitMode = "contain_ambient";
    appliedActions.push("switched image framing to show the uncropped wide photo");
  }

  if (/(dark color|not readable|captions? text|caption color|contrast)/.test(lower)) {
    globalChanges.captionStyle = "hormozi_pop";
    globalChanges.captionSize = "large";
    appliedActions.push("switched spoken captions to bright white-on-blue high-contrast text");
    learnedPreferences.push({
      category: "captions",
      kind: "avoid_mistake",
      ruleText: "Avoid dark spoken caption text; use bright white high-contrast captions.",
    });
  } else if (/(caption|stripped|cut off|clipped|long text)/.test(lower)) {
    globalChanges.captionSize = "medium";
    globalChanges.captionPosition = "lower_safe";
    appliedActions.push("switched captions to multi-line auto-fit so long text is never stripped");
    learnedPreferences.push({
      category: "captions",
      kind: "avoid_mistake",
      ruleText: "Wrap long captions cleanly onto 2 lines inside safe width; never clip words.",
    });
  }

  if (/(bright|brighter|light theme|lighter|dark theme|always dark|too dark)/.test(lower)) {
    globalChanges.palette = ["#e0f2fe", "#38bdf8", "#0284c7"];
    appliedActions.push("upgraded visual backdrops to bright luminous studio lighting");
    learnedPreferences.push({
      category: "visuals",
      kind: "prefer",
      ruleText: "Prefer bright luminous studio/sky lighting rather than heavy dark backgrounds.",
    });
  }

  if (/(images? chosen are not relevant|not relevant|irrelevant|not appealing|better (?:images?|photos?|visuals?)|replace (?:all )?(?:images?|photos?|visuals?)|change (?:all )?(?:images?|photos?|visuals?)|plain (?:image|photo|visual)|relkevant|relev|how is img|img\s*\d+|no .* (?:img|image|photo|visual)|random)/.test(lower)) {
    if (pins.length === 0) {
      globalChanges.refreshAllVisuals = true;
    }
    appliedActions.push("regenerated context-matched 9:16 visuals for the scene");
    learnedPreferences.push({
      category: "visuals",
      kind: "avoid_mistake",
      ruleText: "Always generate or fetch visuals strictly matching the script scene context.",
    });
  }

  if (/(energetic|excited|hype|upbeat)/.test(lower)) {
    globalChanges.voiceMood = "energetic";
    appliedActions.push("switched voiceover to Energetic Explainer");
  } else if (/(story|calm|warm|friendly)/.test(lower)) {
    globalChanges.voiceMood = "storyteller";
    appliedActions.push("switched voiceover to Warm Storyteller");
  } else if (/(dramatic|deep|serious|cinematic)/.test(lower)) {
    globalChanges.voiceMood = "dramatic";
    appliedActions.push("switched voiceover to Deep Dramatic");
  }

  if (/(neon|cyber|futuristic)/.test(lower)) {
    globalChanges.captionStyle = "neon_cyber";
    appliedActions.push("switched captions to Neon Cyber");
  } else if (/(highlight|yellow)/.test(lower)) {
    globalChanges.captionStyle = "bold_highlighter";
    appliedActions.push("switched captions to Bold Highlighter");
  }

  const scenePatches: ScenePatchItem[] = [];
  if (project) {
    const handledIndices = new Set<number>();

    for (const pin of pins) {
      if (handledIndices.has(pin.sceneIndex)) continue;
      handledIndices.add(pin.sceneIndex);

      const seg = segmentsByPin.get(pin.number) || lower;
      const orig = project.scenes[pin.sceneIndex];
      if (!orig) continue;

      const patch: ScenePatchItem = { sceneIndex: pin.sceneIndex };

      if (/(bounc|shake|shaking|jitter)/.test(seg)) {
        patch.animation = "ken_burns_zoom";
        patch.motionIntensity = 1.0;
      } else if (/(faster|punchier|speed)/.test(seg)) {
        patch.animation = "whip_zoom_punch";
        patch.motionIntensity = 1.15;
      }

      if (/(full image|not visible|cropped)/.test(seg)) {
        patch.imageFitMode = "contain_ambient";
        patch.animation = "ken_burns_zoom";
        patch.motionIntensity = 1.0;
      }

      if (/(logo|not needed|remove|why is|irrelevant|not relevant|plain image|relkevant|relev|image|appealing)/.test(seg)) {
        patch.hideOverlays = true;
        patch.refreshVisual = true;
        patch.visualPrompt = `3D cinematic 9:16 scene for "${project.title}": ${orig.animationNotes?.join(", ") || orig.voiceoverText}. Detailed, atmospheric, no logos, no watermarks, no text.`;
      }

      if (/(ref|reference)/.test(seg) && project.referenceImages.length > 0) {
        patch.referenceImageId = project.referenceImages[0].id;
      }

      const voFix = applyVoiceoverFeedbackFix(orig, seg);
      if (voFix.changed) {
        patch.voiceoverText = voFix.voiceoverText;
        if (voFix.extractedEndText) patch.headlineText = voFix.extractedEndText;
        appliedActions.push(`cleaned non-script directions from Scene #${pin.sceneIndex + 1} voiceover and re-synced audio`);
        learnedPreferences.push({
          category: "voiceover",
          kind: "avoid_mistake",
          ruleText: "Never speak visual or end-with-text instructions aloud in narration.",
        });
      }

      scenePatches.push(patch);
    }

    // Also inspect unpinned feedback targeting leaked directives across scenes (e.g. "dont say end with text")
    const unpinnedVoTest = applyVoiceoverFeedbackFix(
      { voiceoverText: "probe", headlineText: "", endScreenText: "" },
      message
    );
    if (pins.length === 0 && unpinnedVoTest.shouldFixVoiceover) {
      project.scenes.forEach((sc, idx) => {
        const voFix = applyVoiceoverFeedbackFix(sc, message);
        if (voFix.changed) {
          scenePatches.push({
            sceneIndex: idx,
            voiceoverText: voFix.voiceoverText,
            headlineText: voFix.extractedEndText || undefined,
          });
          appliedActions.push(`cleaned Scene #${idx + 1} spoken voiceover and re-synced audio`);
        }
      });
      if (appliedActions.length > 0) {
        learnedPreferences.push({
          category: "voiceover",
          kind: "avoid_mistake",
          ruleText: "Never speak visual or end-with-text instructions aloud in narration.",
        });
      }
    }

    // If user mentioned a specific scene without pins
    if (pins.length === 0) {
      const m = /\b(?:scene|beat)\s*#?(\d+)\b/.exec(lower);
      if (m) {
        const idx = Math.max(0, Math.min(project.scenes.length - 1, Number(m[1]) - 1));
        scenePatches.push({
          sceneIndex: idx,
          animation: /(bounc|shake)/.test(lower) ? "ken_burns_zoom" : "cinematic_push",
          refreshVisual: /(image|visual|logo|relevant)/.test(lower),
          hideOverlays: /(logo|overlay)/.test(lower),
        });
      }
    }
  }

  const summary =
    appliedActions.length > 0
      ? appliedActions.join("; ")
      : `updated ${pins.length > 0 ? `${pins.length} pinned scene(s)` : "the video"}`;

  return {
    shouldEditVideo: true,
    reply: `Done! I ${summary}. The preview has been refreshed and these rules are saved so they won't happen in future videos.`,
    globalChanges: Object.keys(globalChanges).length > 0 ? globalChanges : undefined,
    scenePatches,
    learnedPreferences,
  };
}
