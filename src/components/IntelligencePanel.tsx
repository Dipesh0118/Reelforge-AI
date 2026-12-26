"use client";

import React, { useState } from "react";
import {
  Brain,
  CheckCircle2,
  Cpu,
  Flame,
  Plus,
  Send,
  ShieldAlert,
  Star,
  Trash2,
  TrendingUp,
  Zap,
} from "lucide-react";
import type { LearnedRule, MemoryState, VideoProject } from "@/types/studio";

interface IntelligencePanelProps {
  project: VideoProject | null;
  memory: MemoryState;
  providerNote?: string | null;
  onRateProject: (projectId: string, rating: number) => Promise<void>;
  onAddRule: (rule: {
    archetype: LearnedRule["archetype"];
    category: LearnedRule["category"];
    kind: LearnedRule["kind"];
    ruleText: string;
  }) => Promise<void>;
  onDeleteRule: (ruleId: string) => Promise<void>;
}

export default function IntelligencePanel({
  project,
  memory,
  providerNote,
  onRateProject,
  onAddRule,
  onDeleteRule,
}: IntelligencePanelProps) {
  const [newRuleText, setNewRuleText] = useState("");
  const [newRuleKind, setNewRuleKind] = useState<"prefer" | "avoid_mistake">("prefer");
  const [geminiPrompt, setGeminiPrompt] = useState("Give 3 scroll-stopping 2-second Reels hooks for AI tools.");
  const [geminiResponse, setGeminiResponse] = useState<string | null>(null);
  const [geminiLoading, setGeminiLoading] = useState(false);

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRuleText.trim()) return;
    await onAddRule({
      archetype: project?.archetype || "global",
      category: "visuals",
      kind: newRuleKind,
      ruleText: newRuleText.trim(),
    });
    setNewRuleText("");
  };

  const handleTestGemini = async () => {
    if (!geminiPrompt.trim()) return;
    setGeminiLoading(true);
    setGeminiResponse(null);
    try {
      const res = await fetch("/api/gemini-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: geminiPrompt }),
      });
      const raw = await res.text();
      try {
        const data = JSON.parse(raw) as { text?: string; note?: string; error?: string };
        const header = data.note ? `${data.note}\n\n` : "";
        setGeminiResponse(`${header}${data.text || data.error || "No response"}`);
      } catch {
        setGeminiResponse(`Server returned status ${res.status}: ${raw.slice(0, 180)}`);
      }
    } catch (err) {
      setGeminiResponse(err instanceof Error ? err.message : "Error calling Gemini");
    } finally {
      setGeminiLoading(false);
    }
  };

  const activeArm = project ? memory.arms.find((a) => a.id === project.armId) : null;

  return (
    <div className="flex flex-col gap-4">
      {/* Token Optimization Card */}
      <div className="rounded-2xl border border-white/10 bg-panel/90 p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-neon/15 text-neon">
              <Zap className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Token Optimization</h3>
              <p className="text-[11px] text-slate-400">
                Top-K rule compression + hash cache + surgical patch
              </p>
            </div>
          </div>
          {project?.tokenMetrics.cacheHit && (
            <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
              CACHE HIT (0 TOKENS)
            </span>
          )}
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2">
          <div className="rounded-xl bg-obsidian/80 p-2.5">
            <p className="text-[10px] uppercase text-slate-400">Last Run</p>
            <p className="mt-0.5 font-mono text-sm font-bold text-white">
              {project ? project.tokenMetrics.promptTokens + project.tokenMetrics.outputTokens : 0} tok
            </p>
          </div>
          <div className="rounded-xl bg-obsidian/80 p-2.5">
            <p className="text-[10px] uppercase text-slate-400">Saved</p>
            <p className="mt-0.5 font-mono text-sm font-bold text-emerald-400">
              {project ? `${project.tokenMetrics.savingsPercent}%` : "0%"}
            </p>
          </div>
          <div className="rounded-xl bg-obsidian/80 p-2.5">
            <p className="text-[10px] uppercase text-slate-400">Total Saved</p>
            <p className="mt-0.5 font-mono text-sm font-bold text-neon">
              {memory.totalTokensSaved.toLocaleString()}
            </p>
          </div>
        </div>

        {providerNote && (
          <p className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
            <Cpu className="h-3.5 w-3.5 text-accent" />
            Engine: <span className="text-slate-200">{providerNote}</span>
            {project ? ` • Mode: ${project.tokenMetrics.mode}` : ""}
          </p>
        )}
      </div>

      {/* Reinforcement Learning & Reward Feedback Card */}
      <div className="rounded-2xl border border-white/10 bg-panel/90 p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent/20 text-accent">
              <Brain className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Reinforcement Learning Memory</h3>
              <p className="text-[11px] text-slate-400">
                {memory.totalGenerations} runs • {memory.totalFixesApplied} mistake fixes learned
              </p>
            </div>
          </div>
        </div>

        {/* Active Bandit Style Arm + Rating */}
        {project && (
          <div className="mt-3 space-y-2 rounded-xl border border-accent/25 bg-accent/10 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-white">
                Policy Arm: {activeArm?.name || project.armId}
              </span>
              <span className="font-mono text-neon">
                Reward {activeArm ? activeArm.avgReward.toFixed(2) : "0.80"}
              </span>
            </div>
            <p className="text-[11px] text-slate-300">
              {activeArm?.hookFormula} • {activeArm?.pacingLabel}
            </p>

            <div className="flex items-center justify-between border-t border-white/10 pt-2">
              <span className="text-[11px] text-slate-300">Rate to train RL policy:</span>
              <div className="flex items-center gap-1">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => onRateProject(project.id, star)}
                    className="p-0.5 transition hover:scale-110"
                    title={`Rate ${star}/5`}
                  >
                    <Star
                      className={`h-4 w-4 ${
                        (project.rating || 0) >= star
                          ? "fill-amber-400 text-amber-400"
                          : "text-slate-500"
                      }`}
                    />
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Quality Trend Mini Chart */}
        {memory.qualityHistory.length > 0 && (
          <div className="mt-3 rounded-xl bg-obsidian/70 p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
              <span className="flex items-center gap-1">
                <TrendingUp className="h-3.5 w-3.5 text-emerald-400" />
                Iterative Retention Score Trend
              </span>
              <span className="font-mono text-white">
                Latest {memory.qualityHistory[memory.qualityHistory.length - 1]?.score}/100
              </span>
            </div>
            <div className="flex h-10 items-end gap-1">
              {memory.qualityHistory.slice(-14).map((pt, idx) => (
                <div
                  key={idx}
                  title={`Gen ${pt.generation}: ${pt.score}/100 (${pt.archetype})`}
                  style={{ height: `${Math.max(25, pt.score)}%` }}
                  className="flex-1 rounded-t bg-gradient-to-t from-accent to-neon opacity-85"
                />
              ))}
            </div>
          </div>
        )}

        {/* Learned Policy Rules & Mistake Guardrails */}
        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-200">
            <span>Learned Rules &amp; Mistakes Avoided ({memory.rules.length})</span>
            <span className="text-[10px] text-slate-400">Top-K injected per call</span>
          </div>

          <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
            {memory.rules.map((rule) => (
              <div
                key={rule.id}
                className={`group flex items-start justify-between gap-2 rounded-lg border p-2 text-[11px] ${
                  rule.kind === "avoid_mistake"
                    ? "border-rose-500/25 bg-rose-500/[0.06]"
                    : "border-emerald-500/20 bg-emerald-500/[0.05]"
                }`}
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    {rule.kind === "avoid_mistake" ? (
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    )}
                    <span className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-bold uppercase text-slate-200">
                      {rule.archetype} • {rule.category}
                    </span>
                    <span className="font-mono text-[10px] text-amber-300">w:{rule.weight}</span>
                  </div>
                  <p className="text-slate-200">{rule.ruleText}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onDeleteRule(rule.id)}
                  className="opacity-0 transition group-hover:opacity-100"
                  title="Remove rule"
                >
                  <Trash2 className="h-3.5 w-3.5 text-slate-500 hover:text-rose-400" />
                </button>
              </div>
            ))}
          </div>

          {/* Add Custom Rule */}
          <form onSubmit={handleCreateRule} className="flex gap-1.5 pt-1">
            <select
              value={newRuleKind}
              onChange={(e) => setNewRuleKind(e.target.value as "prefer" | "avoid_mistake")}
              className="rounded-lg border border-white/10 bg-obsidian px-2 py-1.5 text-[11px] text-slate-200"
            >
              <option value="prefer">Prefer</option>
              <option value="avoid_mistake">Avoid</option>
            </select>
            <input
              type="text"
              value={newRuleText}
              onChange={(e) => setNewRuleText(e.target.value)}
              placeholder="Teach a permanent rule..."
              className="flex-1 rounded-lg border border-white/10 bg-obsidian px-2.5 py-1.5 text-[11px] text-white placeholder-slate-500 focus:border-accent focus:outline-none"
            />
            <button
              type="submit"
              className="flex items-center rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-white hover:bg-white/20"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </form>
        </div>
      </div>

      {/* Gemini Flash Suggestion Lab */}
      <div className="rounded-2xl border border-white/10 bg-panel/90 p-4">
        <div className="mb-2 flex items-center gap-2">
          <Flame className="h-4 w-4 text-ember" />
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-200">
            Gemini Flash Hook Lab
          </h3>
        </div>
        <div className="flex gap-1.5">
          <input
            type="text"
            value={geminiPrompt}
            onChange={(e) => setGeminiPrompt(e.target.value)}
            className="flex-1 rounded-lg border border-white/10 bg-obsidian px-2.5 py-1.5 text-[11px] text-white focus:border-ember focus:outline-none"
          />
          <button
            type="button"
            onClick={handleTestGemini}
            disabled={geminiLoading}
            className="flex items-center gap-1 rounded-lg bg-ember/90 px-2.5 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-ember disabled:opacity-50"
          >
            <Send className="h-3 w-3" />
            {geminiLoading ? "..." : "Ask"}
          </button>
        </div>
        {geminiResponse && (
          <div className="mt-2 max-h-36 overflow-y-auto whitespace-pre-wrap rounded-lg bg-obsidian/90 p-2.5 text-[11px] text-slate-300">
            {geminiResponse}
          </div>
        )}
      </div>
    </div>
  );
}
