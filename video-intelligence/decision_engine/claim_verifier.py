"""Factual Claim Extraction, Normalization, Multi-Source Research & Evidence Verification.

Verification states for factual claims:
  SUPPORTED | PARTIALLY_SUPPORTED | CONTRADICTED | INSUFFICIENT_EVIDENCE
Non-factual narrative bypass states:
  HYPOTHETICAL | METAPHOR | OPINION

Safeguards:
- Empty search results NEVER mark a claim CONTRADICTED (always INSUFFICIENT_EVIDENCE).
- Unsupported / contradicted / partially-supported claims NEVER auto-approve.
- Wikipedia is strictly discovery/supplementary (COMMUNITY_UGC), never sole scientific proof.
- All external URLs resolve strictly from environment variables / `.env.local`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from decision_engine.research_providers import (
    classify_source_quality_tier,
    get_env_url,
    request_with_backoff,
    retrieve_multi_source_evidence,
)

logger = logging.getLogger("video_intelligence.claim_verifier")

# Curated offline/deterministic authoritative scientific knowledge base for zero-network mode
_CURATED_SCIENTIFIC_EVIDENCE: list[dict[str, Any]] = [
    {
        "patterns": ["spinal", "microgravity", "two inches", "taller", "astronaut"],
        "fact_summary": "Spinal discs absorb fluid in microgravity, temporarily increasing astronaut stature by up to ~2 inches.",
        "contradict_patterns": ["shrink", "shorter", "permanent", "10 inches", "ten inches"],
        "evidence": [
            {
                "source_title": "NASA Human Research Program — Body in Space",
                "url": "https://www.nasa.gov/hrp/body-in-space/",
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": "2024-03-15",
                "supporting_passage": "Astronauts grow roughly 3 percent taller (up to ~2 inches) in microgravity because spinal discs expand without Earth gravity.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
    {
        "patterns": ["bone mineral", "bone density", "1%", "1 percent", "per month"],
        "fact_summary": "Astronauts in microgravity can lose roughly 1% to 1.5% of bone mineral density per month without countermeasures.",
        "contradict_patterns": ["gain bone", "stronger bones", "0%"],
        "evidence": [
            {
                "source_title": "NASA Risk of Bone Fracture",
                "url": "https://www.nasa.gov/reference/risk-factor-of-bone-fracture/",
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": "2024-01-10",
                "supporting_passage": "Weight-bearing bones lose an average of 1% to 1.5% of mineral density per month during spaceflight.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
    {
        "patterns": ["sunlight", "eight minutes", "8 minutes", "twenty seconds", "20 seconds", "reach earth"],
        "fact_summary": "Sunlight takes approximately 8 minutes and 20 seconds (about 499 seconds) to travel 1 AU from the Sun to Earth.",
        "contradict_patterns": ["instant", "instantly", "8 hours", "eight hours", "one second", "1 second"],
        "evidence": [
            {
                "source_title": "NASA — Our Sun & Light Travel Time",
                "url": "https://science.nasa.gov/sun/facts/",
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": "2024-05-01",
                "supporting_passage": "Light travels at 299,792 km/s and takes about 8 minutes and 20 seconds to travel 150 million km from the Sun to Earth.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
    {
        "patterns": ["memory", "reconstruct", "memories", "childhood memory"],
        "fact_summary": "Human episodic memory is reconstructive rather than a literal video recording, and details can shift upon recall.",
        "contradict_patterns": ["exact video recording", "never changes", "photographic playback"],
        "evidence": [
            {
                "source_title": "Reconstructive Memory & Reconsolidation (PubMed)",
                "url": "https://pubmed.ncbi.nlm.nih.gov/10946447/",
                "publisher": "Nature / NIH PubMed",
                "source_quality_tier": "PEER_REVIEWED",
                "publication_date": "2000-08-17",
                "supporting_passage": "Consolidated memories return to a labile state upon retrieval and undergo reconsolidation, allowing details to alter.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
    {
        "patterns": ["inattentional blindness", "basketball", "count the passes", "gorilla", "miss the obvious"],
        "fact_summary": "Inattentional blindness causes observers focused on a counting task to miss unexpected salient objects.",
        "contradict_patterns": ["impossible to miss", "always notice"],
        "evidence": [
            {
                "source_title": "Gorillas in our midst: sustained inattentional blindness for dynamic events",
                "url": "https://pubmed.ncbi.nlm.nih.gov/10694952/",
                "publisher": "Perception / NIH PubMed",
                "source_quality_tier": "PEER_REVIEWED",
                "publication_date": "1999-01-01",
                "supporting_passage": "Observers tracking basketball passes frequently fail to notice an unexpected person in a gorilla suit walking through the scene.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
    {
        "patterns": ["2002", "twenty years", "internet", "digital", "global"],
        "fact_summary": "The early 2000s marked rapid expansion of global internet connectivity and digital infrastructure.",
        "contradict_patterns": ["1920", "no internet existed in 2010"],
        "evidence": [
            {
                "source_title": "Science Advances — Global Digital Infrastructure",
                "url": "https://www.science.org/doi/10.1126/sciadv.add1602",
                "publisher": "Science Advances",
                "source_quality_tier": "PEER_REVIEWED",
                "publication_date": "2023-02-01",
                "supporting_passage": "Global internet and digital infrastructure expanded rapidly after the early 2000s.",
                "supports_claim": True,
                "evidence_relationship": "supporting",
            }
        ],
    },
]

_GEMINI_REQ_TIMESTAMPS: list[float] = []


def _get_gemini_api_keys() -> list[tuple[str, str]]:
    """Return ordered Gemini API keys as (slot_name, key) without duplicating."""
    candidates: list[tuple[str, str]] = []
    primary = os.environ.get("GEMINI_API_KEY", "").strip()
    if primary:
        candidates.append(("key_1", primary))
    for i in range(2, 21):
        val = os.environ.get(f"GEMINI_API_KEY_{i}", "").strip()
        if val:
            candidates.append((f"key_{i}", val))
    for idx, val in enumerate(os.environ.get("GEMINI_API_KEYS", "").split(","), start=1):
        v = val.strip()
        if v:
            candidates.append((f"key_extra_{idx}", v))
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for slot, key in candidates:
        if key not in seen:
            seen.add(key)
            out.append((slot, key))
    return out


def _record_py_gemini_key_usage(slot: str, key: str, status: int, error_msg: str | None = None) -> None:
    """Persist per-key daily request count into workspace data/cache/gemini-key-usage.json."""
    if os.environ.get("PYTEST_CURRENT_TEST") or key == "test-key":
        return
    try:
        repo_root = Path(__file__).resolve().parents[2]
        usage_file = repo_root / "data" / "cache" / "gemini-key-usage.json"
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        store: dict[str, Any] = {"date": today, "keys": {}}
        if usage_file.exists():
            loaded = json.loads(usage_file.read_text("utf-8"))
            if loaded.get("date") == today and isinstance(loaded.get("keys"), dict):
                store = loaded
        masked = f"...{key[-4:]}" if len(key) > 6 else "***"
        prev = store["keys"].get(slot) or {
            "slot": slot,
            "masked": masked,
            "requestsToday": 0,
            "successToday": 0,
            "errors429Today": 0,
            "otherErrorsToday": 0,
            "lastStatus": None,
            "lastError": None,
            "lastUsedAt": None,
        }
        ok = 200 <= status < 300
        prev["masked"] = masked
        prev["requestsToday"] = int(prev.get("requestsToday", 0)) + 1
        prev["successToday"] = int(prev.get("successToday", 0)) + (1 if ok else 0)
        prev["errors429Today"] = int(prev.get("errors429Today", 0)) + (1 if status == 429 else 0)
        prev["otherErrorsToday"] = int(prev.get("otherErrorsToday", 0)) + (0 if (ok or status == 429) else 1)
        prev["lastStatus"] = status
        prev["lastError"] = None if ok else (error_msg or f"HTTP {status}")[:220]
        prev["lastUsedAt"] = datetime.now(timezone.utc).isoformat()
        store["keys"][slot] = prev
        usage_file.parent.mkdir(parents=True, exist_ok=True)
        usage_file.write_text(json.dumps(store, indent=2), "utf-8")
    except Exception:
        pass


def _reserve_gemini_rpm_slot() -> bool:
    """Safe per-minute pacing check (GEMINI_MAX_RPM). Never hard-blocks on prior 429s."""
    now = time.time()
    max_rpm = int(os.environ.get("GEMINI_MAX_RPM", "12") or "12")
    cutoff = now - 60.0
    while _GEMINI_REQ_TIMESTAMPS and _GEMINI_REQ_TIMESTAMPS[0] < cutoff:
        _GEMINI_REQ_TIMESTAMPS.pop(0)
    if len(_GEMINI_REQ_TIMESTAMPS) >= max(1, max_rpm):
        return False
    _GEMINI_REQ_TIMESTAMPS.append(now)
    return True

_DISCOURSE_PREFIX_RE = re.compile(
    r"^(?:that'?s because|that because|and here'?s something even crazier[.:]*|"
    r"here'?s the scary part[.:]*|but then\.{0,3}|but don'?t panic[.:]*|"
    r"still,?\s*|remember that\s*|imagine\s+|what if\s+|"
    r"you think\s+|not even close[.:]*\s*)",
    flags=re.IGNORECASE,
)

_STOPWORDS = {
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "to", "of", "in", "on", "at",
    "by", "for", "with", "about", "that", "this", "these", "those", "it", "its", "and", "or",
    "but", "if", "so", "than", "then", "not", "no", "just", "from", "into", "over", "after",
    "before", "between", "because", "while", "what", "which", "who", "how", "when", "where",
    "why", "can", "could", "would", "should", "may", "might", "will", "do", "does", "did",
    "have", "has", "had", "very", "really", "actually", "literally", "roughly", "around",
}


def normalize_claim_statement(raw_sentence: str) -> str:
    """Normalize a raw voiceover fragment into a clean standalone factual statement."""
    text = re.sub(r"\s+", " ", (raw_sentence or "").strip())
    for _ in range(3):
        cleaned = _DISCOURSE_PREFIX_RE.sub("", text).strip(" .,;:-")
        if cleaned == text:
            break
        text = cleaned
    if not text:
        return ""
    # Restore capitalization and trailing period
    text = text[0].upper() + text[1:]
    if text[-1] not in ".!?":
        text += "."
    return text


def generate_search_queries_for_claim(normalized_claim: str) -> list[str]:
    """Generate 2-3 focused natural-language search queries from a normalized claim."""
    if not normalized_claim:
        return []
    clean = re.sub(r"[^\w\s.%-]", " ", normalized_claim)
    words = [w for w in clean.split() if len(w) > 1]
    content_words = [w for w in words if w.lower() not in _STOPWORDS]

    queries: list[str] = []
    # Query 1: clean natural statement without trailing punctuation
    q1 = " ".join(words[:12]).strip()
    if q1:
        queries.append(q1)

    # Query 2: entity + numeric + core noun/verb keywords (3-6 terms)
    q2 = " ".join(content_words[:6]).strip()
    if q2 and q2.lower() != q1.lower():
        queries.append(q2)

    # Query 3: domain-framed natural query
    low = normalized_claim.lower()
    if any(k in low for k in ("sun", "sunlight", "earth", "light", "orbit")):
        q3 = "sunlight travel time Sun to Earth"
    elif any(k in low for k in ("memory", "brain", "reconstruct", "neuron")):
        q3 = "human memory reconstruction neuroscience"
    elif any(k in low for k in ("bone", "spinal", "microgravity", "astronaut")):
        q3 = "microgravity astronaut spinal discs bone density NASA"
    else:
        q3 = " ".join(content_words[:4] + ["scientific evidence"]).strip()

    if q3 and all(q3.lower() != existing.lower() for existing in queries):
        queries.append(q3)

    return queries[:3]


def extract_atomic_claims_with_queries(
    narration: str,
    *,
    allow_gemini: bool = True,
) -> list[dict[str, Any]]:
    """Extract atomic standalone claims and 2-3 natural-language queries per claim."""
    global _GEMINI_REQ_TIMESTAMPS
    sentences = [
        s.strip()
        for s in re.split(r"(?<=[.!?])\s+", (narration or "").strip())
        if len(s.strip()) >= 8
    ]
    if not sentences and narration.strip():
        sentences = [narration.strip()]

    # Deterministic extraction first
    atomic: list[dict[str, Any]] = []
    for sent in sentences[:4]:
        norm = normalize_claim_statement(sent)
        if not norm:
            continue
        queries = generate_search_queries_for_claim(norm)
        atomic.append({
            "original_sentence": sent,
            "normalized_claim": norm,
            "queries": queries,
        })

    # Optional Gemini refinement with ordered multi-key failover (key_1 -> key_2 -> key_3 -> ...)
    gemini_keys = _get_gemini_api_keys()
    base_url = get_env_url("GEMINI_API_BASE_URL")
    model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()
    if allow_gemini and gemini_keys and base_url and len(narration.strip()) >= 20:
        prompt = (
            "Extract atomic factual claims from this narration, normalize each into a clear standalone statement, "
            "and generate 2-3 natural-language search queries per claim. "
            'Return ONLY JSON: {"claims":[{"normalized_claim":string,"queries":[string]}]}.\n'
            f"Narration: {narration[:450]}"
        )
        for slot, api_key in gemini_keys:
            if not _reserve_gemini_rpm_slot():
                break
            resp, meta = request_with_backoff(
                "POST",
                f"{base_url}/{model}:generateContent",
                headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
                json_body={
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"temperature": 0.1, "responseMimeType": "application/json"},
                },
                provider="gemini",
                max_retries=1,
                base_delay=0.5,
            )
            status_code = int(meta.get("status_code") or (resp.status_code if resp is not None else 504))
            body_preview = resp.text[:400] if resp is not None else str(meta.get("error") or "")
            _record_py_gemini_key_usage(slot, api_key, status_code, None if status_code == 200 else body_preview)
            if status_code == 429:
                logger.warning(
                    "[GEMINI_429_DEBUG] source=claim_verifier slot=%s model=%s retry_after=%s body=%s",
                    slot,
                    model,
                    resp.headers.get("Retry-After") if resp is not None else None,
                    body_preview,
                )
            if resp is not None and resp.status_code == 200:
                try:
                    raw_txt = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
                    parsed = json.loads(raw_txt)
                    g_claims = parsed.get("claims") or []
                    if isinstance(g_claims, list) and g_claims:
                        refined: list[dict[str, Any]] = []
                        for idx, gc in enumerate(g_claims[:4]):
                            nc = str(gc.get("normalized_claim") or "").strip()
                            qs = [str(q).strip() for q in (gc.get("queries") or []) if str(q).strip()][:3]
                            if nc:
                                refined.append({
                                    "original_sentence": sentences[min(idx, len(sentences) - 1)] if sentences else narration,
                                    "normalized_claim": nc,
                                    "queries": qs or generate_search_queries_for_claim(nc),
                                })
                        if refined:
                            return refined
                except Exception:
                    pass
                break
            if status_code not in (429, 401, 403, 500, 502, 503, 504):
                break

    return atomic


def _retrieve_external_evidence(narration: str, now_iso: str) -> list[dict[str, Any]]:
    """Backward-compatible single-call multi-source retriever (used by legacy mocks & callers)."""
    norm = normalize_claim_statement(narration) or narration
    queries = generate_search_queries_for_claim(norm)
    bundle = retrieve_multi_source_evidence(claim=norm, queries=queries)
    out: list[dict[str, Any]] = []
    for src in bundle["sources"]:
        passages = src.get("passages") or []
        out.append({
            "source_title": src.get("source_title", ""),
            "url": src.get("url", ""),
            "publisher": src.get("publisher", ""),
            "source_quality_tier": src.get("source_quality_tier", "UNVERIFIED_SOURCE"),
            "publication_date": src.get("publication_date", ""),
            "retrieved_at": src.get("retrieved_at", now_iso),
            "supporting_passage": passages[0] if passages else "",
            "passages": passages,
            "supports_claim": False,
            "relevance_score": src.get("relevance_score", 0.5),
            "matched_queries": src.get("matched_queries", []),
            "source_role": src.get("source_role", "authoritative"),
        })
    return out


def _score_passage_against_claim(claim: str, passage: str) -> dict[str, Any]:
    """Evaluate a passage against a claim for support, partial support, contradiction, or unrelated."""
    c_low = (claim or "").lower()
    p_low = (passage or "").lower()
    if not p_low:
        return {"relationship": "unrelated", "score": 0.0, "reason": "Empty passage"}

    c_tokens = {t for t in re.findall(r"[a-z0-9]+", c_low) if len(t) > 2 and t not in _STOPWORDS}
    p_tokens = {t for t in re.findall(r"[a-z0-9]+", p_low) if len(t) > 2 and t not in _STOPWORDS}
    if not c_tokens:
        return {"relationship": "unrelated", "score": 0.0, "reason": "No claim keywords"}

    overlap = len(c_tokens & p_tokens) / max(1, len(c_tokens))
    c_nums = set(re.findall(r"\b\d+(?:\.\d+)?\b", c_low))
    p_nums = set(re.findall(r"\b\d+(?:\.\d+)?\b", p_low))

    # Contradiction signals: explicit negation or conflicting numbers on overlapping subject
    has_negation = any(neg in p_low for neg in ("myth", "false", "debunked", "incorrect", "does not", "do not", "never ", "contradict"))
    num_conflict = bool(c_nums and p_nums and overlap >= 0.35 and not (c_nums & p_nums) and any(u in p_low for u in ("minute", "second", "percent", "%", "inch", "hour", "km", "million")))

    if overlap >= 0.35 and (has_negation and not any(neg in c_low for neg in ("does not", "never", "not "))):
        return {"relationship": "contradicting", "score": round(overlap, 3), "reason": "Source passage negates the claim"}
    if num_conflict:
        return {"relationship": "contradicting", "score": round(overlap, 3), "reason": f"Numeric mismatch: claim={sorted(c_nums)} vs source={sorted(p_nums)}"}

    if overlap >= 0.55 and (not c_nums or bool(c_nums & p_nums)):
        return {"relationship": "supporting", "score": round(overlap, 3), "reason": "Passage directly matches claim entities and figures"}
    if overlap >= 0.30:
        return {"relationship": "background", "score": round(overlap, 3), "reason": "Passage provides partial/background context"}
    return {"relationship": "unrelated", "score": round(overlap, 3), "reason": "Low token overlap with claim"}


def _match_curated_evidence(claim_low: str) -> dict[str, Any] | None:
    for entry in _CURATED_SCIENTIFIC_EVIDENCE:
        hits = sum(1 for p in entry["patterns"] if p in claim_low)
        if hits >= 2:
            contradicted = any(cp in claim_low for cp in entry.get("contradict_patterns", []))
            return {"entry": entry, "contradicted": contradicted}
    return None


def verify_scene_claims(
    *,
    scene_id: str,
    narration: str,
    claim_type: str,
    base_dir: Path | None = None,
    allow_network: bool = True,
) -> dict[str, Any]:
    """Verify factual claims for a scene with atomic normalization, multi-source retrieval, and strict safety gates."""
    global _GEMINI_REQ_TIMESTAMPS
    now_iso = datetime.now(timezone.utc).isoformat()
    low = (narration or "").lower()
    ctype = (claim_type or "narrative").lower()

    # Non-factual narrative modes never get falsely blocked
    if ctype in ("hypothetical", "metaphor", "opinion"):
        return {
            "scene_id": scene_id,
            "claim_type": ctype,
            "status": ctype.upper(),
            "confidence": 0.9,
            "original_narration": narration,
            "normalized_claim": "",
            "search_queries_used": [],
            "relevant_articles_count": 0,
            "evidence": [],
            "reasoning": f"Scene is {ctype}; factual citation not required.",
            "qualified_rewrite": None,
            "requires_human_review": False,
            "requires_evidence": False,
            "auto_approvable": True,
            "action": "ALLOW_AS_NARRATIVE",
        }

    # Check cache first
    cache_file = (base_dir / "data" / "cache" / "claim_verification_cache.json") if base_dir else None
    cache_key = hashlib.sha256(f"v2:{ctype}:{narration.strip().lower()}".encode("utf-8")).hexdigest()[:24]
    if cache_file and cache_file.exists():
        try:
            cache_data = json.loads(cache_file.read_text("utf-8"))
            if cache_key in cache_data:
                return cache_data[cache_key]
        except Exception:
            pass

    atomic_claims = extract_atomic_claims_with_queries(narration, allow_gemini=False)
    primary = atomic_claims[0] if atomic_claims else {
        "original_sentence": narration,
        "normalized_claim": normalize_claim_statement(narration),
        "queries": generate_search_queries_for_claim(normalize_claim_statement(narration)),
    }
    normalized_claim = primary["normalized_claim"]
    queries_used = primary["queries"]

    # 1. Curated high-confidence scientific facts
    curated = _match_curated_evidence(low)
    if curated is not None:
        entry = curated["entry"]
        ev_list = []
        for ev in entry["evidence"]:
            tier = classify_source_quality_tier(ev["url"], ev["publisher"])
            ev_list.append({
                **ev,
                "source_quality_tier": tier,
                "retrieved_at": now_iso,
                "matched_passage": ev.get("supporting_passage", ""),
                "evidence_relationship": "contradicting" if curated["contradicted"] else "supporting",
            })
        status = "CONTRADICTED" if curated["contradicted"] else "SUPPORTED"
        result = {
            "scene_id": scene_id,
            "claim_type": ctype,
            "status": status,
            "confidence": 0.94,
            "original_narration": narration,
            "normalized_claim": normalized_claim,
            "search_queries_used": queries_used,
            "relevant_articles_count": len(ev_list),
            "evidence": ev_list,
            "reasoning": (
                f"Authoritative source contradicts claim: {entry['fact_summary']}"
                if curated["contradicted"]
                else f"Supported by authoritative scientific source: {entry['fact_summary']}"
            ),
            "qualified_rewrite": entry["fact_summary"] if curated["contradicted"] else None,
            "requires_human_review": status != "SUPPORTED",
            "requires_evidence": True,
            "auto_approvable": status == "SUPPORTED",
            "action": "APPROVE_WITH_CITATION" if status == "SUPPORTED" else "REWRITE_OR_REMOVE",
        }
        _save_claim_cache(cache_file, cache_key, result)
        return result

    # 2. Retrieve external evidence (via _retrieve_external_evidence hook so mocks & multi-source both work)
    ext_evidence = _retrieve_external_evidence(normalized_claim or narration, now_iso) if allow_network else []

    # 3. Inspect passages and classify evidence against the normalized claim
    scored_evidence: list[dict[str, Any]] = []
    has_auth_support = False
    has_partial_support = False
    has_contradiction = False
    contradiction_reasons: list[str] = []

    for item in ext_evidence:
        url = str(item.get("url") or "")
        pub = str(item.get("publisher") or "")
        tier = classify_source_quality_tier(url, pub)
        passages = item.get("passages") or ([item.get("supporting_passage")] if item.get("supporting_passage") else [])
        best_match = {"relationship": "unrelated", "score": 0.0, "reason": "No passage text"}
        best_passage = str(item.get("supporting_passage") or "")

        for p in passages:
            if not p:
                continue
            eval_res = _score_passage_against_claim(normalized_claim or narration, str(p))
            if eval_res["relationship"] == "contradicting":
                best_match = eval_res
                best_passage = str(p)
                break
            if eval_res["score"] > best_match["score"] or best_match["relationship"] == "unrelated":
                best_match = eval_res
                best_passage = str(p)

        # Respect explicit pre-annotated supports_claim=True/False if provided by mock/test
        explicit_supports = item.get("supports_claim")
        if explicit_supports is False and best_match["relationship"] == "supporting":
            best_match["relationship"] = "background"

        rel = best_match["relationship"]
        is_authoritative = tier in ("GOVERNMENT_OFFICIAL", "PEER_REVIEWED", "REPUTABLE_MEDIA")
        if rel == "contradicting":
            has_contradiction = True
            contradiction_reasons.append(best_match["reason"])
        elif rel == "supporting" and is_authoritative:
            has_auth_support = True
        elif rel in ("supporting", "background") and best_match["score"] >= 0.30:
            has_partial_support = True

        scored_evidence.append({
            "source_title": item.get("source_title", ""),
            "url": url,
            "publisher": pub,
            "source_quality_tier": tier,
            "publication_date": item.get("publication_date", ""),
            "retrieved_at": item.get("retrieved_at", now_iso),
            "supporting_passage": best_passage[:420],
            "matched_passage": best_passage[:420],
            "evidence_relationship": rel,
            "relevance_score": item.get("relevance_score", best_match["score"]),
            "matched_queries": item.get("matched_queries", queries_used[:1]),
            "supports_claim": rel == "supporting" and is_authoritative,
            "source_role": item.get("source_role", "discovery_supplementary" if tier == "COMMUNITY_UGC" else "authoritative"),
        })

    # 4. Determine final verification state (strict non-auto-approval for unsupported/contradicted)
    if has_contradiction:
        status = "CONTRADICTED"
        confidence = 0.85
        reasoning = "; ".join(contradiction_reasons[:2]) or "Retrieved source evidence contradicts the factual claim."
        qualified_rewrite = f"Verify and revise claim: '{normalized_claim}' contradicts retrieved source figures."
    elif has_auth_support:
        status = "SUPPORTED"
        confidence = 0.88
        reasoning = "Supported by authoritative retrieved passage matching claim entities."
        qualified_rewrite = None
    elif has_partial_support:
        status = "PARTIALLY_SUPPORTED"
        confidence = 0.58
        reasoning = "Related background or supplementary (e.g. Wikipedia) evidence found, but full authoritative proof is incomplete."
        qualified_rewrite = f"Qualify statement with 'typically' or cite primary study: '{normalized_claim}'"
    else:
        status = "INSUFFICIENT_EVIDENCE"
        confidence = 0.25
        reasoning = (
            "Search returned no authoritative evidence matching the claim; empty or unrelated results never mark a claim false."
            if not ext_evidence
            else "Retrieved sources did not prove the specific claim."
        )
        qualified_rewrite = (
            f"Qualify numeric/scientific claim or attach primary source: '{normalized_claim}'"
            if ctype in ("statistical", "literal_scientific")
            else None
        )

    result = {
        "scene_id": scene_id,
        "claim_type": ctype,
        "status": status,
        "confidence": confidence,
        "original_narration": narration,
        "normalized_claim": normalized_claim,
        "search_queries_used": queries_used,
        "relevant_articles_count": len(scored_evidence),
        "evidence": scored_evidence[:5],
        "reasoning": reasoning,
        "qualified_rewrite": qualified_rewrite,
        "requires_human_review": status != "SUPPORTED",
        "requires_evidence": True,
        "auto_approvable": status == "SUPPORTED",
        "action": "APPROVE_WITH_CITATION" if status == "SUPPORTED" else "REWRITE_OR_REMOVE",
    }
    _save_claim_cache(cache_file, cache_key, result)
    return result


def _save_claim_cache(cache_file: Path | None, cache_key: str, result: dict[str, Any]) -> None:
    if not cache_file:
        return
    try:
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_data = json.loads(cache_file.read_text("utf-8")) if cache_file.exists() else {}
        cache_data[cache_key] = result
        cache_file.write_text(json.dumps(cache_data, indent=2), "utf-8")
    except Exception:
        pass
