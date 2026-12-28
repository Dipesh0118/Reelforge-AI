"""Module 1: Script Intelligence Engine (NLP segmentation, intent, claims, M4/M5 predictions)."""

from __future__ import annotations

import re
import uuid
from pathlib import Path
from typing import Any

from datasets.schema import EmotionLabel, SceneRepresentation, StandardScriptRepresentation, VisualCategory
from feature_extraction.text_features import compute_semantic_similarity, cosine_similarity, tokenize_semantic
from semantic.text_encoder import encode_texts
from models.specialists import EmotionClassifier, SceneTypeClassifier

_SUBJECT_NOUNS = [
    "brain", "eye", "eyes", "pupil", "memory", "memories", "child", "childhood", "photograph",
    "basketball", "court", "glass", "water", "mirror", "reflection", "phone", "smartphone",
    "whatsapp", "upi", "payment", "atm", "map", "maps", "gps", "satellite", "earth", "city",
    "hospital", "doctor", "ambulance", "factory", "truck", "ship", "port", "supermarket",
    "laptop", "keyboard", "programmer", "code", "token", "microchip", "office", "founder",
    "sun", "sunlight", "beam", "sky", "birds", "ocean", "oceans", "forest", "planet",
    "darkness", "star", "stars", "galaxy", "frozen", "greenhouse", "greenhouses", "shadow",
    "coffee", "money", "stock", "clock",
    "orbital", "station", "astronaut", "space", "orbit", "rocket", "spine", "vertebrae",
    "discs", "gravity", "microgravity", "heart", "blood", "bone", "skeleton", "squat", "exercise",
]


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")
    return slug[:48] or "general_topic"


def extract_factual_claims(sentence: str, full_context: str = "") -> tuple[str, list[dict[str, Any]]]:
    """Distinguishes literal scientific/statistical claims from metaphors or hypotheticals."""
    s_low = sentence.lower()
    if re.search(r"\b(imagine|what if|could you|would humanity|suppose|picture this|would you)\b", s_low):
        return "hypothetical", []
    if re.search(r"\b(lying to you|stone age|world goes dark|magic|time travel|superpower|spring effect)\b", s_low) and not re.search(
        r"(\b\d+%|\b(?:\d+|one|two|three|four|five|six|ten|twenty|thirty|sixty|seventy|hundred)\s*(?:percent|seconds|minutes|hours|days|inches|liters)\b)",
        s_low,
    ):
        return "metaphor", []

    claims: list[dict[str, Any]] = []
    if re.search(
        r"(\b\d+%|\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twenty(?:-three)?|thirty|fifty|sixty|seventy|eighty|ninety|hundred)\s*(?:%|percent|seconds|minutes|hours|days|inches|liters|million|billion|x)\b)",
        s_low,
    ):
        claims.append(
            {
                "claim": sentence.strip(),
                "claim_type": "statistical",
                "evidence_required": True,
                "verification_status": "needs_source_grounding",
            }
        )
        return "statistical", claims

    if re.search(
        r"\b(brain reconstructs|neurons?|cortisol|melatonin|dopamine|gps satellites?|radio broadcasts?|hospitals? switch|inattentional blindness|predicts|gravity|vertebrae|spinal discs?|bone mineral density|microgravity)\b",
        s_low,
    ):
        claims.append(
            {
                "claim": sentence.strip(),
                "claim_type": "literal_scientific",
                "evidence_required": True,
                "verification_status": "scientifically_plausible_needs_accurate_visual",
            }
        )
        return "literal_scientific", claims

    return "narrative", claims


def extract_character_profile(raw_script: str, topic: str) -> dict[str, Any]:
    """Extracts a consistent recurring character or focal subject profile across scenes."""
    m = re.search(r"\*\*Main Character:?\*\*\s*([^\n]+)", raw_script, flags=re.I)
    if m:
        desc = m.group(1).strip()
        return {"has_recurring_character": True, "character_description": desc, "continuity_lock": True}
    low = raw_script.lower()
    if any(k in low for k in ("person", "narrator", "creator", "doctor", "founder", "child", "player", "mirror")):
        return {
            "has_recurring_character": True,
            "character_description": f"Consistent everyday human subject aligned with '{topic[:48]}'",
            "continuity_lock": True,
        }
    return {"has_recurring_character": False, "character_description": "", "continuity_lock": False}


def _detect_structural_flags(sentence: str, full_context: str = "") -> dict[str, Any]:
    low = f"{sentence} {full_context}".lower()
    sent_low = sentence.lower()
    claim_type, _ = extract_factual_claims(sentence, full_context)
    is_literal_fact = claim_type in ("literal_scientific", "statistical")
    return {
        "is_real_world_event": bool(re.search(r"\b(hospital|port|airport|street|shop|supermarket|traffic|cash|market|court|truck)\b", sent_low)),
        "is_visual_experiment": bool(re.search(r"\b(illusion|count the|did you notice|focus on|optical|mirror|shades|blindness|trick)\b", sent_low)),
        "contains_statistics": claim_type == "statistical",
        "explains_scientific_mechanism": bool(re.search(r"\b(brain|neuron|synapse|reconstruct|predict|memory|memories|signal|satellite|sleep|metabolic|cortisol|dopamine)\b", sent_low)),
        "describes_abstract_concept": bool(re.search(r"\b(reality|future|truth|illusion|connected|time|consciousness|mind|economy|nightmare)\b", sent_low)),
        "contains_software_steps": bool(re.search(r"\b(whatsapp|app|apps|upi|qr|payment|dashboard|google maps|code|json|api|schema|token|prompt|screen)\b", sent_low)),
        "contains_factual_claim": is_literal_fact,
    }


def _infer_scene_role(idx: int, total: int, sentence: str, header: str = "") -> str:
    low = f"{header} {sentence}".lower()
    if idx == 0 or "hook" in low:
        return "hook"
    if idx == total - 1 and any(k in low for k in ("ending", "question", "could you", "how much", "comment", "follow", "survive", "dependent")):
        return "cta"
    if "twist" in low or "but wait" in low or "strangely" in low or "bigger shock" in low:
        return "twist"
    if "reveal" in low or "here's the scary" in low:
        return "reveal"
    if any(k in low for k in ("hospital", "try this", "study", "for example", "experiment", "reconstruct", "aftermath", "eight minutes")):
        return "scientific_explanation" if any(k in low for k in ("brain", "memory", "reconstruct", "sunlight", "orbit", "gravity")) else "proof"
    return "build"


def _extract_subjects_and_action(sentence: str, topic: str, visual_hint: str = "") -> tuple[str, str | None, str]:
    tokens = tokenize_semantic(f"{visual_hint} {sentence}".strip())
    visual_tokens = tokenize_semantic(visual_hint) if visual_hint else []
    topic_tokens = tokenize_semantic(topic)
    base_pool = list(dict.fromkeys((visual_tokens or tokens) + tokens))
    if topic and len(base_pool) > 1:
        # Rank candidate subjects by semantic similarity to topic + sentence meaning (no hardcoded noun lists)
        scored = sorted(
            base_pool[:10],
            key=lambda tok: (
                1.0 if tok in topic_tokens else 0.0,
                compute_semantic_similarity(tok, f"{topic}. {sentence}"[:160])[0],
            ),
            reverse=True,
        )
        picked = scored[:3]
    else:
        picked = base_pool[:3]
    if not picked:
        picked = topic_tokens[:2] or ["visual_subject"]

    primary = picked[0]
    secondary = picked[1] if len(picked) > 1 else (topic_tokens[0] if topic_tokens and topic_tokens[0] != primary else None)

    verb_match = re.search(
        r"\b([a-z]{3,}s|[a-z]{3,}ing|[a-z]{3,}ed)\b",
        f"{visual_hint} {sentence}".lower(),
    )
    action = verb_match.group(1) if verb_match else "demonstrates"
    return primary, secondary, f"{primary}_{action}"


def _parse_header_duration(header: str, body: str) -> float | None:
    for src in (header, body[:240]):
        m_col = re.search(r"(\d+):(\d{2})\s*[–\-to]+\s*(\d+):(\d{2})", src, flags=re.I)
        if m_col:
            d = (int(m_col.group(3)) * 60 + int(m_col.group(4))) - (int(m_col.group(1)) * 60 + int(m_col.group(2)))
            if 1.8 <= d <= 24.0:
                return float(round(d, 2))
        m_sec = re.search(r"(?:\(|\bTime:?\*?\*?\s*|\b)(\d+)\s*[–\-to]+\s*(\d+)\s*(?:s|sec|secs|seconds)\b", src, flags=re.I)
        if m_sec:
            d = int(m_sec.group(2)) - int(m_sec.group(1))
            if 1.8 <= d <= 24.0:
                return float(round(d, 2))
    return None


_BEAT_GEMINI_COOLDOWN_UNTIL: float = 0.0


def _consult_gemini_beat_groups_cached(
    sentences: list[str],
    base_dir: Path | None = None,
) -> list[list[int]] | None:
    """Cache-first Gemini grouping of sentences into semantic beats (returns index groups only, never alters narration)."""
    global _BEAT_GEMINI_COOLDOWN_UNTIL
    import hashlib
    import json
    import os
    import time
    import httpx

    if len(sentences) <= 1:
        return [[0]] if sentences else []

    norm_key = hashlib.sha256("||".join(" ".join(s.lower().split()) for s in sentences).encode("utf-8")).hexdigest()[:20]
    cache_path = (base_dir / "data" / "cache" / "beat_grouping_cache.json") if base_dir else None
    cache_data: dict[str, list[list[int]]] = {}
    if cache_path and cache_path.exists():
        try:
            cache_data = json.loads(cache_path.read_text("utf-8"))
            if norm_key in cache_data and isinstance(cache_data[norm_key], list):
                return cache_data[norm_key]
        except Exception:
            cache_data = {}

    if time.time() < _BEAT_GEMINI_COOLDOWN_UNTIL:
        return None

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    base_url = os.environ.get("GEMINI_API_BASE_URL", "").strip().rstrip("/")
    model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()
    if not api_key or not base_url:
        return None

    numbered = "\n".join(f"{i}: {s}" for i, s in enumerate(sentences))
    prompt = (
        "Group these consecutive script sentences into semantic storytelling beats for a short-form video. "
        "Keep connected setup/explanation sentences together; start a new beat on contrast, reveal, or new visual moment. "
        'Reply ONLY JSON {"groups": [[0,1], [2], ...]} covering every index 0..'
        + str(len(sentences) - 1)
        + " in order.\nSentences:\n"
        + numbered[:1500]
    )
    try:
        resp = httpx.post(
            f"{base_url}/{model}:generateContent",
            headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
            json={"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.1, "maxOutputTokens": 120}},
            timeout=4.5,
        )
        if resp.status_code == 429 or resp.status_code >= 500:
            _BEAT_GEMINI_COOLDOWN_UNTIL = time.time() + 120.0
            return None
        if resp.status_code != 200:
            return None
        raw = resp.json().get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
        start, end = raw.find("{"), raw.rfind("}")
        if start >= 0 and end > start:
            parsed = json.loads(raw[start : end + 1])
            groups = parsed.get("groups")
            if isinstance(groups, list):
                flat = [idx for g in groups if isinstance(g, list) for idx in g]
                if flat == list(range(len(sentences))):
                    if cache_path:
                        cache_path.parent.mkdir(parents=True, exist_ok=True)
                        cache_data[norm_key] = groups
                        cache_path.write_text(json.dumps(cache_data, indent=2), encoding="utf-8")
                    return groups
    except Exception:
        _BEAT_GEMINI_COOLDOWN_UNTIL = time.time() + 60.0
    return None


def _consult_gemini_scene_plan_cached(
    topic: str,
    segments: list[dict[str, Any]],
    base_dir: Path | None = None,
) -> list[dict[str, Any]] | None:
    """One cache-first Gemini call per script for per-beat environment/purpose/voice mood (falls back to ML when unavailable)."""
    global _BEAT_GEMINI_COOLDOWN_UNTIL
    import hashlib
    import json
    import os
    import time
    import httpx

    if not segments:
        return None

    joined = "||".join(str(s.get("narration") or "")[:120] for s in segments[:12])
    norm_key = hashlib.sha256(f"{topic.lower()}::{joined.lower()}".encode("utf-8")).hexdigest()[:20]
    cache_path = (base_dir / "data" / "cache" / "scene_plan_gemini_cache.json") if base_dir else None
    cache_data: dict[str, list[dict[str, Any]]] = {}
    if cache_path and cache_path.exists():
        try:
            cache_data = json.loads(cache_path.read_text("utf-8"))
            if norm_key in cache_data and isinstance(cache_data[norm_key], list):
                return cache_data[norm_key]
        except Exception:
            cache_data = {}

    if time.time() < _BEAT_GEMINI_COOLDOWN_UNTIL:
        return None

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    base_url = os.environ.get("GEMINI_API_BASE_URL", "").strip().rstrip("/")
    model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()
    if not api_key or not base_url:
        return None

    lines = "\n".join(f"{i}: {str(s.get('narration') or '')[:140]}" for i, s in enumerate(segments[:12]))
    prompt = (
        f"Topic: {topic}\n"
        "For each numbered beat, reply ONLY JSON {\"beats\": [{\"narrative_purpose\": \"hook|context|explanation|example|escalation|reveal|proof|resolution|cta\", "
        "\"environment\": \"concise visual setting\", \"voice_mood\": \"curious|suspenseful|excited|calm|serious\", \"delivery_note\": \"short note\"}]}.\n"
        + lines
    )
    try:
        resp = httpx.post(
            f"{base_url}/{model}:generateContent",
            headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
            json={"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.15, "maxOutputTokens": 450}},
            timeout=5.0,
        )
        if resp.status_code == 429 or resp.status_code >= 500:
            _BEAT_GEMINI_COOLDOWN_UNTIL = time.time() + 120.0
            return None
        if resp.status_code != 200:
            return None
        raw = resp.json().get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
        start, end = raw.find("{"), raw.rfind("}")
        if start >= 0 and end > start:
            parsed = json.loads(raw[start : end + 1])
            beats = parsed.get("beats")
            if isinstance(beats, list) and len(beats) > 0:
                if cache_path:
                    cache_path.parent.mkdir(parents=True, exist_ok=True)
                    cache_data[norm_key] = beats
                    cache_path.write_text(json.dumps(cache_data, indent=2), encoding="utf-8")
                return beats
    except Exception:
        _BEAT_GEMINI_COOLDOWN_UNTIL = time.time() + 60.0
    return None


def segment_script_sentences(
    raw_script: str,
    *,
    base_dir: Path | None = None,
    m5: EmotionClassifier | None = None,
    allow_gemini: bool = True,
) -> list[dict[str, Any]]:
    """Supports structured markdown scripts (## SCENE N, Scene 1 (0-7 sec), **Visual:**, End with text) OR raw prose."""
    # Clean embedded passage wrapper noise, markdown citation links, and Reference URL lines
    cleaned_input = re.sub(r"^\s*\[[^\]]+\]\(https?://[^)]+\)\s*$", "", raw_script, flags=re.MULTILINE)
    cleaned_input = re.sub(r"\[([^\]]+)\]\(https?://[^)]+\)", r"\1", cleaned_input)
    cleaned_input = re.sub(r"(?i)\b(?:Image|Reference)\s+URL\s*:\s*\n?\s*https?://\S+", "", cleaned_input)
    cleaned_input = re.sub(r"(?im)^\s*https?://\S+\s*$", "", cleaned_input)
    cleaned_input = re.sub(
        r"\n\s*={3,}\s*\n\s*REFERENCE\s+IMAGES[\s\S]*$",
        "",
        cleaned_input,
        flags=re.IGNORECASE,
    )
    cleaned_input = re.sub(r"(?im)^\s*(?:={3,}|FULL\s+SCRIPT|TITLE\s*:[^\n]*|DURATION\s*:[^\n]*|FORMAT\s*:[^\n]*|STYLE\s*:[^\n]*)\s*$", "", cleaned_input)
    cleaned_input = re.sub(
        r"\n\s*(?:#{1,3}\s*)?(?:Mapping\s+instructions|What\s+you\s+should\s+verify|One\s+important\s+note:)[\s\S]*$",
        "",
        cleaned_input,
        flags=re.IGNORECASE,
    )

    scene_blocks = re.findall(
        r"(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*{1,2})?((?:SCENE\s+\d+|FINAL\s+SCENE)[^\n]*)\n([\s\S]*?)(?=(?:\n\s*(?:#{1,3}\s*)?(?:\*{1,2})?(?:SCENE\s+\d+|FINAL\s+SCENE|EDITING|Production\s+Instructions?|Production\s+Notes?|Mapping\s+instructions|What\s+you\s+should\s+verify|Voiceover|Editing)|\Z))",
        cleaned_input,
        flags=re.IGNORECASE,
    )
    if scene_blocks:
        parsed: list[dict[str, Any]] = []
        for header, body in scene_blocks:
            vo_m = re.search(
                r"\*{0,2}Voiceover[^:\n]*:?\*{0,2}\s*\n*\s*([\s\S]*?)(?=(?:\n\s*\*{0,2}(?:Visual(?:s|\s+direction)?|Animation(?:\s+direction)?|(?:Image|Reference)\s+URL|On-screen text|End(?:\s+with)?\s*text|Sound(?:\s+effects)?|Time|Production\s+Instructions?)[^:\n]*:?|\n\s*###|\Z))",
                body,
                flags=re.I,
            )
            vis_m = re.search(
                r"\*{0,2}(?:Visual(?:s|\s+direction)?|Animation(?:\s+direction)?):?\*{0,2}\s*\n*\s*([\s\S]*?)(?=(?:\n\s*\*{0,2}(?:Voiceover|On-screen text|End(?:\s+with)?\s*text|Sound(?:\s+effects)?|Time|Production\s+Instructions?)[^:\n]*:?|\n\s*###|\Z))",
                body,
                flags=re.I,
            )
            ost_m = re.search(r"\*{0,2}On-screen text:?\*{0,2}\s*([^\n]+)", body, flags=re.I)
            end_text_m = re.search(r"End\s+with\s+text\s*:?\*{0,2}\s*\n*\s*[\"“*]*([^\"\n*”]+)", body, flags=re.I)

            raw_vo = vo_m.group(1) if vo_m else body.split("\n")[0]
            raw_vo = re.sub(
                r"\s*\*{0,2}(?:Visual(?:s|\s+direction)?|Animation(?:\s+direction)?|On-screen text|End\s+with\s+text|Production\s+Instructions?)\*{0,2}\s*:[\s\S]*$",
                "",
                raw_vo,
                flags=re.I,
            )
            raw_vo = re.sub(r"(?i)\b(?:Image|Reference)\s+URL\s*:\s*https?://\S+", "", raw_vo)
            narration = re.sub(r"\s+", " ", raw_vo).strip().strip('"“”')

            raw_vis = vis_m.group(1) if vis_m else ""
            raw_vis = re.sub(r"\s*End\s+with\s+text\s*:[\s\S]*$", "", raw_vis, flags=re.I)
            visual_direction = re.sub(r"\s+", " ", raw_vis.replace("- ", " ")).strip().strip('"“”')

            on_screen_src = ost_m.group(1) if ost_m else (end_text_m.group(1) if end_text_m else "")
            on_screen = re.sub(r"[*\"#]", "", on_screen_src).strip()
            end_screen = re.sub(r"[*\"#]", "", end_text_m.group(1)).strip() if end_text_m else ""
            parsed_dur = _parse_header_duration(header, body)

            if len(narration) >= 4:
                parsed.append(
                    {
                        "header": header.strip(),
                        "narration": narration,
                        "visual_direction": visual_direction,
                        "on_screen_text": on_screen,
                        "end_screen_text": end_screen,
                        "duration_sec": parsed_dur,
                    }
                )
        if parsed:
            return parsed

    cleaned = re.sub(r"^#[^\n]*\n+|\*\*[^:\n]+:\*\*[^\n]*\n?", "", raw_script, flags=re.MULTILINE).strip()
    sentences = [s.strip() for s in re.split(r"(?<!\.\.)(?<=[.!?])\s+|\n+", cleaned) if len(s.strip()) > 6]
    if not sentences:
        return []

    # Tier 1: Cache-first Gemini semantic beat grouping (returns index groups only; narration stays 100% verbatim)
    if allow_gemini and len(sentences) > 1:
        gem_groups = _consult_gemini_beat_groups_cached(sentences, base_dir=base_dir)
        if gem_groups:
            return [
                {
                    "header": f"SCENE {i+1}",
                    "narration": " ".join(sentences[idx] for idx in grp),
                    "visual_direction": "",
                    "on_screen_text": "",
                    "end_screen_text": "",
                    "duration_sec": None,
                }
                for i, grp in enumerate(gem_groups[:12])
                if grp
            ]

    # Tier 2: Pretrained semantic embeddings (or honest TF-IDF lexical fallback) + M5 emotion continuity
    emb_results = encode_texts(sentences)
    emotions = [m5.predict(s)["emotion"] if m5 is not None else "curiosity" for s in sentences]
    beats: list[str] = []
    buf: list[str] = []
    for i, s in enumerate(sentences):
        if not buf:
            buf.append(s)
            continue
        buf_words = sum(len(x.split()) for x in buf)
        s_words = len(s.split())
        v_prev = emb_results[i - 1].vector
        v_cur = emb_results[i].vector
        if v_prev is not None and v_cur is not None:
            sim = cosine_similarity(v_prev, v_cur)
            sim_threshold = 0.72
        else:
            sim, _ = compute_semantic_similarity(sentences[i - 1], s)
            sim_threshold = 0.20
        same_emotion = emotions[i - 1] == emotions[i]
        # Keep tiny hook fragments (<=4 words), semantically connected follow-ups, or high-similarity same-emotion sentences together
        should_merge = (
            (buf_words <= 4 and buf_words + s_words <= 24)
            or (buf_words < 12 and buf_words + s_words <= 24 and sim >= sim_threshold * 0.78)
            or (sim >= sim_threshold and same_emotion and buf_words + s_words <= 34 and len(buf) < 2)
        )
        if should_merge:
            buf.append(s)
        else:
            beats.append(" ".join(buf))
            buf = [s]
    if buf:
        beats.append(" ".join(buf))

    return [
        {
            "header": f"SCENE {i+1}",
            "narration": b,
            "visual_direction": "",
            "on_screen_text": "",
            "end_screen_text": "",
            "duration_sec": None,
        }
        for i, b in enumerate(beats[:12])
    ]


class ScriptIntelligenceAnalyzer:
    """Runs M4 (SceneTypeClassifier), M5 (EmotionClassifier), and structured semantic rules."""

    def __init__(self, m4: SceneTypeClassifier, m5: EmotionClassifier, base_dir: Path | None = None) -> None:
        self.m4 = m4
        self.m5 = m5
        self.base_dir = base_dir

    def analyze(
        self,
        script_text: str,
        topic: str = "",
        duration_seconds: float = 60.0,
        platform: str = "instagram_reels",
        audience: str = "general",
        style: str = "cinematic_explainer",
    ) -> StandardScriptRepresentation:
        first_line = script_text.strip().splitlines()[0] if script_text.strip() else ""
        title_m = re.search(r"(?:^|\n)\s*TITLE\s*:\s*([^\n]+)", script_text, flags=re.I)
        inferred_topic = (
            (title_m.group(1).strip() if title_m else "")
            or topic.strip()
            or re.sub(r"[#*]", "", first_line).strip()[:80]
            or "AI Video Story"
        )
        segments = segment_script_sentences(script_text, base_dir=self.base_dir, m5=self.m5)
        if not segments:
            segments = [{"header": "SCENE 1", "narration": inferred_topic, "on_screen_text": inferred_topic.upper()[:36]}]

        total = len(segments)
        # Speech-aware & narrative-purpose beat pacing instead of uniform equal slicing
        raw_speech_secs: list[float] = []
        for s in segments:
            wc = max(3, len(str(s.get("narration") or "").split()))
            # ~2.45 words/sec conversational pace + 0.55s beat breathing room
            raw_speech_secs.append(round(max(2.4, min(16.0, wc / 2.45 + 0.55)), 2))
        explicit_total = sum(float(s["duration_sec"]) for s in segments if s.get("duration_sec"))
        raw_sum = sum(raw_speech_secs) or 1.0
        scale_to_budget = (
            min(1.25, max(0.45, duration_seconds / raw_sum))
            if explicit_total <= 0 and duration_seconds > 0
            else 1.0
        )
        min_slot_dur = min(2.2, max(1.4, (duration_seconds / max(1, total)) * 0.85)) if (explicit_total <= 0 and duration_seconds > 0) else 2.2

        cursor = 0.0
        scenes: list[SceneRepresentation] = []
        recurring_objects: list[str] = []

        for idx, seg in enumerate(segments):
            narration = str(seg["narration"])
            header = str(seg["header"])
            visual_dir = str(seg.get("visual_direction") or "")
            flags = _detect_structural_flags(f"{narration} {visual_dir}".strip(), inferred_topic)
            claim_type, factual_claims = extract_factual_claims(narration, inferred_topic)
            role = _infer_scene_role(idx, total, narration, header)

            m4_pred = self.m4.predict(f"{inferred_topic}. {visual_dir or narration}", flags)
            m5_pred = self.m5.predict(f"{role}: {narration}")

            primary_cat = VisualCategory(m4_pred["primary_category"])
            cand_cats = [VisualCategory(c) for c in m4_pred["candidate_categories"]]
            emotion = EmotionLabel(m5_pred["emotion"])
            primary_subj, sec_subj, action = _extract_subjects_and_action(narration, inferred_topic, visual_hint=visual_dir)
            if primary_subj and primary_subj not in recurring_objects:
                recurring_objects.append(primary_subj)

            must_have = [primary_subj]
            if sec_subj and sec_subj != primary_subj:
                must_have.append(sec_subj)

            on_screen = str(seg.get("on_screen_text") or "").strip() or " ".join(tokenize_semantic(narration)[:4]).upper() or inferred_topic.upper()[:32]
            est_speech = raw_speech_secs[idx]
            seg_dur = float(seg["duration_sec"]) if seg.get("duration_sec") else round(max(min_slot_dur, min(16.0, est_speech * scale_to_budget)), 2)
            start_t = round(cursor, 2)
            end_t = round(cursor + seg_dur, 2)
            cursor = end_t

            _gem_plan = _consult_gemini_scene_plan_cached(inferred_topic, segments, base_dir=self.base_dir) if idx == 0 else getattr(self, "_last_gem_plan", None)
            if idx == 0:
                self._last_gem_plan = _gem_plan
            gem_sc = (_gem_plan[idx] if isinstance(_gem_plan, list) and idx < len(_gem_plan) else {}) if isinstance(_gem_plan, list) else {}

            # Semantic Beat Planner metadata & per-beat expressive VoiceDirection (ML + cached Gemini, no domain hardcoding)
            emotion_to_vdir = {
                EmotionLabel.EXCITEMENT: {"mood": "excited", "energy": 88, "pace": 1.03, "pauseBeforeMs": 0, "pauseAfterMs": 180, "deliveryNote": "High energy, immediate hook delivery"},
                EmotionLabel.SURPRISE: {"mood": "excited", "energy": 85, "pace": 1.01, "pauseBeforeMs": 100, "pauseAfterMs": 200, "deliveryNote": "Punchy reveal with bright emphasis"},
                EmotionLabel.SUSPENSE: {"mood": "suspenseful", "energy": 84, "pace": 0.96, "pauseBeforeMs": 220, "pauseAfterMs": 260, "deliveryNote": "Measured buildup into key emphasis"},
                EmotionLabel.FEAR: {"mood": "suspenseful", "energy": 82, "pace": 0.95, "pauseBeforeMs": 220, "pauseAfterMs": 250, "deliveryNote": "Urgent, tense delivery"},
                EmotionLabel.CALM: {"mood": "calm", "energy": 74, "pace": 0.98, "pauseBeforeMs": 150, "pauseAfterMs": 200, "deliveryNote": "Steady, reassuring takeaway"},
                EmotionLabel.INSPIRATION: {"mood": "calm", "energy": 78, "pace": 0.99, "pauseBeforeMs": 120, "pauseAfterMs": 200, "deliveryNote": "Warm, uplifting cadence"},
                EmotionLabel.SADNESS: {"mood": "serious", "energy": 66, "pace": 0.95, "pauseBeforeMs": 180, "pauseAfterMs": 240, "deliveryNote": "Reflective, empathetic tone"},
            }
            # Use ML EmotionClassifier (M5) dominant script emotion instead of hardcoded word lists
            script_m5_pred = self.m5.predict(script_text) if self.m5 is not None else {"emotion": EmotionLabel.CURIOSITY.value}
            dominant_ml_emotion = str(script_m5_pred.get("emotion") or "").lower()
            is_ml_suspense = dominant_ml_emotion in ("suspense", "fear") or emotion in (
                EmotionLabel.SUSPENSE,
                EmotionLabel.FEAR,
            )
            vdir_base = emotion_to_vdir.get(
                emotion,
                {"mood": "serious" if flags["contains_factual_claim"] else "curious", "energy": 72, "pace": 0.99, "pauseBeforeMs": 100, "pauseAfterMs": 180, "deliveryNote": "Conversational, clear pacing"},
            )
            if is_ml_suspense and vdir_base.get("mood") in ("excited", "calm", "curious"):
                vdir_base = {
                    "mood": "suspenseful" if role in ("hook", "reveal", "twist") else "serious",
                    "energy": 78,
                    "pace": 0.95,
                    "pauseBeforeMs": 180,
                    "pauseAfterMs": 240,
                    "deliveryNote": "Measured, suspenseful storytelling cadence",
                }
            role_to_purpose = {
                "hook": "hook",
                "scientific_explanation": "explanation",
                "reveal": "reveal",
                "twist": "reveal",
                "proof": "example",
                "cta": "cta",
            }
            narrative_purpose = str(gem_sc.get("narrative_purpose") or "").strip().lower()
            if narrative_purpose not in {"hook", "context", "explanation", "example", "escalation", "reveal", "proof", "resolution", "cta", "build"}:
                if role in role_to_purpose:
                    narrative_purpose = role_to_purpose[role]
                elif idx == 1 and not flags["contains_factual_claim"]:
                    narrative_purpose = "context"
                elif idx == total - 1 and role != "cta":
                    narrative_purpose = "resolution"
                else:
                    narrative_purpose = "escalation" if emotion in (EmotionLabel.FEAR, EmotionLabel.SUSPENSE) else "explanation"

            if isinstance(gem_sc.get("voice_mood"), str) and gem_sc["voice_mood"] in {"curious", "suspenseful", "excited", "calm", "serious"}:
                vdir_base = {**vdir_base, "mood": gem_sc["voice_mood"]}
            if isinstance(gem_sc.get("delivery_note"), str) and gem_sc["delivery_note"].strip():
                vdir_base = {**vdir_base, "deliveryNote": gem_sc["delivery_note"].strip()[:80]}

            emph_tokens = [w for w in tokenize_semantic(narration)[:3]]
            voice_dir = {**vdir_base, "emphasis": emph_tokens}
            core_concept = f"{primary_subj.replace('_', ' ')}: {action.replace('_', ' ')}"
            visual_metaphor = (
                f"Visual contrast showing {primary_subj.replace('_', ' ')} {action.replace('_', ' ')}"
                if claim_type in ("metaphor", "hypothetical")
                else f"Concrete visual of {primary_subj.replace('_', ' ')}"
            )
            transition_intent = (
                "Escalate tension into next reveal"
                if idx < total - 2
                else ("Deliver payoff" if idx == total - 2 else "Close with memorable CTA")
            )

            # Information density & structured visual intent (subject + action + environment + strategy)
            wc_beat = max(1, len(narration.split()))
            sem_tokens = tokenize_semantic(narration)
            info_density = round(
                min(
                    1.0,
                    max(
                        0.2,
                        (len(set(sem_tokens)) / wc_beat) * 0.65
                        + (0.2 if flags["contains_factual_claim"] else 0.0)
                        + (0.15 if flags["contains_statistics"] else 0.0),
                    ),
                ),
                2,
            )
            ml_env_tokens = tokenize_semantic(visual_dir or narration)[:3]
            env_hint = (
                str(gem_sc.get("environment") or "").strip()
                or (" ".join(ml_env_tokens) if ml_env_tokens else f"{primary_cat.value.replace('_', ' ')} setting")
            )
            cam_shot = "extreme_close_up" if role == "hook" else "medium_dynamic"
            cam_motion = "rapid_zoom" if role == "hook" else "smooth_push"
            lighting_mood = "vibrant_luminous" if "dark" not in style.lower() else "low_key_cinematic"
            visual_strategy = (
                "diagram"
                if primary_cat == VisualCategory.SCIENTIFIC_VIS
                else (
                    "infographic"
                    if primary_cat == VisualCategory.INFOGRAPHIC
                    else (
                        "ui_demo"
                        if primary_cat == VisualCategory.UI_DEMO
                        else (
                            "kinetic_typography"
                            if primary_cat == VisualCategory.MOTION_TYPOGRAPHY
                            else (
                                "canvas_animation"
                                if primary_cat in (VisualCategory.ANIMATION_2D, VisualCategory.METAPHORICAL_ANIMATION, VisualCategory.OPTICAL_ILLUSION)
                                else "stock_photo"
                            )
                        )
                    )
                )
            )
            visual_intent_detail = {
                "subject": primary_subj.replace("_", " "),
                "action": action.replace("_", " "),
                "environment": env_hint,
                "secondary_subject": sec_subj.replace("_", " ") if sec_subj else None,
                "shot_type": cam_shot,
                "camera_intent": cam_motion,
                "lighting": lighting_mood,
                "visual_strategy": visual_strategy,
                "literal_visual": visual_dir or f"{primary_subj.replace('_', ' ')} in {env_hint}",
                "metaphorical_visual": visual_metaphor,
                "continuity_requirements": [
                    f"maintain {lighting_mood} lighting",
                    "preserve visual tone across cuts",
                ],
            }

            conf = round(0.5 * float(m4_pred["confidence"]) + 0.5 * float(m5_pred["confidence"]), 3)
            rationale = (
                f"Role='{role}', Purpose='{narrative_purpose}', Emotion='{emotion.value}' (conf={m5_pred['confidence']}), "
                f"VisualType='{primary_cat.value}' via "
                f"{'visual_direction' if visual_dir else ('mechanism' if flags['explains_scientific_mechanism'] else 'narrative')} cues."
            )

            visual_intent_text = visual_dir or f"Show {primary_subj.replace('_', ' ')} matching '{narration[:60]}'"

            scenes.append(
                SceneRepresentation(
                    scene_id=f"scene_{idx+1:03d}",
                    start_time=start_t,
                    end_time=end_t,
                    narration=narration,
                    scene_role=role,  # type: ignore[arg-type]
                    emotion=emotion,
                    visual_intent=visual_intent_text,
                    primary_subject=primary_subj,
                    secondary_subject=sec_subj,
                    action=action,
                    visual_type=primary_cat,
                    candidate_visual_types=cand_cats,
                    camera="extreme_close_up" if role == "hook" else "medium_dynamic",
                    composition="center_subject",
                    motion="rapid_zoom" if role == "hook" else "smooth_push",
                    transition_in="hard_cut" if idx == 0 else "whip_cut",
                    transition_out="glitch" if flags["is_visual_experiment"] else "smooth_fade",
                    on_screen_text=on_screen[:62],
                    sound_effects=["bass_drop"] if role in ("hook", "cta") else ["whoosh"],
                    must_have=must_have,
                    contains_factual_claim=flags["contains_factual_claim"],
                    contains_statistics=flags["contains_statistics"],
                    explains_mechanism=flags["explains_scientific_mechanism"],
                    is_visual_experiment=flags["is_visual_experiment"],
                    contains_software_steps=flags["contains_software_steps"],
                    claim_type=claim_type,
                    factual_claims=factual_claims,
                    confidence=conf,
                    rationale=rationale,
                    narrative_purpose=narrative_purpose,
                    core_concept=core_concept,
                    visual_metaphor=visual_metaphor,
                    transition_intent=transition_intent,
                    estimated_speech_sec=est_speech,
                    emotional_intent=emotion.value,
                    information_density=info_density,
                    visual_intent_detail=visual_intent_detail,
                    voice_direction=voice_dir,
                )
            )

        char_profile = extract_character_profile(script_text, inferred_topic)
        continuity_profile = {
            "character_identity": char_profile.get("character_description") or f"Consistent presenter/subject for '{inferred_topic[:48]}'",
            "clothing": "Consistent subject attire when human presenter appears",
            "environment": "Cohesive real-world & cinematic setting",
            "lighting": "vibrant_luminous" if "dark" not in style.lower() else "dramatic_volumetric",
            "color_palette": ["#e0f2fe", "#38bdf8", "#0284c7"] if "dark" not in style.lower() else ["#0b1120", "#1e3a8a", "#38bdf8"],
            "visual_style": style,
            "camera_progression": [s.camera for s in scenes[:6]],
            "spatial_continuity": "Progressive framing from hook close-up to contextual wide and payoff close-up",
            "recurring_objects": recurring_objects[:5],
            "stock_identity_note": "Stock photos cannot guarantee identical person identity across unrelated sources; prioritize environment/palette continuity.",
        }
        return StandardScriptRepresentation(
            video_id=f"vid_{uuid.uuid4().hex[:8]}",
            topic=inferred_topic,
            topic_slug=_slugify(inferred_topic),
            aspect_ratio="9:16",
            duration_seconds=round(cursor, 2),
            platform=platform,
            audience=audience,
            character_profile=char_profile,
            continuity_profile=continuity_profile,
            global_style={
                "visual_style": style,
                "lighting": continuity_profile["lighting"],
                "character_consistency": char_profile.get("continuity_lock", True),
                "character_description": char_profile.get("character_description", ""),
            },
            scenes=scenes,
        )
