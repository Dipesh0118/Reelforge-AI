import { NextRequest, NextResponse } from "next/server";
import { appendAuditFix } from "@/lib/audit";
import { readPublicVisualAsBase64, saveAssetRecord } from "@/lib/asset-store";
import { requireAuth } from "@/lib/auth";
import { callEvaluateSceneAsset, resolveReferenceDataUrlForMl, submitVdpdHumanFeedback } from "@/lib/intelligence-client";
import { extractKeywordsWithGeminiCached } from "@/lib/keyword-parser-cache";
import {
  applyBanditReward,
  computeWordTimings,
  recalculateSceneTimeline,
  reinforceAppliedRules,
  upsertLearnedRule,
} from "@/lib/rl-engine";
import { applyVoiceoverFeedbackFix } from "@/lib/script-fixer";
import { isOwnerAuthorized, readDb, saveProjectVersion, updateProjectAtomic, writeDb } from "@/lib/storage";
import { buildCanonicalTimeline } from "@/lib/timeline";
import { attachWebVisualsToScenesWithAudit } from "@/lib/visual-fetcher";
import { synthesizeProjectVoiceovers, synthesizeSceneVoiceover } from "@/lib/voiceover-engine";
import type { VideoScene } from "@/types/studio";

/**
 * Human-in-the-Loop Scene Approval / Rejection / VDPD Feedback Route:
 * 1) Persists creator approval/override onto VideoProject (and asset/audit history)
 * 2) Sends verified human preference label to FastAPI POST /api/v1/feedback (VDPD)
 * 3) Optionally triggers immediate replacement regeneration when creator rejects visual.
 */
export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      projectId: string;
      sceneId?: string;
      decision: "approve" | "approve_all" | "reject_all" | "reject_regenerate" | "override_prompt";
      rejectTarget?: "image" | "content" | "both";
      rejectionReasons?: string[];
      preferenceReason?: string;
      replacementPrompt?: string;
      visualCategory?: string;
      humanRelevance?: number;
      humanAesthetic?: number;
      humanClarity?: number;
    };

    const db = readDb(clientId);
    const pIdx = db.projects.findIndex((p) => p.id === body.projectId);
    if (pIdx === -1) {
      return NextResponse.json({ error: "Project not found." }, { status: 404 });
    }

    const project = db.projects[pIdx];
    if (!isOwnerAuthorized(project.ownerClientId, clientId)) {
      return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
    }

    if (body.decision === "approve_all") {
      const nowIso = new Date().toISOString();
      const newlyApproved = project.scenes.filter((s) => s.approvalStatus !== "approved");
      const nextScenes = project.scenes.map((s) =>
        s.approvalStatus === "approved"
          ? s
          : {
              ...s,
              approvalStatus: "approved" as const,
              humanApprovedOverride: {
                approvedBy: clientId || "creator",
                reason: body.preferenceReason || "Bulk creator approval",
                timestamp: nowIso,
              },
            }
      );

      const updatedProject = {
        ...project,
        scenes: nextScenes,
        updatedAt: nowIso,
        intelligenceMeta: project.intelligenceMeta
          ? { ...project.intelligenceMeta, approvedForRender: true }
          : undefined,
      };
      const savedProject = await updateProjectAtomic(
        updatedProject.id,
        (latest) => ({ ...updatedProject, revision: latest.revision }),
        { ownerClientId: clientId }
      );
      const freshDb = readDb();
      freshDb.memory = applyBanditReward(freshDb.memory, project.armId, 0.5);
      freshDb.memory = reinforceAppliedRules(freshDb.memory, project.appliedRuleIds, 0.4);
      writeDb(freshDb);
      db.memory = freshDb.memory;
      db.projects[pIdx] = savedProject;

      appendAuditFix({
        projectId: updatedProject.id,
        userMessage: `Human Review (approve_all) across ${newlyApproved.length} scene(s)`,
        pins: [],
        directorReply: `Approved all ${nextScenes.length} scenes for MP4 export`,
        learnedRulesAdded: [],
        updatedProject,
      });

      let vdpdSavedCount = 0;
      if (newlyApproved.length > 0) {
        const results = await Promise.allSettled(
          newlyApproved.map((sc) =>
            submitVdpdHumanFeedback({
              topic: project.title,
              scriptSentence: sc.voiceoverText,
              sceneRole: sc.mlDecision?.scene_role || sc.beatType,
              emotion: sc.mlDecision?.emotion || "curiosity",
              visualCandidates: [
                {
                  candidate_id: "current_visual",
                  visual_type: sc.mlDecision?.visual_plan?.visual_type || "photorealistic",
                  description: `${sc.headlineText} ${sc.searchKeywords || ""}`.trim(),
                  human_relevance: 5,
                  human_aesthetic: 5,
                  human_clarity: 5,
                  perception_dimensions: sc.evaluationResult?.perception_dimensions,
                },
              ],
              selectedCandidate: "current_visual",
              rejectedCandidates: [],
              rejectionReasons: [],
              preferenceReason: body.preferenceReason || "Bulk creator approval",
              approvedFinalScene: true,
              regenerationRequired: false,
            })
          )
        );
        vdpdSavedCount = results.filter((r) => r.status === "fulfilled").length;
      }

      return NextResponse.json({
        project: updatedProject,
        memory: db.memory,
        approvedCount: newlyApproved.length,
        vdpdSaved: vdpdSavedCount > 0,
      });
    }

    if (body.decision === "reject_all") {
      const rejectTarget = body.rejectTarget || "image";
      const nowIso = new Date().toISOString();
      const userNote = (body.preferenceReason || "").trim();
      const promptHint = (body.replacementPrompt || "").trim();
      saveProjectVersion(project, `Pre-reject-all (${rejectTarget}) snapshot`);

      let workingScenes = [...project.scenes];
      const unlockedIndices = workingScenes
        .map((sc, idx) => (sc.lockedByUser ? -1 : idx))
        .filter((idx) => idx !== -1);

      if (unlockedIndices.length === 0) {
        return NextResponse.json(
          { error: "All scenes are currently locked. Unlock at least one scene before Reject All." },
          { status: 409 }
        );
      }

      // Route A: Content / Narration / Headline fix across unlocked scenes + re-sync audio
      if (rejectTarget === "content" || rejectTarget === "both") {
        let unlockedWorking: VideoScene[] = unlockedIndices.map((idx) => {
          const sc = workingScenes[idx];
          const voFix = applyVoiceoverFeedbackFix(sc, userNote || "fix leaked narration instructions", [
            "does_not_match_narration",
            ...(body.rejectionReasons || []),
          ]);
          const nextVo = voFix.changed ? voFix.voiceoverText : sc.voiceoverText;
          const nextHeadline = voFix.extractedEndText
            ? voFix.extractedEndText.slice(0, 62)
            : sc.headlineText.replace(/^(?:\d+\s*[•:\-]\s*)/, "").trim();
          return {
            ...sc,
            voiceoverText: nextVo,
            headlineText: nextHeadline,
            endScreenText: voFix.extractedEndText || sc.endScreenText,
            approvalStatus: "awaiting_review" as const,
            regenerationCount: (sc.regenerationCount || 0) + 1,
            repairHistory: [
              ...(sc.repairHistory || []),
              {
                attempt: (sc.regenerationCount || 0) + 1,
                op: "REGENERATE",
                reason: userNote || `Bulk content review (${rejectTarget})`,
                instructions: [nextVo.slice(0, 80)],
                timestamp: nowIso,
              },
            ],
          };
        });

        // Re-synthesize uniform voiceover across all scenes when content changed
        const synthRes = await synthesizeProjectVoiceovers(
          unlockedWorking,
          project.voiceover.mood,
          project.voiceover.speed
        );
        unlockedWorking = synthRes.scenes;
        unlockedIndices.forEach((origIdx, k) => {
          workingScenes[origIdx] = unlockedWorking[k];
        });
      }

      // Route B: Image / Visual refresh across all unlocked scenes + ML asset evaluation
      if (rejectTarget === "image" || rejectTarget === "both") {
        const toRefresh = unlockedIndices.map((origIdx) => {
          const sc = workingScenes[origIdx];
          const customPrompt = promptHint
            ? `${promptHint} — ${sc.animationNotes?.[0] || sc.visualPrompt || sc.voiceoverText}`
            : sc.visualPrompt;
          const freshQuery = promptHint
            ? `${promptHint} ${sc.searchKeywords || ""}`.trim().slice(0, 64)
            : (sc.animationNotes?.[0] || sc.searchKeywords || sc.headlineText).slice(0, 64);
          return {
            ...sc,
            searchKeywords: freshQuery,
            subQueries: [freshQuery],
            visualPrompt: customPrompt,
          };
        });

        const kwFresh = await extractKeywordsWithGeminiCached(project.title, toRefresh, true);
        const refreshed = await attachWebVisualsToScenesWithAudit(kwFresh.scenes, true, project.title, true);

        const evaluatedBatch = await Promise.all(
          refreshed.scenes.map(async (sc, k) => {
            const origIdx = unlockedIndices[k];
            const prior = workingScenes[origIdx];
            const updatedSc = {
              ...sc,
              approvalStatus: "evaluating" as const,
              regenerationCount: (prior.regenerationCount || 0) + (rejectTarget === "both" ? 0 : 1),
              repairHistory: [
                ...(prior.repairHistory || []),
                ...(rejectTarget === "both"
                  ? []
                  : [
                      {
                        attempt: (prior.regenerationCount || 0) + 1,
                        op: promptHint ? ("REPAIR_ASSET" as const) : ("REGENERATE" as const),
                        reason: userNote || "Bulk image rejection — replaced visual candidate.",
                        instructions: [sc.searchKeywords || sc.headlineText],
                        timestamp: nowIso,
                      },
                    ]),
              ],
            };
            try {
              const b64 = readPublicVisualAsBase64(updatedSc.generatedImageUrl || "");
              const refUri = await resolveReferenceDataUrlForMl(project.referenceImages || [], updatedSc.referenceImageId);
              const reEval = await callEvaluateSceneAsset({
                requestId: `reeval_bulk_${Date.now().toString(36)}_${origIdx}`,
                projectId: project.id,
                sceneId: updatedSc.id,
                narration: updatedSc.voiceoverText,
                visualIntent: updatedSc.visualPrompt,
                assetId: `asset_${project.id}_${origIdx + 1}_bulk_${Date.now().toString(36)}`,
                assetType: updatedSc.generatedImageUrl ? "image" : "canvas",
                storageUri: updatedSc.generatedImageUrl || "",
                imageBase64: b64,
                referenceImageUri: refUri,
                description: `${updatedSc.headlineText} ${updatedSc.searchKeywords || ""}`.trim(),
                durationSeconds: updatedSc.durationSec,
                onScreenText: updatedSc.headlineText,
                requiredSubjects:
                  updatedSc.mlDecision?.validation?.criteria?.filter(
                    (c) => !c.includes("vertical") && !c.includes("caption")
                  ) || [],
                attemptNumber: (updatedSc.regenerationCount || 1) + 1,
                maxAttempts: (updatedSc.regenerationCount || 1) + 2,
              });
              return {
                ...updatedSc,
                evaluationResult: reEval.decision,
                approvalStatus: reEval.decision.approved ? ("approved" as const) : ("awaiting_review" as const),
              };
            } catch {
              return {
                ...updatedSc,
                approvalStatus: "awaiting_review" as const,
              };
            }
          })
        );

        unlockedIndices.forEach((origIdx, k) => {
          workingScenes[origIdx] = evaluatedBatch[k];
        });
      }

      const recalced = recalculateSceneTimeline({ ...project, scenes: workingScenes });
      const allApproved = recalced.scenes.every((s) => s.approvalStatus === "approved");
      const updatedProject = {
        ...recalced,
        updatedAt: nowIso,
        intelligenceMeta: project.intelligenceMeta
          ? { ...project.intelligenceMeta, approvedForRender: allApproved }
          : undefined,
      };
      updatedProject.canonicalTimeline = buildCanonicalTimeline(updatedProject);

      const reasonTag =
        rejectTarget === "image"
          ? "wrong_subject"
          : rejectTarget === "content"
            ? "does_not_match_narration"
            : "wrong_subject";
      const preventiveRuleText =
        rejectTarget === "image"
          ? `Avoid mismatched scene images across project: ${promptHint || userNote || "enforce strict subject match per scene"}`.slice(0, 130)
          : `Content & narration rule: ${userNote || "never read stage directions aloud; keep tight spoken pacing"}`.slice(0, 130);

      const savedProject = await updateProjectAtomic(
        updatedProject.id,
        (latest) => ({ ...updatedProject, revision: latest.revision }),
        { ownerClientId: clientId }
      );
      const freshDb = readDb();
      freshDb.memory = applyBanditReward(freshDb.memory, project.armId, -0.35);
      freshDb.memory = reinforceAppliedRules(freshDb.memory, project.appliedRuleIds, -0.15);
      freshDb.memory = upsertLearnedRule(freshDb.memory, {
        archetype: "global",
        category: rejectTarget === "content" ? "voiceover" : "visuals",
        kind: "avoid_mistake",
        ruleText: preventiveRuleText,
        sourceComment: userNote || `Bulk reject_all (${rejectTarget})`,
      }).memory;
      writeDb(freshDb);
      db.memory = freshDb.memory;
      db.projects[pIdx] = savedProject;

      appendAuditFix({
        projectId: updatedProject.id,
        userMessage: `Human Review (reject_all: ${rejectTarget}) across ${unlockedIndices.length} scene(s): ${userNote || "creator requested full refresh"}`,
        pins: [],
        directorReply: `Regenerated ${rejectTarget} across ${unlockedIndices.length} unlocked scene(s)`,
        learnedRulesAdded: [preventiveRuleText],
        updatedProject,
      });

      const vdpdResults = await Promise.allSettled(
        unlockedIndices.map((idx) => {
          const sc = updatedProject.scenes[idx];
          return submitVdpdHumanFeedback({
            topic: project.title,
            scriptSentence: sc.voiceoverText,
            sceneRole: sc.mlDecision?.scene_role || sc.beatType,
            emotion: sc.mlDecision?.emotion || "curiosity",
            visualCandidates: [
              {
                candidate_id: "bulk_regenerated",
                visual_type: sc.mlDecision?.visual_plan?.visual_type || "photorealistic",
                description: `${sc.headlineText} ${sc.searchKeywords || ""}`.trim(),
                human_relevance: rejectTarget === "content" ? 4 : 3,
                human_aesthetic: 4,
                human_clarity: 4,
                perception_dimensions: sc.evaluationResult?.perception_dimensions,
              },
            ],
            selectedCandidate: "bulk_regenerated",
            rejectedCandidates: ["prior_batch"],
            rejectionReasons: [reasonTag],
            preferenceReason: userNote || `Bulk reject all (${rejectTarget})`,
            replacementPrompt: promptHint || undefined,
            approvedFinalScene: false,
            regenerationRequired: true,
          });
        })
      );
      const vdpdSavedCount = vdpdResults.filter((r) => r.status === "fulfilled").length;

      return NextResponse.json({
        project: updatedProject,
        memory: db.memory,
        rejectedCount: unlockedIndices.length,
        skippedLockedCount: project.scenes.length - unlockedIndices.length,
        rejectTarget,
        preventiveSuggestion: preventiveRuleText,
        vdpdSaved: vdpdSavedCount > 0,
      });
    }

    const sIdx = project.scenes.findIndex((s) => s.id === body.sceneId);
    if (sIdx === -1) {
      return NextResponse.json({ error: "Scene not found." }, { status: 404 });
    }

    let scene = project.scenes[sIdx];
    const nextScenes = [...project.scenes];
    const reasons = body.rejectionReasons || [];
    const oldDesc = `${scene.headlineText} ${scene.searchKeywords || ""}`.trim();
    const relScore = body.humanRelevance ?? (body.decision === "approve" ? 5 : 2);
    const aesScore = body.humanAesthetic ?? (body.decision === "approve" ? 5 : 3);
    const claScore = body.humanClarity ?? (body.decision === "approve" ? 5 : 3);

    const visualCandidates = [
      {
        candidate_id: "current_visual",
        visual_type: body.visualCategory || scene.mlDecision?.visual_plan?.visual_type || "photorealistic",
        description: oldDesc,
        human_relevance: relScore,
        human_aesthetic: aesScore,
        human_clarity: claScore,
        perception_dimensions: scene.evaluationResult?.perception_dimensions,
      },
    ];

    let selectedCandidate = "current_visual";
    let rejectedCandidates: string[] = [];

    if (body.decision === "reject_regenerate" || body.decision === "override_prompt") {
      const voFix = applyVoiceoverFeedbackFix(scene, body.preferenceReason || "", reasons);
      if (voFix.changed) {
        const synthVo = await synthesizeSceneVoiceover({
          sceneId: `${scene.id}_vdpd_${Date.now().toString(36)}`,
          text: voFix.voiceoverText,
          emphasisWords: scene.emphasisWords,
          mood: project.voiceover.mood,
          speed: project.voiceover.speed,
        });
        const nextDur =
          synthVo.durationSec && synthVo.durationSec > 1.2
            ? Number((synthVo.durationSec + 0.12).toFixed(2))
            : Math.max(2.2, Number((voFix.voiceoverText.split(/\s+/).length / 2.4 + 0.5).toFixed(2)));
        const nextTimings =
          synthVo.wordTimings && synthVo.wordTimings.length > 0
            ? synthVo.wordTimings.map((wt) => ({
                ...wt,
                startSec: Number(((scene.startSec || 0) + wt.startSec).toFixed(3)),
                endSec: Number(((scene.startSec || 0) + wt.endSec).toFixed(3)),
              }))
            : computeWordTimings(voFix.voiceoverText, scene.startSec || 0, nextDur, scene.emphasisWords || []);
        scene = {
          ...scene,
          voiceoverText: voFix.voiceoverText,
          headlineText: voFix.extractedEndText ? voFix.extractedEndText.slice(0, 62) : scene.headlineText,
          endScreenText: voFix.extractedEndText || scene.endScreenText,
          audioUrl: synthVo.audioUrl ?? scene.audioUrl,
          audioDurationSec: synthVo.durationSec ?? scene.audioDurationSec,
          durationSec: nextDur,
          wordTimings: nextTimings,
        };
      }

      const rawPromptHint = (body.replacementPrompt || "").trim();
      const visualKwFallback = scene.animationNotes?.[0] || scene.searchKeywords || scene.headlineText;
      const updatedKw = (rawPromptHint || visualKwFallback).slice(0, 64);
      const refreshed = await attachWebVisualsToScenesWithAudit(
        [
          {
            ...scene,
            searchKeywords: updatedKw,
            subQueries: [updatedKw],
            visualPrompt: rawPromptHint || scene.visualPrompt,
          },
        ],
        true,
        project.title,
        true
      );
      scene = {
        ...refreshed.scenes[0],
        // Strictly pending/awaiting_review until re-evaluation passes or creator explicitly approves
        approvalStatus: "evaluating",
        regenerationCount: (scene.regenerationCount || 0) + 1,
        repairHistory: [
          ...(scene.repairHistory || []),
          {
            attempt: (scene.regenerationCount || 0) + 1,
            op: body.decision === "override_prompt" ? "REPAIR_ASSET" : "REGENERATE",
            reason: body.preferenceReason || "Creator rejected prior candidate.",
            instructions: [updatedKw],
            timestamp: new Date().toISOString(),
          },
        ],
      };

      // Re-evaluate regenerated visual through ML Engine quality gates; NEVER auto-approve without passing evaluation
      try {
        const b64 = readPublicVisualAsBase64(scene.generatedImageUrl || "");
        const refUri = await resolveReferenceDataUrlForMl(project.referenceImages || [], scene.referenceImageId);
        const reEval = await callEvaluateSceneAsset({
          requestId: `reeval_${Date.now().toString(36)}`,
          projectId: project.id,
          sceneId: scene.id,
          narration: scene.voiceoverText,
          visualIntent: body.replacementPrompt || scene.visualPrompt,
          assetId: `asset_${project.id}_${sIdx + 1}_vdpd_${Date.now().toString(36)}`,
          assetType: scene.generatedImageUrl ? "image" : "canvas",
          storageUri: scene.generatedImageUrl || "",
          imageBase64: b64,
          referenceImageUri: refUri,
          description: `${scene.headlineText} ${updatedKw}`.trim(),
          durationSeconds: scene.durationSec,
          onScreenText: scene.headlineText,
          requiredSubjects: scene.mlDecision?.validation?.criteria?.filter((c) => !c.includes("vertical") && !c.includes("caption")) || [],
          attemptNumber: (scene.regenerationCount || 1) + 1,
          maxAttempts: (scene.regenerationCount || 1) + 2,
        });
        scene = {
          ...scene,
          evaluationResult: reEval.decision,
          // Regenerated candidate ONLY becomes approved if ML quality gates explicitly pass
          approvalStatus: reEval.decision.approved ? "approved" : "awaiting_review",
        };
        saveAssetRecord({
          assetId: `asset_${project.id}_${sIdx + 1}_vdpd_${Date.now().toString(36)}`,
          projectId: project.id,
          sceneId: scene.id,
          assetType: scene.generatedImageUrl ? "image" : "canvas",
          provider: refreshed.imageSources[scene.id] || "vdpd_regenerated",
          storageUri: scene.generatedImageUrl || "",
          generationPrompt: body.replacementPrompt || scene.visualPrompt,
          modelVersion: project.intelligenceMeta?.modelVersion || "vdpd",
          evaluation: reEval.decision,
          approvalStatus: scene.approvalStatus === "approved" ? "approved" : "awaiting_review",
          attemptNumber: scene.regenerationCount || 1,
          createdAt: new Date().toISOString(),
        });
      } catch {
        // ML evaluation failed/offline: keep scene awaiting human inspection rather than auto-approving
        scene = {
          ...scene,
          approvalStatus: "awaiting_review",
        };
      }

      visualCandidates.push({
        candidate_id: "creator_replacement",
        visual_type: body.visualCategory || "photorealistic",
        description: updatedKw,
        human_relevance: 5,
        human_aesthetic: 4,
        human_clarity: 5,
        perception_dimensions: undefined,
      });
      selectedCandidate = "creator_replacement";
      rejectedCandidates = ["current_visual"];
    } else {
      scene = {
        ...scene,
        approvalStatus: "approved",
        humanApprovedOverride: {
          approvedBy: clientId || "creator",
          reason: body.preferenceReason || "Explicit human approval",
          timestamp: new Date().toISOString(),
        },
      };
    }

    nextScenes[sIdx] = scene;
    const recalced = recalculateSceneTimeline({ ...project, scenes: nextScenes });
    const allApproved = recalced.scenes.every((s) => s.approvalStatus === "approved");
    const updatedProject = {
      ...recalced,
      updatedAt: new Date().toISOString(),
      intelligenceMeta: project.intelligenceMeta
        ? { ...project.intelligenceMeta, approvedForRender: allApproved }
        : undefined,
    };
    updatedProject.canonicalTimeline = buildCanonicalTimeline(updatedProject);

    const savedProject = await updateProjectAtomic(
      updatedProject.id,
      (latest) => ({ ...updatedProject, revision: latest.revision }),
      { ownerClientId: clientId }
    );
    const freshDb = readDb();
    freshDb.memory = applyBanditReward(freshDb.memory, project.armId, body.decision === "approve" ? 0.5 : -0.25);
    freshDb.memory = reinforceAppliedRules(freshDb.memory, project.appliedRuleIds, body.decision === "approve" ? 0.4 : -0.1);
    const voRuleIntent = /(?:don'?t|dont|do not|stop|never|remove)\s+(?:say|read|speak)|not\s+(?:a\s+)?part\s+of\s+(?:the\s+)?script|instruction/i.test(
      body.preferenceReason || ""
    );
    const preventiveRuleText =
      body.decision !== "approve"
        ? voRuleIntent
          ? `Voiceover rule: ${body.preferenceReason || "Never speak stage directions like Visual: or End with text:"}`.slice(0, 130)
          : `Avoid ${reasons.join(", ") || "mismatch"}: ${body.replacementPrompt || body.preferenceReason || "align scene visual strictly to spoken narration"}`.slice(0, 130)
        : body.preferenceReason?.slice(0, 130) || "";

    if (preventiveRuleText) {
      freshDb.memory = upsertLearnedRule(freshDb.memory, {
        archetype: body.decision !== "approve" ? "global" : project.archetype,
        category: voRuleIntent ? "voiceover" : "visuals",
        kind: body.decision === "approve" ? "prefer" : "avoid_mistake",
        ruleText: preventiveRuleText,
        sourceComment: body.preferenceReason || reasons.join(", "),
      }).memory;
    }
    writeDb(freshDb);
    db.memory = freshDb.memory;
    db.projects[pIdx] = savedProject;

    appendAuditFix({
      projectId: updatedProject.id,
      userMessage: `Human Review (${body.decision}) on Scene #${sIdx + 1}: ${body.preferenceReason || reasons.join(",") || "ok"}`,
      pins: [],
      directorReply: `Updated Scene #${sIdx + 1} -> ${scene.approvalStatus}`,
      learnedRulesAdded: body.preferenceReason ? [body.preferenceReason] : [],
      updatedProject,
    });

    // Forward verified human feedback asynchronously-safely to Python FastAPI VDPD dataset
    let vdpdSaved = false;
    let vdpdError: string | undefined;
    try {
      await submitVdpdHumanFeedback({
        topic: project.title,
        scriptSentence: scene.voiceoverText,
        sceneRole: scene.mlDecision?.scene_role || scene.beatType,
        emotion: scene.mlDecision?.emotion || "curiosity",
        visualCandidates,
        selectedCandidate,
        rejectedCandidates,
        rejectionReasons: reasons,
        preferenceReason: body.preferenceReason || (body.decision === "approve" ? "Creator approved scene visual" : ""),
        replacementPrompt: body.replacementPrompt,
        visualStylePreference: body.visualCategory,
        approvedFinalScene: true,
        regenerationRequired: body.decision !== "approve",
      });
      vdpdSaved = true;
    } catch (err) {
      vdpdError = err instanceof Error ? err.message : "ML VDPD offline";
    }

    return NextResponse.json({
      scene,
      project: updatedProject,
      memory: db.memory,
      preventiveSuggestion: preventiveRuleText || null,
      vdpdSaved,
      vdpdError,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "VDPD review failed" },
      { status: 500 }
    );
  }
}
