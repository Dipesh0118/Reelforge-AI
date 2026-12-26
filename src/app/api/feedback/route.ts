import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { readEnvBranding } from "@/lib/brand-profile";
import { submitVdpdHumanFeedback } from "@/lib/intelligence-client";
import {
  applyBanditReward,
  reinforceAppliedRules,
  upsertLearnedRule,
} from "@/lib/rl-engine";
import { isOwnerAuthorized, readDb, updateProjectAtomic, writeDb } from "@/lib/storage";
import type { LearnedRule, VideoArchetype } from "@/types/studio";

export async function GET(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  const db = readDb(clientId);
  const envBranding = readEnvBranding();
  return NextResponse.json({
    projects: db.projects.map((p) => ({ ...p, envBranding })),
    memory: db.memory,
    envBranding,
  });
}

export async function POST(req: NextRequest) {
  const { response, clientId } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      action: "rate" | "export" | "add_rule" | "delete_rule" | "select_project";
      projectId?: string;
      rating?: number;
      ruleId?: string;
      rule?: {
        archetype?: VideoArchetype | "global";
        category?: LearnedRule["category"];
        kind?: LearnedRule["kind"];
        ruleText?: string;
      };
    };

    const db = readDb(clientId);

    if (body.action === "rate" && body.projectId && typeof body.rating === "number") {
      const idx = db.projects.findIndex((p) => p.id === body.projectId);
      if (idx === -1) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      if (!isOwnerAuthorized(db.projects[idx].ownerClientId, clientId)) {
        return NextResponse.json({ error: "Forbidden: project belongs to another client." }, { status: 403 });
      }
      const rating = Math.max(1, Math.min(5, body.rating));
      const ratedProj = await updateProjectAtomic(
        body.projectId,
        (cur) => ({ ...cur, rating }),
        { ownerClientId: clientId }
      );
      const rewardDelta = (rating - 3) * 0.5; // -1.0 to +1.0
      let nextMem = applyBanditReward(db.memory, ratedProj.armId, rewardDelta);
      nextMem = reinforceAppliedRules(nextMem, ratedProj.appliedRuleIds, rewardDelta);
      const freshDb = readDb();
      freshDb.memory = nextMem;
      writeDb(freshDb);
      if (ratedProj.scenes.length > 0 && (rating >= 4 || rating <= 2)) {
        const isPos = rating >= 4;
        const first = ratedProj.scenes[0];
        void submitVdpdHumanFeedback({
          topic: ratedProj.title,
          scriptSentence: first.voiceoverText,
          sceneRole: first.beatType,
          visualCandidates: [
            {
              candidate_id: "rated_scene_visual",
              visual_type: first.mlDecision?.visual_plan?.visual_type || "photorealistic",
              description: `${first.headlineText} ${first.searchKeywords || ""}`.trim(),
              human_relevance: rating,
              human_aesthetic: rating,
              human_clarity: rating,
            },
          ],
          selectedCandidate: isPos ? "rated_scene_visual" : "",
          rejectedCandidates: isPos ? [] : ["rated_scene_visual"],
          rejectionReasons: isPos ? [] : ["does_not_match_narration"],
          preferenceReason: `Creator rated project ${rating}/5`,
          approvedFinalScene: isPos,
          regenerationRequired: !isPos,
        }).catch(() => {});
      }

      return NextResponse.json({ project: ratedProj, memory: db.memory });
    }

    if (body.action === "export" && body.projectId) {
      const idx = db.projects.findIndex((p) => p.id === body.projectId);
      if (idx !== -1) {
        db.projects[idx].exportedCount += 1;
        let nextMem = applyBanditReward(db.memory, db.projects[idx].armId, 0.85);
        nextMem = reinforceAppliedRules(nextMem, db.projects[idx].appliedRuleIds, 0.6);
        db.memory = nextMem;
        writeDb(db);
        return NextResponse.json({ project: db.projects[idx], memory: db.memory });
      }
    }

    if (body.action === "add_rule" && body.rule?.ruleText) {
      const { memory, rule } = upsertLearnedRule(db.memory, {
        archetype: body.rule.archetype || "global",
        category: body.rule.category || "visuals",
        kind: body.rule.kind || "prefer",
        ruleText: body.rule.ruleText.trim(),
      });
      db.memory = memory;
      writeDb(db);
      return NextResponse.json({ rule, memory: db.memory });
    }

    if (body.action === "delete_rule" && body.ruleId) {
      db.memory.rules = db.memory.rules.filter((r) => r.id !== body.ruleId);
      writeDb(db);
      return NextResponse.json({ memory: db.memory });
    }

    return NextResponse.json({ memory: db.memory, projects: db.projects });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Feedback update failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
