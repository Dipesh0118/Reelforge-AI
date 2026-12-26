import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { readDb } from "@/lib/storage";
import { getEnvUrl, getEnvVar } from "@/lib/env-loader";
import {
  executeGeminiWithKeyFailover,
  getCachedGeminiOutput,
  getGeminiApiKeys,
  updateGeminiCache,
} from "@/lib/gemini-cache";
import type { IdeaSuggestion, PlatformTarget } from "@/types/studio";

function getGeminiEndpoint(): string {
  return getEnvUrl("GEMINI_API_BASE_URL");
}

const STANDARD_SCRIPT_SUGGESTIONS: IdeaSuggestion[] = [
  {
    id: "idea-biohack",
    title: "Stop the Noon Crash: 3 Morning Biohacks",
    hookPreview: "Crashing before noon after 8 hours of sleep? Stop reaching for coffee first.",
    archetype: "visual_explainer",
    whyItWorks: "Relatable energy pain point + 3 visual science-backed morning steps.",
    recommendedVoiceMood: "energetic",
    fullIdeaOrScript: `# STOP THE NOON CRASH: 3 MORNING BIOHACKS
**Duration:** 30 seconds
**Format:** Vertical 9:16
**Style:** Cinematic fast-paced explainer
**Voice:** Energetic, clear, engaging
**Music:** Upbeat electronic drive

## SCENE 1 — THE HOOK
**Time:** 0:00–0:04
**Voiceover:**
"Crashing before noon even after eight hours of sleep? Stop touching coffee first."
**Animation:**
- Tired person rubbing eyes at office desk with laptop.
**On-screen text:** STOP THE NOON CRASH
**Sound effects:** Bass drop.

## SCENE 2 — MORNING SUNLIGHT
**Time:** 0:04–0:11
**Voiceover:**
"Step one: get two minutes of unfiltered morning sunlight to reset your brain's circadian clock."
**Animation:**
- Person stepping onto sunny balcony enjoying morning sunlight.
**On-screen text:** 2 MINS MORNING SUNLIGHT
**Sound effects:** Whoosh.

## SCENE 3 — HYDRATE FIRST
**Time:** 0:11–0:18
**Voiceover:**
"Step two: drink a tall glass of mineral water with electrolytes before any stimulants."
**Animation:**
- Tall clear glass of cold water with lemon and ice pouring.
**On-screen text:** ELECTROLYTES BEFORE COFFEE
**Sound effects:** Sparkle.

## SCENE 4 — DELAY CAFFEINE
**Time:** 0:18–0:24
**Voiceover:**
"Then delay your coffee sixty minutes so adenosine clears naturally without an afternoon crash."
**Animation:**
- Fresh espresso pouring into ceramic cup on wooden counter.
**On-screen text:** WAIT 60 MINS FOR COFFEE
**Sound effects:** Pop.

## SCENE 5 — LOCKED-IN FOCUS
**Time:** 0:24–0:30
**Voiceover:**
"Try this routine tomorrow morning and watch your afternoon focus stay unstoppable."
**Animation:**
- Focused founder working productively at clean modern desk.
**On-screen text:** ALL-DAY STEADY FOCUS
**End screen:** SAVE THIS MORNING PROTOCOL`,
  },
  {
    id: "idea-scroll-hook",
    title: "The 3-Second Scroll-Stopper Secret",
    hookPreview: "Never start a Short with 'Hey guys'—open mid-action with curiosity.",
    archetype: "myth_buster",
    whyItWorks: "Contrarian creator advice + immediate visual retention rules.",
    recommendedVoiceMood: "authoritative",
    fullIdeaOrScript: `# THE 3-SECOND SCROLL-STOPPER SECRET
**Duration:** 28 seconds
**Format:** Vertical 9:16
**Style:** High-contrast creator breakdown
**Voice:** Confident, authoritative, fast-paced
**Music:** Upbeat electronic drive

## SCENE 1 — THE HOOK
**Time:** 0:00–0:04
**Voiceover:**
"Never start a Short with 'Hey guys'. Eighty percent of viewers swipe away in two seconds."
**Animation:**
- Person holding smartphone filming vertical video in dark neon studio.
**On-screen text:** STOP SAYING HEY GUYS
**Sound effects:** Bass drop.

## SCENE 2 — COLD OPEN
**Time:** 0:04–0:11
**Voiceover:**
"Instead, open mid-action with a bold visual contrast or a sharp question nobody expects."
**Animation:**
- Video editor timeline on glowing monitor in studio.
**On-screen text:** OPEN WITH CURIOSITY
**Sound effects:** Whoosh.

## SCENE 3 — VISUAL MOTION
**Time:** 0:11–0:18
**Voiceover:**
"Change the visual frame or angle every three seconds so the brain keeps paying attention."
**Animation:**
- Dynamic camera lens closeup with dramatic studio lighting.
**On-screen text:** NEW VISUAL EVERY 3S
**Sound effects:** Pop.

## SCENE 4 — READABLE CAPTIONS
**Time:** 0:18–0:24
**Voiceover:**
"Add bright word-by-word captions so silent scrollers lock onto every single line."
**Animation:**
- Person watching vertical reels on smartphone screen at night.
**On-screen text:** CAPTIONS LOCK ATTENTION
**Sound effects:** Sparkle.

## SCENE 5 — THE CTA
**Time:** 0:24–0:28
**Voiceover:**
"Use these three shifts on your next upload and watch your retention curve jump."
**Animation:**
- Analytics chart rising upward on laptop screen.
**On-screen text:** TRY THIS ON YOUR NEXT REEL
**End screen:** SAVE FOR YOUR NEXT EDIT`,
  },
  {
    id: "idea-ai-workflow",
    title: "3 AI Systems Saving 10 Hours a Week",
    hookPreview: "Most people use AI like a search bar. Build these 3 automated loops instead.",
    archetype: "fast_listicle",
    whyItWorks: "Concrete time-saving promise + clear 3-step visual breakdown.",
    recommendedVoiceMood: "energetic",
    fullIdeaOrScript: `# 3 AI SYSTEMS SAVING 10 HOURS A WEEK
**Duration:** 30 seconds
**Format:** Vertical 9:16
**Style:** Futuristic tech explainer
**Voice:** Energetic, sharp, conversational
**Music:** Upbeat electronic drive

## SCENE 1 — THE HOOK
**Time:** 0:00–0:04
**Voiceover:**
"Most people still use AI like a basic search bar and waste hours retyping prompts."
**Animation:**
- Software engineer typing on glowing laptop keyboard in dark workspace.
**On-screen text:** STOP RETYPING AI PROMPTS
**Sound effects:** Bass drop.

## SCENE 2 — VOICE TO ACTION
**Time:** 0:04–0:11
**Voiceover:**
"System one: turn quick voice notes directly into structured tasks, scripts, and briefs."
**Animation:**
- Studio condenser microphone recording voice waveform in dark room.
**On-screen text:** VOICE NOTES TO WORKFLOW
**Sound effects:** Whoosh.

## SCENE 3 — REUSABLE TEMPLATES
**Time:** 0:11–0:18
**Voiceover:**
"System two: reuse compact structured schemas instead of explaining your format from scratch."
**Animation:**
- Clean futuristic code dashboard on dual computer monitors.
**On-screen text:** REUSE COMPACT SCHEMAS
**Sound effects:** Pop.

## SCENE 4 — FEEDBACK MEMORY
**Time:** 0:18–0:24
**Voiceover:**
"System three: save every correction into memory so your model never repeats the same mistake."
**Animation:**
- Glowing neural network artificial intelligence abstract visual.
**On-screen text:** LEARN FROM EVERY FIX
**Sound effects:** Sparkle.

## SCENE 5 — THE RESULT
**Time:** 0:24–0:30
**Voiceover:**
"Stack these three systems once and reclaim ten focused hours every single week."
**Animation:**
- Relaxed founder smiling with coffee in modern bright office.
**On-screen text:** SAVE 10 HOURS WEEKLY
**End screen:** FOLLOW FOR MORE AI SYSTEMS`,
  },
  {
    id: "idea-what-if-sleep",
    title: "What If Humans Never Needed Sleep?",
    hookPreview: "Imagine gaining eight extra hours every night. Here is what breaks first.",
    archetype: "hook_story",
    whyItWorks: "High-curiosity 'What If' narrative with strong visual contrast.",
    recommendedVoiceMood: "dramatic",
    fullIdeaOrScript: `# WHAT IF HUMANS NEVER NEEDED SLEEP?
**Duration:** 50 seconds
**Format:** Vertical 9:16
**Style:** 3D animated cinematic explainer
**Voice:** Dramatic, curious, slightly suspenseful
**Music:** Low suspenseful electronic music that builds throughout

## SCENE 1 — THE HOOK
**Time:** 0:00–0:06
**Voiceover:**
"Imagine waking up tomorrow and humans never needed sleep again. Twenty-four waking hours every single day."
**Animation:**
- Dramatic illuminated city skyline at midnight from above.
**On-screen text:** 24 HOURS AWAKE FOREVER?
**Sound effects:** Bass drop.

## SCENE 2 — CITIES NEVER CLOSE
**Time:** 0:06–0:14
**Voiceover:**
"At first it feels like a superpower. Offices, factories, and streets run nonstop without anyone closing their eyes."
**Animation:**
- Busy neon night street traffic with glowing car light trails.
**On-screen text:** ZERO DOWNTIME WORLD
**Sound effects:** Whoosh.

## SCENE 3 — ECONOMIC PRESSURE
**Time:** 0:14–0:22
**Voiceover:**
"Then economics shifts fast. Employers expect twelve-hour shifts and rest stops being treated as a basic biological need."
**Animation:**
- Office workers at illuminated computer monitors late at night.
**On-screen text:** 12-HOUR SHIFTS NORMALIZED
**Sound effects:** Pop.

## SCENE 4 — THE BRAIN TRAP
**Time:** 0:22–0:31
**Voiceover:**
"Here is the biological catch: your brain flushes toxic metabolic waste primarily during deep slow-wave sleep."
**Animation:**
- Glowing 3D human brain neurons visualization in laboratory.
**On-screen text:** BRAIN DETOX STOPS
**Sound effects:** Riser.

## SCENE 5 — MEMORY DECAY
**Time:** 0:31–0:41
**Voiceover:**
"Without that nightly reset, short-term memories fail to lock in and emotional focus unravels across entire cities."
**Animation:**
- Tired student staring blankly at scattered notes on desk.
**On-screen text:** MEMORIES FAIL TO LOCK
**Sound effects:** Whoosh.

## SCENE 6 — FINAL INSIGHT
**Time:** 0:41–0:50
**Voiceover:**
"Sleep is not lost productivity—it is the maintenance cycle that keeps consciousness intact. Would you still trade it away?"
**Animation:**
- Peaceful warm sunrise light entering calm modern bedroom window.
**On-screen text:** WOULD YOU GIVE UP SLEEP?
**End screen:** LIKE & FOLLOW FOR MORE`,
  },
  {
    id: "idea-micro-prompts",
    title: "Why 90% of AI Prompts Fail (Fix in 3 Steps)",
    hookPreview: "Writing huge paragraphs to ChatGPT makes answers worse—use this 3-part schema instead.",
    archetype: "fast_listicle",
    whyItWorks: "Immediate frustration hook + concrete step-by-step developer payoff.",
    recommendedVoiceMood: "authoritative",
    fullIdeaOrScript: `# WHY 90% OF AI PROMPTS FAIL
**Duration:** 50 seconds
**Format:** Vertical 9:16
**Style:** High-contrast tech explainer
**Voice:** Confident, energetic, clear
**Music:** Upbeat electronic drive

## SCENE 1 — THE HOOK
**Time:** 0:00–0:06
**Voiceover:**
"Stop typing six-paragraph prompts into AI models. Long rambling instructions dilute attention and trigger generic hallucinations."
**Animation:**
- Frustrated developer staring at cluttered laptop screen in studio.
**On-screen text:** LONG PROMPTS BREAK AI
**Sound effects:** Bass drop.

## SCENE 2 — DEFINE ROLE
**Time:** 0:06–0:15
**Voiceover:**
"Step one: lock the output schema first. Tell the model the exact JSON fields or bullet structure before adding context."
**Animation:**
- Software engineer typing structured code on dark monitor.
**On-screen text:** 1. LOCK THE SCHEMA
**Sound effects:** Whoosh.

## SCENE 3 — TOP CONSTRAINTS
**Time:** 0:15–0:24
**Voiceover:**
"Step two: inject only your top three hard constraints instead of dumping fifty messy style preferences at once."
**Animation:**
- Minimalist dashboard displaying clean numbered checklist cards.
**On-screen text:** 2. TOP 3 CONSTRAINTS
**Sound effects:** Pop.

## SCENE 4 — FEW-SHOT ANCHOR
**Time:** 0:24–0:33
**Voiceover:**
"Step three: attach one real before-and-after example so tone and formatting match your target in one pass."
**Animation:**
- Side-by-side comparison cards on glowing tablet screen.
**On-screen text:** 3. ONE REAL EXAMPLE
**Sound effects:** Sparkle.

## SCENE 5 — TOKEN SAVINGS
**Time:** 0:33–0:42
**Voiceover:**
"You slash token spend by more than half while getting crisp, repeatable outputs every single run."
**Animation:**
- Rising analytics performance graph on bright monitor screen.
**On-screen text:** 50% FEWER TOKENS
**Sound effects:** Whoosh.

## SCENE 6 — CLOSING CTA
**Time:** 0:42–0:50
**Voiceover:**
"Audit your longest saved prompt tonight, cut the fluff by half, and save this system before your next project."
**Animation:**
- Confident tech founder smiling at clean organized workstation.
**On-screen text:** AUDIT YOUR NEXT PROMPT
**End screen:** SAVE FOR YOUR AI WORKFLOW`,
  },
  {
    id: "idea-roman-concrete",
    title: "Why Roman Concrete Lasts 2,000 Years (And Ours Cracks)",
    hookPreview: "Modern steel bridges crumble in 50 years while Roman sea walls still stand after two millennia.",
    archetype: "myth_buster",
    whyItWorks: "Surprising historical mystery + real chemistry reveal.",
    recommendedVoiceMood: "storyteller",
    fullIdeaOrScript: `# WHY ROMAN CONCRETE LASTS 2,000 YEARS
**Duration:** 52 seconds
**Format:** Vertical 9:16
**Style:** Documentary + scientific visualization
**Voice:** Curious, authoritative storyteller
**Music:** Deep atmospheric cinematic pulse

## SCENE 1 — THE HOOK
**Time:** 0:00–0:07
**Voiceover:**
"Modern steel bridges start crumbling in fifty years, yet ancient Roman concrete piers still survive pounding ocean waves after two thousand years."
**Animation:**
- Ancient Roman stone aqueduct and coastal ruin against bright sea waves.
**On-screen text:** 2,000 YEARS WITHOUT CRACKS?
**Sound effects:** Bass drop.

## SCENE 2 — MODERN WEAKNESS
**Time:** 0:07–0:16
**Voiceover:**
"Today's concrete relies on iron rebar inside. Once salty water seeps into tiny fractures, the steel rusts, expands, and shatters the wall."
**Animation:**
- Cracked weathered concrete bridge pillar near ocean water.
**On-screen text:** STEEL RUSTS FROM INSIDE
**Sound effects:** Whoosh.

## SCENE 3 — VOLCANIC ASH
**Time:** 0:16–0:25
**Voiceover:**
"Roman engineers mixed volcanic ash with unslaked hot lime, trapping tiny reactive white mineral pockets right inside the stone."
**Animation:**
- Volcanic rock texture and bright glowing mineral crystal macro view.
**On-screen text:** HOT-MIXED VOLCANIC ASH
**Sound effects:** Sparkle.

## SCENE 4 — SELF HEALING
**Time:** 0:25–0:35
**Voiceover:**
"Whenever seawater enters a microscopic crack, it dissolves those lime pockets and recrystallizes new calcium minerals—literally healing the stone automatically."
**Animation:**
- Animated mineral crystal growth closing rock fracture under water.
**On-screen text:** CONCRETE HEALS ITSELF
**Sound effects:** Riser.

## SCENE 5 — MODERN REVIVAL
**Time:** 0:35–0:44
**Voiceover:**
"Materials scientists only proved how hot-mixing worked recently, unlocking self-healing low-carbon concrete for future coastal cities."
**Animation:**
- Modern civil engineers inspecting bright coastal architecture structure.
**On-screen text:** BACK TO ANCIENT TECH
**Sound effects:** Pop.

## SCENE 6 — FINAL QUESTION
**Time:** 0:44–0:52
**Voiceover:**
"Sometimes the biggest breakthrough hides two millennia behind us. Which ancient invention still beats modern tech today?"
**Animation:**
- Sunset over Roman Pantheon dome opening with bright sky rays.
**On-screen text:** ANCIENT TECH STILL WINS?
**End screen:** SAVE & FOLLOW FOR MORE`,
  },
];

export async function POST(req: NextRequest) {
  const { response } = requireAuth(req);
  if (response) return response;
  try {
    const body = (await req.json()) as {
      niche?: string;
      platform?: PlatformTarget;
      currentIdea?: string;
      refresh?: boolean;
      refreshCount?: number;
      avoidTitles?: string[];
    };
    const niche = (body.niche || "creators, tech, productivity, and lifestyle").trim();
    const platform = body.platform || "instagram_reels";
    const useCacheOnly = body.refresh === false;
    const refreshCount = Math.max(0, Number(body.refreshCount) || 0);
    const avoidTitles = Array.isArray(body.avoidTitles) ? body.avoidTitles.slice(0, 12) : [];

    // Daily cache key rotates automatically every calendar day
    const dayKey = new Date().toISOString().slice(0, 10);
    const cacheKey = { niche: niche.toLowerCase(), platform, dayKey };

    if (useCacheOnly) {
      const cached = getCachedGeminiOutput<IdeaSuggestion[]>("suggest_ideas", cacheKey);
      if (cached.hit && Array.isArray(cached.entry?.output) && cached.entry.output.length > 0) {
        return NextResponse.json({
          ideas: cached.entry.output,
          source: "gemini_daily_cache",
          dayKey,
          cacheHit: true,
        });
      }
    }

    const db = readDb();
    const topArms = [...db.memory.arms].sort((a, b) => b.avgReward - a.avgReward).slice(0, 2);
    const preferredTypes = topArms.map((a) => `${a.archetype} (${a.hookFormula})`).join(", ");

    const apiKey = getEnvVar("GEMINI_API_KEY") || "";
    const keys = getGeminiApiKeys();
    const model = getEnvVar("GEMINI_MODEL") || "gemini-flash-latest";
    let geminiFailureReason: string | undefined;

    if (keys.length > 0) {
      try {
        const avoidClause =
          avoidTitles.length > 0
            ? `Do NOT repeat any of these titles/angles: ${avoidTitles.join(" | ")}. `
            : "";
        const prompt =
          `Suggest 3 fresh, high-retention viral ${platform} short-video scripts for date ${dayKey} (batch #${refreshCount + 1}, nonce=${Date.now().toString(36)}) targeting audience/niche: "${niche}". ` +
          `${avoidClause}` +
          `Best performing styles in memory: ${preferredTypes}. ` +
          `Each fullIdeaOrScript MUST be 35-50 seconds total (4-5 concrete scenes) in structured Director markdown format: ` +
          `# TITLE\\n**Duration:** 45 seconds\\n**Format:** Vertical 9:16\\n**Style:** ...\\n**Voice:** ...\\n**Music:** ...\\n\\n` +
          `## SCENE 1 — THE HOOK\\n**Time:** 0:00–0:05\\n**Voiceover:** "..."\\n**Animation:**\\n- Concrete visual description (specific person, action, object, environment)\\n**On-screen text:** SHORT PUNCHY HEADLINE\\n**Sound effects:** Bass drop.\\n` +
          `...ending with **End screen:** SPECIFIC ENGAGING QUESTION OR CTA.\\n` +
          `Return ONLY valid JSON: { "ideas": [{ "title": string, "hookPreview": string, "fullIdeaOrScript": string, "archetype": "hook_story"|"fast_listicle"|"visual_explainer"|"product_showcase"|"myth_buster"|"cinematic_quote", "whyItWorks": string, "recommendedVoiceMood": "energetic"|"storyteller"|"authoritative"|"warm"|"dramatic" }] }`;

        const execRes = await executeGeminiWithKeyFailover({
          url: `${getGeminiEndpoint()}/${model}:generateContent`,
          model,
          source: "api/suggest-ideas",
          timeoutMs: 25000,
          body: {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.9,
              responseMimeType: "application/json",
            },
          },
        });
        if (execRes.status === 429) {
          geminiFailureReason = "quota_429";
        }

        const raw = execRes.rawText;
        if (execRes.ok) {
          const outer = JSON.parse(raw) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          let inner = outer?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          inner = inner.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
          if (inner) {
            const parsed = JSON.parse(inner) as { ideas?: Array<Partial<IdeaSuggestion>> };
            if (Array.isArray(parsed.ideas) && parsed.ideas.length > 0) {
              const ideas: IdeaSuggestion[] = parsed.ideas.slice(0, 4).map((it, idx) => ({
                id: `gem-idea-${Date.now()}-${idx}`,
                title: String(it.title || "Viral Short Topic"),
                hookPreview: String(it.hookPreview || ""),
                fullIdeaOrScript: String(it.fullIdeaOrScript || ""),
                archetype: (it.archetype as IdeaSuggestion["archetype"]) || "hook_story",
                whyItWorks: String(it.whyItWorks || "High curiosity opening"),
                recommendedVoiceMood:
                  (it.recommendedVoiceMood as IdeaSuggestion["recommendedVoiceMood"]) || "energetic",
              }));
              updateGeminiCache({
                kind: "suggest_ideas",
                keyPayload: cacheKey,
                queryText: `${niche} ${platform} ${dayKey}`,
                output: ideas,
                model,
              });
              return NextResponse.json({ ideas, source: "gemini", dayKey, cacheHit: false });
            }
          }
          geminiFailureReason = "empty_gemini_json";
        } else {
          geminiFailureReason = geminiFailureReason || `http_${execRes.status}`;
        }
      } catch (e) {
        geminiFailureReason = e instanceof Error ? e.message : "fetch_error";
      }
    } else {
      geminiFailureReason = "missing_api_key";
    }

    // Offline/rate-limited fallback #1: return daily Gemini cache if available before static templates
    const cachedFallback = getCachedGeminiOutput<IdeaSuggestion[]>("suggest_ideas", cacheKey);
    if (cachedFallback.hit && Array.isArray(cachedFallback.entry?.output) && cachedFallback.entry.output.length > 0) {
      return NextResponse.json({
        ideas: cachedFallback.entry.output,
        source: "gemini_daily_cache",
        dayKey,
        cacheHit: true,
        fallbackReason: geminiFailureReason,
      });
    }

    // Fallback #2: Rotate 4 ideas per day + per explicit refresh click when Gemini is unavailable/rate-limited
    const dayOffset = dayKey
      .split("-")
      .reduce((acc, num) => acc + (parseInt(num, 10) || 0), 0);
    const total = STANDARD_SCRIPT_SUGGESTIONS.length;
    const startIdx = (dayOffset + refreshCount * 2) % total;
    const rotated: IdeaSuggestion[] = [];
    for (let i = 0; i < Math.min(4, total); i++) {
      rotated.push(STANDARD_SCRIPT_SUGGESTIONS[(startIdx + i) % total]);
    }

    return NextResponse.json({
      ideas: rotated,
      source: "standard_director_templates",
      dayKey,
      cacheHit: false,
      fallbackReason: geminiFailureReason,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to suggest ideas" },
      { status: 500 }
    );
  }
}
