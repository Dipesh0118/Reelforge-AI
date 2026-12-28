"use client";

import React, { useEffect, useState } from "react";
import {
  Check,
  Clapperboard,
  Copy,
  History,
  ImagePlus,
  Lightbulb,
  Loader2,
  Lock,
  LogOut,
  Mic,
  RefreshCw,
  Sparkles,
  Trash2,
  Video,
  X,
} from "lucide-react";
import DirectorChatPanel from "@/components/DirectorChatPanel";
import SceneReviewPanel from "@/components/SceneReviewPanel";
import VideoStudioPlayer from "@/components/VideoStudioPlayer";
import type { GenerationJobRecord } from "@/types/intelligence";
import type {
  CaptionStyle,
  EnvBrandingConfig,
  FramePin,
  IdeaSuggestion,
  MemoryState,
  PlatformTarget,
  ReferenceImage,
  VideoProject,
  VoiceMood,
} from "@/types/studio";

const STARTER_IDEAS = [
  {
    label: "Tech Myth Buster",
    audience: "Founders & AI creators",
    idea: "Stop prompting AI with huge paragraphs. Here is the 3-part micro-prompt system that cuts token cost by 70% while doubling output accuracy. First, define the output schema. Second, inject only top-3 constraints. Third, patch mistakes instead of regenerating.",
    instructions: "Fast cuts, high-contrast kinetic text, energetic voiceover, dramatic hook.",
  },
  {
    label: "Product Glow-Up",
    audience: "Gen-Z skincare & lifestyle buyers",
    idea: "Tired of dull morning skin even after 8 hours of sleep? Watch how one 15-second cold hydration mist resets glow, tightens pores, and preps your face before coffee.",
    instructions: "Showcase reference image prominently in scenes 1 and 3, warm engaging narration.",
  },
  {
    label: "3 Creator Secrets",
    audience: "Instagram Reels & Shorts creators",
    idea: "3 retention tricks big channels use in the first 3 seconds: 1. Start mid-action with zero hello. 2. Trigger a visual zoom or cut every 2.5 seconds. 3. Highlight active words so viewers read while listening.",
    instructions: "Countdown punchy pacing, Hormozi pop captions, high energy.",
  },
];

const INITIAL_MEMORY: MemoryState = {
  rules: [],
  arms: [],
  comments: [],
  totalGenerations: 0,
  totalFixesApplied: 0,
  totalTokensSaved: 0,
  qualityHistory: [],
};

async function compressReferenceImage(file: File): Promise<{ dataUrl: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxEdge = 768;
        let w = img.width;
        let h = img.height;
        if (w > maxEdge || h > maxEdge) {
          if (w >= h) {
            h = Math.round((h * maxEdge) / w);
            w = maxEdge;
          } else {
            w = Math.round((w * maxEdge) / h);
            h = maxEdge;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return reject(new Error("Canvas failed"));
        ctx.drawImage(img, 0, 0, w, h);
        resolve({
          dataUrl: canvas.toDataURL("image/jpeg", 0.82),
          mimeType: "image/jpeg",
        });
      };
      img.onerror = () => reject(new Error("Invalid image"));
      img.src = String(reader.result);
    };
    reader.onerror = () => reject(new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

export default function StudioPage() {
  const [selectedStarterLabel, setSelectedStarterLabel] = useState<string | null>(null);
  const [ideaOrScript, setIdeaOrScript] = useState("");
  const [scriptMode, setScriptMode] = useState<"auto_expand" | "keep_exact_script">("auto_expand");
  const [instructions, setInstructions] = useState("");
  const [targetAudience, setTargetAudience] = useState("Instagram Reels & Shorts creators");
  const [platform, setPlatform] = useState<PlatformTarget>("instagram_reels");
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle | "auto">("auto");
  const [voiceMood, setVoiceMood] = useState<VoiceMood | "auto">("auto");
  const [auditioning, setAuditioning] = useState(false);
  const [auditionAudioUrl, setAuditionAudioUrl] = useState<string | null>(null);
  const [voiceSpeed, setVoiceSpeed] = useState<number>(1.0);
  const [referenceImages, setReferenceImages] = useState<ReferenceImage[]>([]);
  const [refUrlInput, setRefUrlInput] = useState("");
  const [analyzingRefs, setAnalyzingRefs] = useState(false);

  const [suggestions, setSuggestions] = useState<IdeaSuggestion[]>([]);
  const [preloadedIdeas, setPreloadedIdeas] = useState<IdeaSuggestion[] | null>(null);
  const [preloadedMeta, setPreloadedMeta] = useState<{ source?: string; dayKey?: string } | null>(null);
  const [suggestMeta, setSuggestMeta] = useState<{ source?: string; dayKey?: string } | null>(null);
  const [suggestRefreshCount, setSuggestRefreshCount] = useState(0);
  const [isSuggesting, setIsSuggesting] = useState(false);

  const [storyboardScenes, setStoryboardScenes] = useState<
    Array<{
      index: number;
      beatType: string;
      headlineText: string;
      voiceoverText: string;
      visualPrompt: string;
      durationSec: number;
    }> | null
  >(null);
  const [storyboardTitle, setStoryboardTitle] = useState("");
  const [storyboardLockedScript, setStoryboardLockedScript] = useState<string | null>(null);
  const [isPreviewingStoryboard, setIsPreviewingStoryboard] = useState(false);
  const [showBrandDrawer, setShowBrandDrawer] = useState(false);
  const [brandAccountName, setBrandAccountName] = useState("ReelForge Studio");
  const [brandCaptionStyle, setBrandCaptionStyle] = useState<CaptionStyle>("bold_highlighter");
  const [brandVoiceMood, setBrandVoiceMood] = useState<VoiceMood>("energetic");
  const [brandEndingStrategy, setBrandEndingStrategy] = useState<"direct_cta" | "narrative_payoff" | "branded_card">("branded_card");
  const [brandSaving, setBrandSaving] = useState(false);
  const [envBranding, setEnvBranding] = useState<EnvBrandingConfig | null>(null);

  const [projects, setProjects] = useState<VideoProject[]>([]);
  const [activeProject, setActiveProject] = useState<VideoProject | null>(null);
  const [memory, setMemory] = useState<MemoryState>(INITIAL_MEMORY);
  const [framePins, setFramePins] = useState<FramePin[]>([]);
  const [jumpTarget, setJumpTarget] = useState<{ timeSec: number; nonce: number } | null>(null);
  const [copiedProjectId, setCopiedProjectId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [isGenerating, setIsGenerating] = useState(false);
  const [activeJob, setActiveJob] = useState<GenerationJobRecord | null>(null);
  const [mlHealth, setMlHealth] = useState<{
    reachable: boolean;
    activeModelVersion?: string;
    error?: string;
  } | null>(null);

  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [authClientId, setAuthClientId] = useState<string | null>(null);
  const [loginClientId, setLoginClientId] = useState("");
  const [loginClientToken, setLoginClientToken] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const loadAuthenticatedStudioData = () => {
    fetch("/api/feedback")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        if (data.memory) setMemory(data.memory);
        if (Array.isArray(data.projects) && data.projects.length > 0) {
          setProjects(data.projects);
          setActiveProject(data.projects[0]);
        }
      })
      .catch(() => {});

    fetch("/api/intelligence-status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.mlHealth) setMlHealth(data.mlHealth);
      })
      .catch(() => {});

    fetch("/api/brand-profile")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.brandProfile) {
          setBrandAccountName(data.brandProfile.accountName || "ReelForge Studio");
          setBrandCaptionStyle(data.brandProfile.preferredCaptionStyle || "bold_highlighter");
          setBrandVoiceMood(data.brandProfile.preferredVoiceMood || "energetic");
          if (data.brandProfile.endingStrategy) {
            setBrandEndingStrategy(data.brandProfile.endingStrategy);
          }
        }
        if (data?.envBranding) {
          setEnvBranding(data.envBranding);
        }
      })
      .catch(() => {});

    // Consult Gemini API live on every studio page reload for fresh viral topic suggestions
    fetch("/api/suggest-ideas", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        niche: targetAudience,
        platform,
        refresh: true,
        refreshCount: 0,
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.ideas) && data.ideas.length > 0) {
          setPreloadedIdeas(data.ideas);
          setPreloadedMeta({ source: data.source, dayKey: data.dayKey });
        }
      })
      .catch(() => {});
  };

  const handleSaveBrandProfile = async () => {
    setBrandSaving(true);
    try {
      await fetch("/api/brand-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountName: brandAccountName,
          preferredCaptionStyle: brandCaptionStyle,
          preferredVoiceMood: brandVoiceMood,
          endingStrategy: brandEndingStrategy,
        }),
      });
      setShowBrandDrawer(false);
    } finally {
      setBrandSaving(false);
    }
  };

  const isStoryboardLockedForCurrentStory = Boolean(
    storyboardLockedScript && ideaOrScript.trim() === storyboardLockedScript
  );

  const handlePreviewStoryboard = async () => {
    const trimmed = ideaOrScript.trim();
    if (!trimmed || isPreviewingStoryboard) return;
    setStoryboardLockedScript(trimmed);
    setIsPreviewingStoryboard(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/storyboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ideaOrScript,
          scriptMode,
          instructions,
          platform,
          targetAudience,
          referenceImages,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not preview storyboard");
      setStoryboardTitle(data.title || "Storyboard Plan");
      setStoryboardScenes(data.scenes || []);
    } catch (err) {
      setStoryboardLockedScript(null);
      setErrorMsg(err instanceof Error ? err.message : "Failed to preview storyboard");
    } finally {
      setIsPreviewingStoryboard(false);
    }
  };

  const handleApproveAndGenerateStoryboard = () => {
    if (!storyboardScenes || storyboardScenes.length === 0) return;
    const totalSec = Math.round(storyboardScenes.reduce((acc, s) => acc + Number(s.durationSec || 4), 0));
    const compiled = [
      `# ${storyboardTitle || "APPROVED STORYBOARD"}`,
      `**Duration:** ${Math.max(15, totalSec)} seconds`,
      ...storyboardScenes.map(
        (sc, i) =>
          `## SCENE ${i + 1} — ${sc.beatType.toUpperCase()}\n**Voiceover:** "${sc.voiceoverText}"\n**Animation:** ${sc.visualPrompt}\n**On-screen text:** ${sc.headlineText}`
      ),
    ].join("\n\n");
    setStoryboardLockedScript(null);
    setIdeaOrScript(compiled);
    setScriptMode("keep_exact_script");
    setStoryboardScenes(null);
    void handleGenerate(true, compiled, "keep_exact_script");
  };

  useEffect(() => {
    fetch("/api/auth/session")
      .then((r) => r.json())
      .then((data) => {
        const isOk = Boolean(data?.authenticated);
        setAuthenticated(isOk);
        setAuthClientId(data?.clientId || null);
        if (isOk) loadAuthenticatedStudioData();
      })
      .catch(() => {
        setAuthenticated(false);
      })
      .finally(() => setAuthChecked(true));
  }, []);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loggingIn) return;
    setLoggingIn(true);
    setLoginError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: loginClientId.trim(), clientToken: loginClientToken.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Invalid client credentials");
      }
      setAuthenticated(true);
      setAuthClientId(data.clientId || loginClientId.trim());
      setLoginClientToken("");
      loadAuthenticatedStudioData();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    setAuthenticated(false);
    setAuthClientId(null);
    setProjects([]);
    setActiveProject(null);
  };

  const handleSuggestIdeas = async (forceRefresh = false) => {
    if (isSuggesting) return;
    if (!forceRefresh && preloadedIdeas && preloadedIdeas.length > 0 && preloadedMeta?.source === "gemini") {
      setSuggestions(preloadedIdeas);
      setSuggestMeta(preloadedMeta);
      setPreloadedIdeas(null);
      return;
    }
    setIsSuggesting(true);
    setErrorMsg(null);
    const nextCount = forceRefresh ? suggestRefreshCount + 1 : suggestRefreshCount;
    if (forceRefresh) setSuggestRefreshCount(nextCount);
    try {
      const res = await fetch("/api/suggest-ideas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          niche: targetAudience,
          platform,
          currentIdea: ideaOrScript,
          refresh: true,
          refreshCount: nextCount,
          avoidTitles: suggestions.map((s) => s.title),
        }),
      });
      const data = await res.json();
      if (Array.isArray(data.ideas)) {
        setSuggestions(data.ideas);
        setSuggestMeta({ source: data.source, dayKey: data.dayKey });
      }
    } catch {
      setErrorMsg("Could not fetch topic suggestions.");
    } finally {
      setIsSuggesting(false);
    }
  };

  const handleUploadReferences = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 4);
    if (files.length === 0) return;

    const compressed: ReferenceImage[] = [];
    for (const file of files) {
      try {
        const { dataUrl, mimeType } = await compressReferenceImage(file);
        compressed.push({
          id: `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          name: file.name.slice(0, 28),
          dataUrl,
          mimeType,
          role: "subject",
        });
      } catch {
        // skip invalid image
      }
    }
    const nextRefs = [...referenceImages, ...compressed].slice(0, 6);
    setReferenceImages(nextRefs);
    e.target.value = "";
    // Normalize & hash uploaded references asynchronously in background without blocking
    for (const item of compressed) {
      fetch("/api/references/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: item.id,
          name: item.name,
          sourceType: "UPLOAD",
          dataUrl: item.dataUrl,
          mimeType: item.mimeType,
          role: item.role,
          mapping: item.mapping || { sceneIds: [], mode: "AUTO" },
        }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { reference?: ReferenceImage } | null) => {
          if (d?.reference) {
            setReferenceImages((prev) => prev.map((r) => (r.id === d.reference!.id ? { ...r, ...d.reference } : r)));
          }
        })
        .catch(() => {});
    }

    // Consult ML model to analyze uploaded image(s) and determine which scenes they fit best
    if (nextRefs.length > 0 && (ideaOrScript.trim() || activeProject?.scenes?.length)) {
      setAnalyzingRefs(true);
      try {
        const res = await fetch("/api/match-references", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scriptText: ideaOrScript.trim() || activeProject?.ideaOrScript || "",
            references: nextRefs,
            scenes: activeProject?.scenes?.map((s, idx) => ({
              scene_id: s.id,
              scene_index: idx,
              narration: s.voiceoverText,
              visual_intent: s.visualPrompt,
            })),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            references?: Array<{
              id: string;
              best_score: number;
              matched_scene_indices: number[];
              reason: string;
            }>;
          };
          if (Array.isArray(data.references)) {
            const byId = new Map(data.references.map((r) => [r.id, r]));
            setReferenceImages((cur) =>
              cur.map((item) => {
                const hit = byId.get(item.id);
                return hit
                  ? {
                      ...item,
                      matchedSceneIndices: hit.matched_scene_indices,
                      matchScore: hit.best_score,
                      matchReason: hit.reason,
                    }
                  : item;
              })
            );
          }
        }
      } catch {
        // non-fatal when ML offline
      } finally {
        setAnalyzingRefs(false);
      }
    }
  };

  const handleGenerate = async (
    forceFresh = false,
    scriptOverride?: string,
    modeOverride?: "auto_expand" | "keep_exact_script"
  ) => {
    const activeScript = (scriptOverride ?? ideaOrScript).trim();
    const activeMode = modeOverride ?? scriptMode;
    if (!activeScript || isGenerating) return;
    setIsGenerating(true);
    setErrorMsg(null);
    setActiveJob(null);
    try {
      const res = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ideaOrScript: activeScript,
          scriptMode: activeMode,
          instructions,
          platform,
          targetAudience,
          captionStyle: captionStyle === "auto" ? undefined : captionStyle,
          captionPosition: "lower_safe",
          captionSize: "large",
          voiceMood: voiceMood === "auto" ? undefined : voiceMood,
          voiceSpeed,
          referenceImages,
          forceFresh,
        }),
      });
      const startData = (await res.json()) as {
        job?: GenerationJobRecord;
        error?: string;
      };
      if (!res.ok || !startData.job) throw new Error(startData.error || "Could not create generation job");

      setActiveJob(startData.job);
      const jobId = startData.job.jobId;

      // Poll persistent job status cleanly until terminal state (COMPLETED / AWAITING_REVIEW / FAILED / CANCELLED)
      while (true) {
        const pollRes = await fetch(`/api/jobs/${jobId}`);
        const pollData = (await pollRes.json()) as {
          job?: GenerationJobRecord;
          project?: VideoProject | null;
        };
        if (pollData.job) {
          setActiveJob(pollData.job);
          const st = pollData.job.status;
          if (st === "COMPLETED" || st === "AWAITING_REVIEW") {
            if (pollData.project) {
              setActiveProject(pollData.project);
              setFramePins([]);
              setProjects((prev) =>
                [pollData.project!, ...prev.filter((p) => p.id !== pollData.project!.id)].slice(0, 25)
              );
            }
            const fbRes = await fetch("/api/feedback");
            const fbData = await fbRes.json().catch(() => ({}));
            if (fbData.memory) setMemory(fbData.memory);
            if (fbData.envBranding) setEnvBranding(fbData.envBranding);
            break;
          }
          if (st === "FAILED" || st === "CANCELLED") {
            if (st === "FAILED") {
              throw new Error(pollData.job.error || "Generation job failed");
            }
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 900));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to generate video");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCancelActiveJob = async () => {
    if (!activeJob) return;
    await fetch(`/api/jobs/${activeJob.jobId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    }).catch(() => {});
  };

  const handleAddPin = (pin: Omit<FramePin, "id" | "number">) => {
    setFramePins((prev) => [
      ...prev,
      {
        ...pin,
        id: `pin-${Date.now()}-${prev.length + 1}`,
        number: prev.length + 1,
      },
    ]);
  };

  const handleRemovePin = (pinId: string) => {
    setFramePins((prev) =>
      prev
        .filter((p) => p.id !== pinId)
        .map((p, idx) => ({ ...p, number: idx + 1 }))
    );
  };

  const handleUpdateProjectDisplay = (patch: Partial<VideoProject>) => {
    if (!activeProject) return;
    const updated = { ...activeProject, ...patch };
    setActiveProject(updated);
    setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  };

  const handleRecordExport = async (projectId: string) => {
    const res = await fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "export", projectId }),
    });
    const data = await res.json();
    if (data.memory) setMemory(data.memory);
  };

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090a0f] text-slate-300">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-neon" /> Verifying studio authentication...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[radial-gradient(ellipse_at_top,#17132f_0%,#090a0f_60%)] p-6 text-slate-100">
        <form
          onSubmit={handleLoginSubmit}
          className="w-full max-w-md space-y-4 rounded-2xl border border-white/10 bg-panel/90 p-6 shadow-2xl"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-neon text-slate-950">
              <Lock className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-extrabold text-white">ReelForge Studio Access</h1>
              <p className="text-xs text-slate-400">Sign in with your provisioned Client ID &amp; Client Token</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-300">Client ID</label>
            <input
              type="text"
              value={loginClientId}
              onChange={(e) => setLoginClientId(e.target.value)}
              placeholder="reelforge_studio_web"
              required
              className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 text-sm text-white outline-none focus:border-neon"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-slate-300">Client Token</label>
            <input
              type="password"
              value={loginClientToken}
              onChange={(e) => setLoginClientToken(e.target.value)}
              placeholder="Provisioned non-predictable secret"
              required
              className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 text-sm text-white outline-none focus:border-neon"
            />
          </div>

          {loginError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
              {loginError}
            </div>
          )}

          <button
            type="submit"
            disabled={loggingIn}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-accent to-neon px-4 py-2.5 text-sm font-bold text-slate-950 disabled:opacity-60"
          >
            {loggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
            Authenticate Studio Session
          </button>

          <p className="rounded-lg border border-white/10 bg-obsidian/70 p-2.5 font-mono text-[11px] text-slate-400">
            Generate credentials: node scripts/generate-client-credentials.mjs --client-id=your_id
          </p>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[radial-gradient(ellipse_at_top,#17132f_0%,#090a0f_55%)] text-slate-100">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-obsidian/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-neon text-slate-950 shadow-lg shadow-accent/30">
              <Clapperboard className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-extrabold tracking-tight text-white">
                ReelForge <span className="text-neon">AI</span>
              </h1>
              <p className="text-[11px] text-slate-400">
                1. Script or Suggest Topic → 2. AI Voiceover &amp; Captions → 3. Chat, Pin Frame
                &amp; Export
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            {mlHealth?.reachable ? (
              <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-3 py-1 font-mono text-[11px] text-cyan-300">
                ML Director: {mlHealth.activeModelVersion || "Connected"}
              </span>
            ) : (
              <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-300">
                ML Offline (Manual Fallback)
              </span>
            )}
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-emerald-300">
              Auto-Learning Active
            </span>
            {authClientId && (
              <button
                type="button"
                onClick={handleLogout}
                title={`Signed in as ${authClientId} — click to sign out`}
                className="flex items-center gap-1 rounded-full border border-white/15 bg-white/5 px-3 py-1 font-mono text-[11px] text-slate-300 hover:border-rose-400/50 hover:text-rose-200"
              >
                {authClientId}
                <LogOut className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main 3-Column Studio Grid */}
      <main className="mx-auto grid max-w-[1600px] grid-cols-1 gap-5 p-4 lg:grid-cols-12 lg:p-5">
        {/* LEFT COLUMN: 1. Script / Suggest Ideas + Voice + References */}
        <section className="space-y-4 lg:col-span-4">
          <div className="space-y-3 rounded-2xl border border-white/10 bg-panel/90 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-bold text-white">
                <Video className="h-4 w-4 text-accent" />
                1. Script, Topic &amp; Voiceover
              </h2>

              <button
                type="button"
                onClick={() => handleSuggestIdeas(false)}
                disabled={isSuggesting}
                className="flex items-center gap-1.5 rounded-lg bg-amber-400/15 px-3 py-1.5 text-xs font-bold text-amber-300 ring-1 ring-amber-400/40 transition hover:bg-amber-400/25 disabled:opacity-50"
              >
                {isSuggesting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Lightbulb className="h-3.5 w-3.5" />
                )}
                Suggest Ideas
              </button>
            </div>

            {/* Suggested Topics Drawer */}
            {suggestions.length > 0 && (
              <div className="space-y-2 rounded-xl border border-amber-400/30 bg-amber-500/[0.06] p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-bold text-amber-300">
                      Viral Topic Ideas (Click one to load)
                    </span>
                    {suggestMeta?.dayKey && (
                      <p className="text-[10px] text-amber-200/70">
                        Daily cache: {suggestMeta.dayKey} ({suggestMeta.source || "curated"})
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleSuggestIdeas(true)}
                      disabled={isSuggesting}
                      title="Refresh new viral topic ideas"
                      className="flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-400/15 px-2 py-1 text-[10px] font-bold text-amber-200 hover:bg-amber-400/25 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${isSuggesting ? "animate-spin" : ""}`} />
                      Refresh
                    </button>
                    <button
                      type="button"
                      onClick={() => setSuggestions([])}
                      className="text-slate-400 hover:text-white"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                <div className="space-y-2">
                  {suggestions.map((sug) => (
                    <button
                      key={sug.id}
                      type="button"
                      onClick={() => {
                        setIdeaOrScript(sug.fullIdeaOrScript);
                        setInstructions("");
                        setVoiceMood("auto");
                        setScriptMode("keep_exact_script");
                        setSuggestions([]);
                      }}
                      className="w-full rounded-lg border border-white/10 bg-obsidian/80 p-2.5 text-left transition hover:border-amber-400/60"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-white">{sug.title}</span>
                        <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-semibold text-neon">
                          {sug.recommendedVoiceMood}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-300">&ldquo;{sug.hookPreview}&rdquo;</p>
                      <p className="mt-0.5 text-[10px] text-emerald-300">{sug.whyItWorks}</p>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Quick Starter Pills (Default empty -> ML auto-picks from script; click to toggle) */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setSelectedStarterLabel(null);
                  setInstructions("");
                }}
                className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold transition ${
                  selectedStarterLabel === null
                    ? "border-cyan-400/60 bg-cyan-500/20 text-cyan-200"
                    : "border-white/10 bg-white/5 text-slate-400 hover:text-white"
                }`}
              >
                Auto (ML from Script)
              </button>
              {STARTER_IDEAS.map((starter) => {
                const active = selectedStarterLabel === starter.label;
                return (
                  <button
                    key={starter.label}
                    type="button"
                    onClick={() => {
                      if (active) {
                        setSelectedStarterLabel(null);
                        setInstructions("");
                      } else {
                        setSelectedStarterLabel(starter.label);
                        setIdeaOrScript(starter.idea);
                        setInstructions(starter.instructions);
                        setTargetAudience(starter.audience);
                      }
                    }}
                    className={`rounded-md border px-2.5 py-1 text-[11px] transition ${
                      active
                        ? "border-neon/70 bg-neon/20 font-semibold text-white"
                        : "border-white/10 bg-white/5 text-slate-300 hover:border-neon/50 hover:text-white"
                    }`}
                  >
                    {starter.label}
                  </button>
                );
              })}
            </div>

            {/* Script Mode Toggle */}
            <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-obsidian p-1 text-[11px]">
              <button
                type="button"
                onClick={() => setScriptMode("auto_expand")}
                className={`rounded-lg py-1.5 font-semibold transition ${
                  scriptMode === "auto_expand"
                    ? "bg-accent text-white"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                Title / Idea → AI Writes All
              </button>
              <button
                type="button"
                onClick={() => setScriptMode("keep_exact_script")}
                className={`rounded-lg py-1.5 font-semibold transition ${
                  scriptMode === "keep_exact_script"
                    ? "bg-neon text-slate-950"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                Use My Exact Script
              </button>
            </div>

            <textarea
              rows={scriptMode === "auto_expand" ? 3 : 6}
              value={ideaOrScript}
              onChange={(e) => setIdeaOrScript(e.target.value)}
              placeholder={
                scriptMode === "keep_exact_script"
                  ? "Paste your full script here (SCENE 1/2/3 markdown or plain lines). Your script text takes top priority; AI fills any missing visuals, timings, headlines & CTA using your feedback history..."
                  : "Just paste a Video Title or Topic (e.g., 'What if the internet shut down forever?') — AI writes the full script, voiceover, visuals & animations..."
              }
              className="w-full rounded-xl border border-white/15 bg-obsidian p-3 text-xs leading-relaxed text-white placeholder-slate-500 focus:border-accent focus:outline-none"
            />

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-400">
                  Target Platform
                </label>
                <select
                  value={platform}
                  onChange={(e) => setPlatform(e.target.value as PlatformTarget)}
                  className="w-full rounded-lg border border-white/15 bg-obsidian px-2.5 py-2 text-xs text-white"
                >
                  <option value="instagram_reels">Instagram Reels (9:16)</option>
                  <option value="youtube_shorts">YouTube Shorts (9:16)</option>
                  <option value="tiktok">TikTok Vertical (9:16)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-slate-400">
                  Target Audience / Niche
                </label>
                <input
                  type="text"
                  value={targetAudience}
                  onChange={(e) => setTargetAudience(e.target.value)}
                  placeholder="e.g. Tech founders, fitness..."
                  className="w-full rounded-lg border border-white/15 bg-obsidian px-2.5 py-2 text-xs text-white"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-slate-400">
                Visual &amp; Pacing Instructions (Auto from script if blank)
              </label>
              <input
                type="text"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="Auto from script context (or add custom pacing/visual notes)..."
                className="w-full rounded-lg border border-white/15 bg-obsidian px-2.5 py-2 text-xs text-white placeholder-slate-500"
              />
            </div>

            {/* Appealing AI Voiceover & Captions */}
            <div className="grid grid-cols-3 gap-2 rounded-xl border border-white/10 bg-obsidian/60 p-2.5">
              <div>
                <div className="flex items-center justify-between gap-1">
                  <label className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase text-slate-400">
                    <Mic className="h-3 w-3 text-neon" />
                    Voice Tone
                  </label>
                  <button
                    type="button"
                    disabled={auditioning}
                    onClick={async () => {
                      setAuditioning(true);
                      try {
                        const res = await fetch("/api/voice-audition", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            mood: voiceMood === "auto" ? "dramatic" : voiceMood,
                            speed: voiceSpeed,
                            sampleText: ideaOrScript.trim().slice(0, 140) || undefined,
                          }),
                        });
                        const data = (await res.json()) as { audioUrl?: string };
                        if (data.audioUrl) setAuditionAudioUrl(data.audioUrl);
                      } finally {
                        setAuditioning(false);
                      }
                    }}
                    className="mb-1 rounded border border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-50"
                  >
                    {auditioning ? "..." : "Audition"}
                  </button>
                </div>
                <select
                  value={voiceMood}
                  onChange={(e) => setVoiceMood(e.target.value as VoiceMood | "auto")}
                  className="w-full rounded-md border border-white/10 bg-panel px-2 py-1.5 text-[11px] text-white"
                >
                  <option value="auto">Auto (Best for Script)</option>
                  <option value="energetic">Energetic Hook</option>
                  <option value="storyteller">Warm Storyteller</option>
                  <option value="authoritative">Confident Pro</option>
                  <option value="warm">Friendly Warm</option>
                  <option value="dramatic">Deep Dramatic</option>
                </select>
                {auditionAudioUrl && (
                  <audio key={auditionAudioUrl} controls autoPlay src={auditionAudioUrl} className="mt-1.5 h-6 w-full" />
                )}
              </div>

              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase text-slate-400">
                  Pace ({voiceSpeed.toFixed(2)}x)
                </label>
                <input
                  type="range"
                  min={0.88}
                  max={1.12}
                  step={0.02}
                  value={voiceSpeed}
                  onChange={(e) => setVoiceSpeed(Number(e.target.value))}
                  className="mt-2 w-full accent-neon"
                />
              </div>

              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase text-slate-400">
                  Captions
                </label>
                <select
                  value={captionStyle}
                  onChange={(e) => setCaptionStyle(e.target.value as CaptionStyle | "auto")}
                  className="w-full rounded-md border border-white/10 bg-panel px-2 py-1.5 text-[11px] text-white"
                >
                  <option value="auto">Auto (Best for Script)</option>
                  <option value="hormozi_pop">Hormozi Pop</option>
                  <option value="bold_highlighter">Highlighter</option>
                  <option value="neon_cyber">Neon Cyber</option>
                  <option value="minimal_editorial">Editorial</option>
                </select>
              </div>
            </div>

            {/* Reference Visuals (Optional — Pipeline unchanged when empty) */}
            <div className="space-y-2 rounded-xl border border-white/10 bg-obsidian/60 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-slate-200">
                  Reference Visuals ({referenceImages.length}/6)
                  {analyzingRefs && <span className="ml-2 text-[10px] text-cyan-300">Analyzing via ML...</span>}
                </span>
                <label className="flex cursor-pointer items-center gap-1 rounded-md bg-white/10 px-2.5 py-1 text-[11px] font-medium text-neon hover:bg-white/20">
                  <ImagePlus className="h-3.5 w-3.5" />
                  Upload Refs
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleUploadReferences}
                    className="hidden"
                  />
                </label>
              </div>

              <div className="flex gap-1.5">
                <input
                  type="url"
                  value={refUrlInput}
                  onChange={(e) => setRefUrlInput(e.target.value)}
                  placeholder="Optional image URL (https://...)..."
                  className="flex-1 rounded-md border border-white/15 bg-panel px-2 py-1 text-[11px] text-white placeholder:text-slate-500"
                />
                <button
                  type="button"
                  disabled={!refUrlInput.trim() || referenceImages.length >= 6 || analyzingRefs}
                  onClick={async () => {
                    const url = refUrlInput.trim();
                    if (!url) return;
                    setAnalyzingRefs(true);
                    try {
                      const res = await fetch("/api/references/ingest", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          sourceType: "URL",
                          sourceUrl: url,
                          role: "subject",
                          mapping: { sceneIds: [], mode: "AUTO" },
                        }),
                      });
                      const data = (await res.json()) as { reference?: ReferenceImage };
                      if (data.reference) {
                        setReferenceImages((prev) => [...prev, data.reference!].slice(0, 6));
                        setRefUrlInput("");
                      }
                    } finally {
                      setAnalyzingRefs(false);
                    }
                  }}
                  className="rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1 text-[10px] font-semibold text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-40"
                >
                  Add URL
                </button>
              </div>

              {referenceImages.length === 0 ? (
                <p className="text-[11px] text-slate-500">
                  Optional: attach or link images for specific scenes/timestamps. Unused or invalid refs fall back cleanly.
                </p>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {referenceImages.map((ref) => {
                    const previewSrc = ref.normalizedAssetUrl || ref.dataUrl;
                    return (
                      <div
                        key={ref.id}
                        className="relative overflow-hidden rounded-lg border border-white/15 bg-panel p-1.5 text-[10px]"
                      >
                        {previewSrc ? (
                          <img src={previewSrc} alt={ref.name} className="mb-1 h-20 w-full rounded object-cover" />
                        ) : (
                          <div className="mb-1 flex h-20 w-full items-center justify-center rounded bg-black/40 text-[9px] text-rose-300">
                            {ref.processingStatus || "NOT_READABLE"}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-1">
                          <span className="truncate font-semibold text-slate-200">{ref.name}</span>
                          <span
                            className={`rounded px-1 py-0.5 text-[8px] font-bold ${
                              ref.processingStatus === "USED" || ref.processingStatus === "READY"
                                ? "bg-emerald-500/20 text-emerald-300"
                                : ref.processingStatus === "NOT_READABLE" || ref.processingStatus === "REJECTED"
                                  ? "bg-rose-500/20 text-rose-300"
                                  : "bg-slate-700 text-slate-300"
                            }`}
                          >
                            {ref.processingStatus || "READY"}
                          </span>
                        </div>
                        {ref.failureReason && (
                          <div className="mt-0.5 truncate text-[9px] text-rose-300" title={ref.failureReason}>
                            {ref.failureReason}
                          </div>
                        )}
                        <div className="mt-1 grid grid-cols-2 gap-1">
                          <select
                            value={ref.mapping?.mode || "AUTO"}
                            onChange={(e) => {
                              const mode = e.target.value as NonNullable<ReferenceImage["mapping"]>["mode"];
                              setReferenceImages((prev) =>
                                prev.map((r) =>
                                  r.id === ref.id
                                    ? { ...r, mapping: { ...(r.mapping || { sceneIds: [] }), mode } }
                                    : r
                                )
                              );
                            }}
                            className="rounded bg-obsidian px-1 py-0.5 text-[9px] text-slate-200"
                          >
                            <option value="AUTO">Auto Match</option>
                            <option value="SCENE">Scene #</option>
                            <option value="TIMESTAMP">Timestamp</option>
                            <option value="BOTH">Both</option>
                          </select>
                          {(ref.mapping?.mode === "SCENE" || ref.mapping?.mode === "BOTH") && (
                            <input
                              type="text"
                              placeholder="Scene # (e.g. 1)"
                              value={(ref.mapping?.sceneIds || []).join(",")}
                              onChange={(e) => {
                                const ids = e.target.value.split(",").map((s) => s.trim()).filter(Boolean);
                                setReferenceImages((prev) =>
                                  prev.map((r) =>
                                    r.id === ref.id
                                      ? { ...r, mapping: { ...(r.mapping || { mode: "SCENE", sceneIds: [] }), sceneIds: ids } }
                                      : r
                                  )
                                );
                              }}
                              className="rounded bg-obsidian px-1 py-0.5 text-[9px] text-white"
                            />
                          )}
                          {(ref.mapping?.mode === "TIMESTAMP" || ref.mapping?.mode === "BOTH") && (
                            <input
                              type="text"
                              placeholder="0-6s"
                              onChange={(e) => {
                                const [a, b] = e.target.value.split("-").map((n) => Number(n.replace(/[^0-9.]/g, "")));
                                setReferenceImages((prev) =>
                                  prev.map((r) =>
                                    r.id === ref.id
                                      ? {
                                          ...r,
                                          mapping: {
                                            ...(r.mapping || { mode: "TIMESTAMP", sceneIds: [] }),
                                            startTimeSec: Number.isFinite(a) ? a : undefined,
                                            endTimeSec: Number.isFinite(b) ? b : undefined,
                                          },
                                        }
                                      : r
                                  )
                                );
                              }}
                              className="rounded bg-obsidian px-1 py-0.5 text-[9px] text-white"
                            />
                          )}
                        </div>
                      <select
                        value={ref.role}
                        onChange={(e) =>
                          setReferenceImages((prev) =>
                            prev.map((r) =>
                              r.id === ref.id
                                ? { ...r, role: e.target.value as ReferenceImage["role"] }
                                : r
                            )
                          )
                        }
                        className="w-full bg-obsidian px-1 py-0.5 text-[10px] text-slate-200"
                      >
                        <option value="subject">Subject</option>
                        <option value="product">Product</option>
                        <option value="style">Style</option>
                        <option value="background">Background</option>
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          setReferenceImages((prev) => prev.filter((r) => r.id !== ref.id))
                        }
                        className="absolute right-1 top-1 rounded bg-black/70 p-1 text-rose-400 hover:bg-black"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>

            {errorMsg && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {errorMsg}
              </div>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={handlePreviewStoryboard}
                disabled={isPreviewingStoryboard || isGenerating || !ideaOrScript.trim()}
                title="Inspect and edit scene storyboard before running visual search & TTS"
                className="flex items-center justify-center gap-1.5 rounded-xl border border-cyan-400/40 bg-cyan-500/10 px-3 py-2.5 text-xs font-bold text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-50"
              >
                {isPreviewingStoryboard ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Storyboard"}
              </button>
              <button
                type="button"
                onClick={() => handleGenerate(false)}
                disabled={isGenerating || !ideaOrScript.trim() || isStoryboardLockedForCurrentStory}
                title={
                  isStoryboardLockedForCurrentStory
                    ? "Locked while storyboard is active for this story — click Approve Storyboard & Generate Video or refresh page"
                    : "Generate Voice & Video"
                }
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-accent to-neon px-4 py-2.5 text-sm font-bold text-slate-950 shadow-lg shadow-accent/25 transition hover:opacity-95 disabled:opacity-50"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Generating Voice &amp; Video...
                  </>
                ) : isStoryboardLockedForCurrentStory ? (
                  <>
                    <Sparkles className="h-4 w-4" />
                    Locked by Storyboard
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" />
                    Generate Video
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleGenerate(true)}
                disabled={isGenerating || !ideaOrScript.trim() || isStoryboardLockedForCurrentStory}
                title={
                  isStoryboardLockedForCurrentStory
                    ? "Locked while storyboard is active for this story"
                    : "Bypass token cache and generate a fresh variation"
                }
                className="flex items-center justify-center rounded-xl border border-white/15 bg-white/5 px-3 text-slate-300 hover:bg-white/10 disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center justify-between pt-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setShowBrandDrawer((v) => !v)}
                className="text-slate-400 underline-offset-2 hover:text-neon hover:underline"
              >
                Brand Identity: {brandAccountName} ({brandCaptionStyle})
              </button>
            </div>

            {showBrandDrawer && (
              <div className="space-y-2 rounded-xl border border-white/15 bg-obsidian/80 p-3 text-xs">
                <div className="font-bold text-white">Account Brand Profile</div>
                <input
                  type="text"
                  value={brandAccountName}
                  onChange={(e) => setBrandAccountName(e.target.value)}
                  placeholder="Account / Brand Name"
                  className="w-full rounded-lg border border-white/15 bg-panel px-2.5 py-1.5 text-xs text-white"
                />
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={brandCaptionStyle}
                    onChange={(e) => setBrandCaptionStyle(e.target.value as CaptionStyle)}
                    className="rounded-lg border border-white/15 bg-panel px-2 py-1.5 text-[11px] text-white"
                  >
                    <option value="bold_highlighter">Highlighter Captions</option>
                    <option value="hormozi_pop">Hormozi Pop</option>
                    <option value="neon_cyber">Neon Cyber</option>
                    <option value="minimal_editorial">Editorial</option>
                  </select>
                  <select
                    value={brandVoiceMood}
                    onChange={(e) => setBrandVoiceMood(e.target.value as VoiceMood)}
                    className="rounded-lg border border-white/15 bg-panel px-2 py-1.5 text-[11px] text-white"
                  >
                    <option value="energetic">Energetic Hook</option>
                    <option value="storyteller">Storyteller</option>
                    <option value="authoritative">Authoritative</option>
                    <option value="warm">Friendly Warm</option>
                    <option value="dramatic">Deep Dramatic</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={platform}
                    onChange={(e) => setPlatform(e.target.value as PlatformTarget)}
                    className="rounded-lg border border-white/15 bg-panel px-2 py-1.5 text-[11px] text-white"
                  >
                    <option value="instagram_reels">Platform: Instagram Reels</option>
                    <option value="youtube_shorts">Platform: YouTube Shorts</option>
                    <option value="tiktok">Platform: TikTok 9:16</option>
                  </select>
                  <select
                    value={brandEndingStrategy}
                    onChange={(e) =>
                      setBrandEndingStrategy(e.target.value as "direct_cta" | "narrative_payoff" | "branded_card")
                    }
                    className="rounded-lg border border-white/15 bg-panel px-2 py-1.5 text-[11px] text-white"
                  >
                    <option value="branded_card">Ending: Branded Card</option>
                    <option value="direct_cta">Ending: Direct CTA</option>
                    <option value="narrative_payoff">Ending: Narrative Payoff</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={handleSaveBrandProfile}
                  disabled={brandSaving}
                  className="w-full rounded-lg bg-accent px-3 py-1.5 text-xs font-bold text-white hover:opacity-90 disabled:opacity-50"
                >
                  {brandSaving ? "Saving..." : "Save Brand Defaults"}
                </button>
              </div>
            )}

            {storyboardScenes && storyboardScenes.length > 0 && (
              <div className="space-y-2 rounded-xl border border-cyan-500/40 bg-cyan-950/20 p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-cyan-200">
                    Storyboard Preview ({storyboardScenes.length} scenes)
                  </span>
                  <button type="button" onClick={() => setStoryboardScenes(null)} className="text-slate-400 hover:text-white">
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                  {storyboardScenes.map((sc, idx) => (
                    <div key={idx} className="space-y-1 rounded-lg border border-white/10 bg-obsidian/80 p-2">
                      <div className="flex items-center justify-between text-[10px] font-bold text-cyan-300">
                        <span>S{idx + 1} • {sc.beatType.toUpperCase()}</span>
                        <span>{sc.durationSec}s</span>
                      </div>
                      <input
                        type="text"
                        value={sc.headlineText}
                        onChange={(e) =>
                          setStoryboardScenes((prev) =>
                            prev ? prev.map((it, i) => (i === idx ? { ...it, headlineText: e.target.value } : it)) : prev
                          )
                        }
                        className="w-full rounded border border-white/10 bg-panel px-2 py-1 text-[11px] font-semibold text-white"
                      />
                      <textarea
                        rows={2}
                        value={sc.voiceoverText}
                        onChange={(e) =>
                          setStoryboardScenes((prev) =>
                            prev ? prev.map((it, i) => (i === idx ? { ...it, voiceoverText: e.target.value } : it)) : prev
                          )
                        }
                        className="w-full rounded border border-white/10 bg-panel px-2 py-1 text-[11px] text-slate-200"
                      />
                      <input
                        type="text"
                        value={sc.visualPrompt}
                        onChange={(e) =>
                          setStoryboardScenes((prev) =>
                            prev ? prev.map((it, i) => (i === idx ? { ...it, visualPrompt: e.target.value } : it)) : prev
                          )
                        }
                        placeholder="Visual direction"
                        className="w-full rounded border border-white/10 bg-panel px-2 py-1 text-[10px] text-slate-400"
                      />
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={handleApproveAndGenerateStoryboard}
                  className="w-full rounded-lg bg-gradient-to-r from-accent to-neon px-3 py-2 text-xs font-bold text-slate-950"
                >
                  Approve Storyboard &amp; Generate Video
                </button>
              </div>
            )}

            {activeJob && (
              <div className="space-y-1.5 rounded-xl border border-cyan-500/30 bg-cyan-500/10 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-cyan-200">
                    Job {activeJob.status} ({activeJob.progressPercent}%)
                  </span>
                  {isGenerating && (
                    <button
                      type="button"
                      onClick={handleCancelActiveJob}
                      className="rounded bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-300 hover:bg-rose-500/30"
                    >
                      Cancel
                    </button>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-gradient-to-r from-accent to-neon transition-all"
                    style={{ width: `${activeJob.progressPercent}%` }}
                  />
                </div>
                <p className="text-[11px] text-slate-300">{activeJob.currentStep}</p>
              </div>
            )}
          </div>

          {/* Recent Projects */}
          {projects.length > 0 && (
            <div className="rounded-2xl border border-white/10 bg-panel/90 p-4">
              <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-300">
                <History className="h-3.5 w-3.5 text-neon" />
                Recent Videos ({projects.length})
              </h3>
              <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                {projects.map((proj) => {
                  const isCopied = copiedProjectId === proj.id;
                  return (
                    <div
                      key={proj.id}
                      onClick={() => {
                        setActiveProject(proj);
                        setFramePins([]);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition ${
                        activeProject?.id === proj.id
                          ? "border-accent bg-accent/15 text-white"
                          : "border-white/10 bg-obsidian/60 text-slate-300 hover:border-white/25"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold">{proj.title}</p>
                        <p className="text-[10px] text-slate-400">
                          {proj.scenes.length} scenes • {proj.totalDurationSec.toFixed(1)}s •{" "}
                          <span className="font-mono text-slate-300">{proj.id}</span>
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            navigator.clipboard?.writeText(proj.id);
                            setCopiedProjectId(proj.id);
                            setTimeout(() => {
                              setCopiedProjectId((cur) => (cur === proj.id ? null : cur));
                            }, 1600);
                          }}
                          title={`Copy Project ID (${proj.id}) for audit`}
                          className={`flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[10px] font-semibold transition ${
                            isCopied
                              ? "border-emerald-400/50 bg-emerald-500/20 text-emerald-300"
                              : "border-white/15 bg-white/5 text-slate-300 hover:border-neon/50 hover:text-white"
                          }`}
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3 w-3" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              Copy ID
                            </>
                          )}
                        </button>
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                          {proj.hookScore}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* CENTER COLUMN: 2. Interactive 9:16 Video Studio & Export */}
        <section className="lg:col-span-4">
          <VideoStudioPlayer
            project={activeProject}
            comments={memory.comments}
            framePins={framePins}
            envBranding={envBranding}
            jumpTarget={jumpTarget}
            onAddPin={handleAddPin}
            onRecordExport={handleRecordExport}
            onUpdateProjectDisplay={handleUpdateProjectDisplay}
          />
        </section>

        {/* RIGHT COLUMN: 3. Unified AI Director Chat & Multi-Pin Fixes */}
        <section className="lg:col-span-4">
          <DirectorChatPanel
            project={activeProject}
            pins={framePins}
            onRemovePin={handleRemovePin}
            onClearPins={() => setFramePins([])}
            onProjectUpdated={(updated, nextMemory, focusSec) => {
              setActiveProject({ ...updated });
              setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...updated } : p)));
              if (nextMemory) setMemory(nextMemory);
              setJumpTarget({
                timeSec: typeof focusSec === "number" ? focusSec : 0,
                nonce: Date.now(),
              });
            }}
          />
        </section>
      </main>

      <div className="px-4 pb-6 lg:px-5">
        <SceneReviewPanel
          project={activeProject}
          onProjectUpdated={(updated, nextMemory) => {
            setActiveProject({ ...updated });
            setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...updated } : p)));
            if (nextMemory) setMemory(nextMemory);
          }}
        />
      </div>
    </div>
  );
}
