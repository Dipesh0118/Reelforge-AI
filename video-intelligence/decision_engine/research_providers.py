"""Modular Multi-Source Factual Research Providers & Two-Stage Wikipedia Action API Client.

All external API base URLs are resolved strictly from environment variables / `.env.local`
with zero hardcoded endpoint fallbacks.
"""

from __future__ import annotations

import hashlib
import html
import json
import logging
import os
import random
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

logger = logging.getLogger("video_intelligence.research")

_ENV_LOADED = False
_ENV_LOCK = threading.Lock()
_CLIENT_LOCK = threading.Lock()
_SHARED_CLIENT: httpx.Client | None = None

_CACHE_LOCK = threading.Lock()
_SEARCH_CACHE: dict[str, tuple[float, Any]] = {}
_ARTICLE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_IN_FLIGHT_LOCK = threading.Lock()
_IN_FLIGHT_EVENTS: dict[str, threading.Event] = {}

_PROVIDER_SEMAPHORES: dict[str, threading.Semaphore] = {
    "wikipedia": threading.Semaphore(2),
    "nasa": threading.Semaphore(2),
    "noaa": threading.Semaphore(2),
    "pubmed": threading.Semaphore(2),
    "crossref": threading.Semaphore(1),
    "gemini": threading.Semaphore(2),
}

_CROSSREF_RATE_LOCK = threading.Lock()
_CROSSREF_LAST_CALL_TS = 0.0
_CROSSREF_COOLDOWN_UNTIL = 0.0

DEFAULT_CACHE_TTL_SEC = 86400.0  # 24h

DEFAULT_RANK_WEIGHTS: dict[str, float] = {
    "title_topic": 0.25,
    "snippet_claim": 0.25,
    "entity_relation": 0.20,
    "semantic_similarity": 0.20,
    "metadata_quality": 0.10,
}

from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS

_STOPWORDS = ENGLISH_STOP_WORDS


def ensure_workspace_env_loaded() -> None:
    """Load `.env.local` / `.env` into os.environ (without overriding existing vars)."""
    global _ENV_LOADED
    if _ENV_LOADED:
        return
    with _ENV_LOCK:
        if _ENV_LOADED:
            return
        repo_root = Path(__file__).resolve().parents[2]
        for env_path in (repo_root / ".env.local", repo_root / ".env", repo_root / "video-intelligence" / ".env"):
            if not env_path.exists():
                continue
            try:
                for raw_line in env_path.read_text("utf-8").splitlines():
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    key = key.strip()
                    val = val.strip().strip('"').strip("'")
                    if key and key not in os.environ:
                        os.environ[key] = val
            except Exception:
                continue
        _ENV_LOADED = True


def get_env_url(var_name: str) -> str:
    """Resolve an external API URL strictly from environment variables (no hardcoded fallback)."""
    ensure_workspace_env_loaded()
    return os.environ.get(var_name, "").strip().rstrip("/")


def get_research_user_agent() -> str:
    ensure_workspace_env_loaded()
    ua = os.environ.get("RESEARCH_USER_AGENT", "").strip()
    return ua or "ReelForgeAI/1.0 (https://reelforge.local; research@reelforge.local)"


def _get_shared_client() -> httpx.Client:
    global _SHARED_CLIENT
    with _CLIENT_LOCK:
        if _SHARED_CLIENT is None or _SHARED_CLIENT.is_closed:
            _SHARED_CLIENT = httpx.Client(
                timeout=httpx.Timeout(connect=5.0, read=12.0, write=5.0, pool=5.0),
                headers={"User-Agent": get_research_user_agent(), "Accept": "application/json"},
                follow_redirects=True,
            )
        return _SHARED_CLIENT


def reset_research_caches() -> None:
    """Clear in-memory caches (useful for tests)."""
    with _CACHE_LOCK:
        _SEARCH_CACHE.clear()
        _ARTICLE_CACHE.clear()


def _tokenize(text: str) -> list[str]:
    return [t for t in re.findall(r"[a-z0-9]+", (text or "").lower()) if len(t) > 1 and t not in _STOPWORDS]


def _extract_numbers(text: str) -> set[str]:
    return set(re.findall(r"\b\d+(?:\.\d+)?\b", (text or "").lower()))


def _strip_html(raw: str) -> str:
    text = re.sub(r"<[^>]+>", " ", raw or "")
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _normalize_title_key(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (title or "").lower()).strip()


def classify_source_quality_tier(url: str, publisher: str = "") -> str:
    """Classify source credibility strictly by authoritative domain/publisher."""
    u = (url or "").lower()
    p = (publisher or "").lower()
    if any(d in u for d in (".gov", "nasa.gov", "nih.gov", "noaa.gov", "cdc.gov", "who.int", "esa.int")) or p in (
        "nasa", "nih", "noaa", "cdc", "who"
    ):
        return "GOVERNMENT_OFFICIAL"
    if any(d in u for d in ("pubmed.ncbi.nlm.nih.gov", "eutils.ncbi.nlm.nih.gov", "nature.com", "science.org", "sciencedirect.com", "thelancet.com", "nejm.org", "doi.org", "arxiv.org", "crossref.org")) or "university" in p or ".edu" in u:
        return "PEER_REVIEWED"
    if any(d in u for d in ("reuters.com", "apnews.com", "bbc.com", "scientificamerican.com", "nationalgeographic.com")):
        return "REPUTABLE_MEDIA"
    if "wikipedia.org" in u or "fandom.com" in u or "quora.com" in u or "reddit.com" in u:
        return "COMMUNITY_UGC"
    return "UNVERIFIED_SOURCE"


def request_with_backoff(
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
    provider: str = "wikipedia",
    max_retries: int = 3,
    base_delay: float = 0.75,
    client: httpx.Client | None = None,
) -> tuple[httpx.Response | None, dict[str, Any]]:
    """Execute HTTP request with concurrency limit, Retry-After support, and exponential backoff + jitter."""
    if not url:
        return None, {"error": f"{provider}_url_not_configured", "attempts": 0, "status_code": None}

    sem = _PROVIDER_SEMAPHORES.get(provider) or threading.Semaphore(2)
    http_client = client or _get_shared_client()
    req_headers = {"User-Agent": get_research_user_agent(), **(headers or {})}
    last_err = ""
    last_status: int | None = None

    for attempt in range(max_retries + 1):
        with sem:
            try:
                resp = http_client.request(
                    method,
                    url,
                    params=params,
                    headers=req_headers,
                    json=json_body,
                )
                last_status = resp.status_code
                if resp.status_code < 400:
                    return resp, {"attempts": attempt + 1, "status_code": resp.status_code, "error": None}

                if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_retries:
                    retry_after_raw = resp.headers.get("Retry-After", "").strip()
                    delay = 0.0
                    if retry_after_raw.isdigit():
                        delay = min(15.0, float(int(retry_after_raw)))
                    else:
                        delay = min(12.0, base_delay * (2 ** attempt) + random.uniform(0.05, 0.35))
                    logger.warning(
                        "provider=%s status=%s attempt=%d/%d retrying_in=%.2fs",
                        provider, resp.status_code, attempt + 1, max_retries + 1, delay,
                    )
                    time.sleep(delay)
                    continue

                last_err = f"http_{resp.status_code}"
                return resp, {"attempts": attempt + 1, "status_code": resp.status_code, "error": last_err}
            except (httpx.TimeoutException, httpx.HTTPError, Exception) as exc:
                last_err = str(exc) or exc.__class__.__name__
                if attempt < max_retries:
                    delay = min(10.0, base_delay * (2 ** attempt) + random.uniform(0.05, 0.3))
                    logger.warning(
                        "provider=%s error=%s attempt=%d/%d retrying_in=%.2fs",
                        provider, last_err, attempt + 1, max_retries + 1, delay,
                    )
                    time.sleep(delay)
                    continue
                return None, {"attempts": attempt + 1, "status_code": last_status, "error": last_err}

    return None, {"attempts": max_retries + 1, "status_code": last_status, "error": last_err or "max_retries_exceeded"}


def _dedup_cached_call(cache_key: str, ttl_sec: float, fn: Any) -> Any:
    """Thread-safe TTL cache + in-flight request deduplication."""
    now = time.time()
    with _CACHE_LOCK:
        hit = _SEARCH_CACHE.get(cache_key)
        if hit and (now - hit[0]) < ttl_sec:
            return hit[1]

    leader = False
    with _IN_FLIGHT_LOCK:
        ev = _IN_FLIGHT_EVENTS.get(cache_key)
        if ev is None:
            ev = threading.Event()
            _IN_FLIGHT_EVENTS[cache_key] = ev
            leader = True

    if not leader:
        ev.wait(timeout=20.0)
        with _CACHE_LOCK:
            hit = _SEARCH_CACHE.get(cache_key)
            if hit:
                return hit[1]

    try:
        result = fn()
        with _CACHE_LOCK:
            _SEARCH_CACHE[cache_key] = (time.time(), result)
        return result
    finally:
        if leader:
            with _IN_FLIGHT_LOCK:
                ev.set()
                _IN_FLIGHT_EVENTS.pop(cache_key, None)


def score_wikipedia_candidate(
    candidate: dict[str, Any],
    *,
    claim: str,
    query: str,
    weights: dict[str, float] | None = None,
) -> float:
    """Multi-signal relevance ranking combining title, snippet, entities/numbers, semantic overlap, and metadata."""
    w = weights or DEFAULT_RANK_WEIGHTS
    title = str(candidate.get("title") or "")
    snippet = _strip_html(str(candidate.get("snippet") or ""))
    title_low = title.lower()

    claim_tokens = set(_tokenize(claim))
    query_tokens = set(_tokenize(query))
    target_tokens = claim_tokens | query_tokens
    title_tokens = set(_tokenize(title))
    snippet_tokens = set(_tokenize(snippet))

    if not target_tokens:
        return 0.0

    # 1. Title / topic match
    title_overlap = len(title_tokens & target_tokens) / max(1, len(title_tokens | (query_tokens or target_tokens)))
    if title_low and any(t in title_low for t in target_tokens):
        title_overlap = min(1.0, title_overlap + 0.25)

    # 2. Snippet / claim overlap
    snippet_overlap = len(snippet_tokens & target_tokens) / max(1, min(8, len(target_tokens)))
    snippet_overlap = min(1.0, snippet_overlap)

    # 3. Entity & numeric relationship match
    claim_nums = _extract_numbers(claim)
    cand_nums = _extract_numbers(f"{title} {snippet}")
    num_score = (len(claim_nums & cand_nums) / len(claim_nums)) if claim_nums else 0.5
    combined_overlap = len((title_tokens | snippet_tokens) & claim_tokens) / max(1, len(claim_tokens))
    entity_score = min(1.0, 0.6 * combined_overlap + 0.4 * num_score)

    # 4. Semantic bigram similarity
    def _bigrams(tokens: list[str]) -> set[tuple[str, str]]:
        return {(tokens[i], tokens[i + 1]) for i in range(len(tokens) - 1)}

    c_bi = _bigrams(_tokenize(claim))
    s_bi = _bigrams(_tokenize(f"{title} {snippet}"))
    bigram_overlap = (len(c_bi & s_bi) / max(1, len(c_bi))) if c_bi else combined_overlap
    semantic_score = min(1.0, 0.65 * combined_overlap + 0.35 * bigram_overlap)

    # 5. Metadata quality (wordcount / length; penalize disambiguation or list stubs)
    wordcount = int(candidate.get("wordcount") or 0)
    meta_score = min(1.0, wordcount / 1500.0) if wordcount > 0 else 0.4
    if "(disambiguation)" in title_low or title_low.startswith("list of "):
        meta_score *= 0.25

    raw = (
        w["title_topic"] * title_overlap
        + w["snippet_claim"] * snippet_overlap
        + w["entity_relation"] * entity_score
        + w["semantic_similarity"] * semantic_score
        + w["metadata_quality"] * meta_score
    )
    if "(disambiguation)" in title_low or title_low.startswith("list of "):
        raw *= 0.4
    return round(min(1.0, max(0.0, raw)), 4)


class WikipediaResearchClient:
    """Two-stage MediaWiki Action API client (Discovery Search + Ranked Article Extract Retrieval)."""

    def __init__(self, *, client: httpx.Client | None = None, cache_ttl_sec: float = DEFAULT_CACHE_TTL_SEC) -> None:
        self.client = client
        self.cache_ttl_sec = cache_ttl_sec

    @property
    def api_url(self) -> str:
        return get_env_url("WIKIPEDIA_ACTION_API_URL")

    def search_articles(
        self,
        query: str,
        *,
        limit: int = 10,
        max_pages: int = 1,
    ) -> dict[str, Any]:
        """Stage 1: Search Wikipedia via action=query&list=search with optional pagination."""
        api_url = self.api_url
        if not api_url or not query.strip():
            return {"results": [], "totalhits": 0, "suggestion": None, "rewrittenquery": None, "error": "unconfigured_or_empty"}

        norm_q = re.sub(r"\s+", " ", query.strip())
        cache_key = f"wiki_search:{norm_q.lower()}:{limit}:{max_pages}"

        def _fetch() -> dict[str, Any]:
            all_results: list[dict[str, Any]] = []
            totalhits = 0
            suggestion: str | None = None
            rewritten: str | None = None
            sroffset: int | None = None
            last_error: str | None = None

            for _page in range(max(1, max_pages)):
                params: dict[str, Any] = {
                    "action": "query",
                    "list": "search",
                    "srsearch": norm_q,
                    "srnamespace": 0,
                    "srwhat": "text",
                    "srlimit": min(50, max(1, limit)),
                    "srprop": "snippet|timestamp|size|wordcount",
                    "srinfo": "totalhits|suggestion|rewrittenquery",
                    "format": "json",
                    "formatversion": 2,
                }
                if sroffset is not None:
                    params["sroffset"] = sroffset

                resp, meta = request_with_backoff(
                    "GET", api_url, params=params, provider="wikipedia", client=self.client
                )
                if resp is None or resp.status_code >= 400:
                    last_error = meta.get("error") or "request_failed"
                    break

                try:
                    data = resp.json()
                except Exception:
                    last_error = "invalid_json"
                    break

                query_obj = data.get("query") or {}
                search_info = query_obj.get("searchinfo") or {}
                totalhits = int(search_info.get("totalhits") or totalhits or 0)
                if not suggestion and search_info.get("suggestion"):
                    suggestion = str(search_info["suggestion"])
                if not rewritten and search_info.get("rewrittenquery"):
                    rewritten = str(search_info["rewrittenquery"])

                items = query_obj.get("search") or []
                for item in items:
                    all_results.append({
                        "pageid": int(item.get("pageid") or 0),
                        "title": str(item.get("title") or ""),
                        "snippet": _strip_html(str(item.get("snippet") or "")),
                        "wordcount": int(item.get("wordcount") or 0),
                        "size": int(item.get("size") or 0),
                        "timestamp": str(item.get("timestamp") or ""),
                    })

                cont = data.get("continue") or {}
                if "sroffset" in cont and len(items) > 0:
                    sroffset = int(cont["sroffset"])
                else:
                    break

            return {
                "results": all_results,
                "totalhits": totalhits,
                "suggestion": suggestion,
                "rewrittenquery": rewritten,
                "error": last_error,
            }

        return _dedup_cached_call(cache_key, self.cache_ttl_sec, _fetch)

    def fetch_articles_by_pageids(self, pageids: list[int]) -> dict[int, dict[str, Any]]:
        """Stage 3: Retrieve full plain-text extracts & canonical URLs for ranked Wikipedia pageids."""
        api_url = self.api_url
        clean_ids = [int(pid) for pid in pageids if int(pid) > 0]
        if not api_url or not clean_ids:
            return {}

        out: dict[int, dict[str, Any]] = {}
        missing: list[int] = []
        now = time.time()
        with _CACHE_LOCK:
            for pid in clean_ids:
                hit = _ARTICLE_CACHE.get(str(pid))
                if hit and (now - hit[0]) < self.cache_ttl_sec:
                    out[pid] = hit[1]
                else:
                    missing.append(pid)

        if not missing:
            return out

        params = {
            "action": "query",
            "pageids": "|".join(str(pid) for pid in missing[:10]),
            "prop": "extracts|info",
            "explaintext": 1,
            "inprop": "url",
            "redirects": 1,
            "format": "json",
            "formatversion": 2,
        }
        resp, _meta = request_with_backoff("GET", api_url, params=params, provider="wikipedia", client=self.client)
        if resp is None or resp.status_code >= 400:
            return out

        try:
            data = resp.json()
        except Exception:
            return out

        pages = (data.get("query") or {}).get("pages") or []
        if isinstance(pages, dict):
            pages = list(pages.values())

        for page in pages:
            pid = int(page.get("pageid") or 0)
            if pid <= 0 or page.get("missing"):
                continue
            extract_text = str(page.get("extract") or "").strip()
            paragraphs = [
                re.sub(r"\s+", " ", p).strip()
                for p in re.split(r"\n\s*\n+", extract_text)
                if len(p.strip()) >= 40 and not p.strip().startswith("==")
            ]
            article = {
                "pageid": pid,
                "title": str(page.get("title") or ""),
                "url": str(page.get("fullurl") or page.get("canonicalurl") or ""),
                "extract": extract_text,
                "paragraphs": paragraphs[:40],
                "touched": str(page.get("touched") or ""),
            }
            out[pid] = article
            with _CACHE_LOCK:
                _ARTICLE_CACHE[str(pid)] = (time.time(), article)

        return out

    def research_claim(
        self,
        *,
        claim: str,
        queries: list[str],
        max_queries: int = 3,
        top_n_articles: int = 3,
        min_relevance: float = 0.25,
    ) -> dict[str, Any]:
        """Run bounded multi-query search, deduplicate, rank, and retrieve top article passages."""
        dedup_map: dict[str, dict[str, Any]] = {}
        queries_used: list[str] = []
        raw_hits_count = 0
        errors: list[str] = []

        query_queue = [q.strip() for q in queries if q and q.strip()][:max_queries]
        attempted = 0
        idx = 0
        while idx < len(query_queue) and attempted < max_queries:
            q = query_queue[idx]
            idx += 1
            attempted += 1
            queries_used.append(q)
            res = self.search_articles(q, limit=10, max_pages=1)
            if res.get("error") and res["error"] != "unconfigured_or_empty":
                errors.append(str(res["error"]))
            hits = res.get("results") or []
            raw_hits_count += len(hits)

            for item in hits:
                pid = int(item.get("pageid") or 0)
                title = str(item.get("title") or "")
                key = f"id:{pid}" if pid > 0 else f"title:{_normalize_title_key(title)}"
                score = score_wikipedia_candidate(item, claim=claim, query=q)
                existing = dedup_map.get(key)
                if existing is None:
                    dedup_map[key] = {
                        **item,
                        "relevance_score": score,
                        "matched_queries": [q],
                    }
                else:
                    if q not in existing["matched_queries"]:
                        existing["matched_queries"].append(q)
                    if score > existing["relevance_score"]:
                        existing["relevance_score"] = score
                        if item.get("snippet"):
                            existing["snippet"] = item["snippet"]

            # Early stop if we already found a strong candidate
            if any(c["relevance_score"] >= 0.68 for c in dedup_map.values()):
                break

            # If search returned a spelling suggestion and we still have budget, queue it
            sugg = res.get("suggestion")
            if sugg and sugg not in query_queue and len(query_queue) < max_queries:
                query_queue.append(sugg)

        ranked = sorted(dedup_map.values(), key=lambda x: x["relevance_score"], reverse=True)
        relevant = [c for c in ranked if c["relevance_score"] >= min_relevance][:top_n_articles]
        articles = self.fetch_articles_by_pageids([int(c["pageid"]) for c in relevant if c.get("pageid")])

        enriched: list[dict[str, Any]] = []
        for c in relevant:
            pid = int(c.get("pageid") or 0)
            art = articles.get(pid) or {}
            enriched.append({
                "pageid": pid,
                "title": art.get("title") or c.get("title") or "",
                "url": art.get("url") or "",
                "snippet": c.get("snippet") or "",
                "paragraphs": art.get("paragraphs") or ([c["snippet"]] if c.get("snippet") else []),
                "relevance_score": c["relevance_score"],
                "matched_queries": c["matched_queries"],
                "publication_date": (art.get("touched") or c.get("timestamp") or "")[:10],
            })

        return {
            "queries_used": queries_used,
            "raw_hits_count": raw_hits_count,
            "candidates": enriched,
            "errors": errors,
        }


def _select_domains_for_claim(claim: str) -> list[str]:
    low = (claim or "").lower()
    domains: list[str] = []
    if any(k in low for k in ("sun", "sunlight", "earth", "orbit", "space", "planet", "star", "moon", "gravity", "astronaut", "microgravity", "solar", "galaxy", "light year", "speed of light")):
        domains.append("nasa")
    if any(k in low for k in ("climate", "ocean", "temperature", "atmosphere", "carbon", "warming", "sea level", "weather", "hurricane", "glacier", "greenhouse")):
        domains.append("noaa")
    if any(k in low for k in ("brain", "neuron", "memory", "memories", "sleep", "cortisol", "melatonin", "dopamine", "hospital", "bone", "spinal", "medical", "clinical", "health", "eye", "illusion", "blindness", "heart", "blood", "cell")):
        domains.append("pubmed")
    domains.append("crossref")
    domains.append("wikipedia")
    return domains


def search_nasa_images(query: str, *, client: httpx.Client | None = None, limit: int = 3) -> list[dict[str, Any]]:
    base_url = get_env_url("NASA_IMAGES_API_BASE_URL")
    if not base_url or not query.strip():
        return []
    cache_key = f"nasa:{query.strip().lower()}:{limit}"

    def _fetch() -> list[dict[str, Any]]:
        resp, _ = request_with_backoff(
            "GET", base_url, params={"q": query.strip(), "media_type": "image,video"}, provider="nasa", client=client
        )
        if resp is None or resp.status_code >= 400:
            return []
        try:
            items = ((resp.json().get("collection") or {}).get("items") or [])[:limit]
        except Exception:
            return []
        out: list[dict[str, Any]] = []
        now_iso = datetime.now(timezone.utc).isoformat()
        for it in items:
            data = (it.get("data") or [{}])[0]
            title = str(data.get("title") or "").strip()
            desc = _strip_html(str(data.get("description") or ""))[:450]
            nasa_id = str(data.get("nasa_id") or "").strip()
            url = f"https://images.nasa.gov/details/{nasa_id}" if nasa_id else ""
            if not title and not desc:
                continue
            out.append({
                "source_title": title or "NASA Media Archive",
                "url": url,
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": str(data.get("date_created") or "")[:10],
                "retrieved_at": now_iso,
                "passages": [desc or title],
                "source_role": "authoritative",
            })
        return out

    return _dedup_cached_call(cache_key, DEFAULT_CACHE_TTL_SEC, _fetch)


def search_noaa_datasets(query: str, *, client: httpx.Client | None = None, limit: int = 3) -> list[dict[str, Any]]:
    base_url = get_env_url("NOAA_API_BASE_URL")
    if not base_url or not query.strip():
        return []
    cache_key = f"noaa:{query.strip().lower()}:{limit}"

    def _fetch() -> list[dict[str, Any]]:
        resp, _ = request_with_backoff(
            "GET", base_url, params={"text": query.strip(), "limit": limit}, provider="noaa", client=client
        )
        if resp is None or resp.status_code >= 400:
            return []
        try:
            results = (resp.json().get("results") or [])[:limit]
        except Exception:
            return []
        out: list[dict[str, Any]] = []
        now_iso = datetime.now(timezone.utc).isoformat()
        for row in results:
            title = str(row.get("title") or row.get("name") or "").strip()
            desc = _strip_html(str(row.get("description") or row.get("summary") or ""))[:450]
            url = str(row.get("url") or row.get("id") or "")
            if url and not url.startswith("http"):
                url = f"https://www.ncei.noaa.gov/access/metadata/landing-page/bin/iso?id={url}"
            if not title and not desc:
                continue
            out.append({
                "source_title": title or "NOAA NCEI Dataset",
                "url": url,
                "publisher": "NOAA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": str(row.get("modified") or row.get("published") or "")[:10],
                "retrieved_at": now_iso,
                "passages": [desc or title],
                "source_role": "authoritative",
            })
        return out

    return _dedup_cached_call(cache_key, DEFAULT_CACHE_TTL_SEC, _fetch)


def search_pubmed(query: str, *, client: httpx.Client | None = None, limit: int = 3) -> list[dict[str, Any]]:
    esearch_url = get_env_url("PUBMED_ESEARCH_URL")
    esummary_url = get_env_url("PUBMED_ESUMMARY_URL")
    if not esearch_url or not esummary_url or not query.strip():
        return []
    cache_key = f"pubmed:{query.strip().lower()}:{limit}"

    def _fetch() -> list[dict[str, Any]]:
        resp, _ = request_with_backoff(
            "GET",
            esearch_url,
            params={"db": "pubmed", "term": query.strip(), "retmax": limit, "retmode": "json"},
            provider="pubmed",
            client=client,
        )
        if resp is None or resp.status_code >= 400:
            return []
        try:
            idlist = ((resp.json().get("esearchresult") or {}).get("idlist") or [])[:limit]
        except Exception:
            return []
        if not idlist:
            return []

        sresp, _ = request_with_backoff(
            "GET",
            esummary_url,
            params={"db": "pubmed", "id": ",".join(str(i) for i in idlist), "retmode": "json"},
            provider="pubmed",
            client=client,
        )
        if sresp is None or sresp.status_code >= 400:
            return []
        try:
            result_map = sresp.json().get("result") or {}
        except Exception:
            return []

        out: list[dict[str, Any]] = []
        now_iso = datetime.now(timezone.utc).isoformat()
        for pmid in idlist:
            row = result_map.get(str(pmid)) or {}
            title = str(row.get("title") or "").strip()
            if not title:
                continue
            journal = str(row.get("fulljournalname") or row.get("source") or "PubMed")
            pubdate = str(row.get("pubdate") or "")[:10]
            out.append({
                "source_title": title,
                "url": f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/",
                "publisher": journal,
                "source_quality_tier": "PEER_REVIEWED",
                "publication_date": pubdate,
                "retrieved_at": now_iso,
                "passages": [title],
                "source_role": "authoritative",
            })
        return out

    return _dedup_cached_call(cache_key, DEFAULT_CACHE_TTL_SEC, _fetch)


def search_crossref(query: str, *, client: httpx.Client | None = None, limit: int = 2) -> list[dict[str, Any]]:
    global _CROSSREF_LAST_CALL_TS, _CROSSREF_COOLDOWN_UNTIL
    base_url = get_env_url("CROSSREF_API_BASE_URL")
    if not base_url or not query.strip():
        return []
    cache_key = f"crossref:{query.strip().lower()}:{limit}"

    def _fetch() -> list[dict[str, Any]]:
        global _CROSSREF_LAST_CALL_TS, _CROSSREF_COOLDOWN_UNTIL
        mailto = os.environ.get("CROSSREF_MAILTO", "").strip()
        min_interval = 0.35 if mailto else 1.05
        with _CROSSREF_RATE_LOCK:
            now = time.monotonic()
            if now < _CROSSREF_COOLDOWN_UNTIL:
                return []
            wait_sec = (_CROSSREF_LAST_CALL_TS + min_interval) - now
            if wait_sec > 0:
                time.sleep(wait_sec)
            _CROSSREF_LAST_CALL_TS = time.monotonic()

        params: dict[str, Any] = {"query": query.strip(), "rows": limit}
        if mailto:
            params["mailto"] = mailto
        resp, _ = request_with_backoff(
            "GET", base_url, params=params, provider="crossref", client=client
        )
        if resp is not None and resp.status_code == 429:
            with _CROSSREF_RATE_LOCK:
                _CROSSREF_COOLDOWN_UNTIL = time.monotonic() + 30.0
            return []
        if resp is None or resp.status_code >= 400:
            return []
        try:
            items = ((resp.json().get("message") or {}).get("items") or [])[:limit]
        except Exception:
            return []
        out: list[dict[str, Any]] = []
        now_iso = datetime.now(timezone.utc).isoformat()
        for item in items:
            title = str((item.get("title") or [""])[0] or "").strip()
            abstract = _strip_html(str(item.get("abstract") or ""))[:500]
            doi = str(item.get("DOI") or "").strip()
            url = str(item.get("URL") or (f"https://doi.org/{doi}" if doi else ""))
            publisher = str(item.get("publisher") or "Crossref")
            if not title:
                continue
            date_parts = ((item.get("issued") or {}).get("date-parts") or [[]])[0]
            pub_date = "-".join(str(p).zfill(2) for p in date_parts[:3]) if date_parts else ""
            out.append({
                "source_title": title,
                "url": url,
                "publisher": publisher,
                "source_quality_tier": classify_source_quality_tier(url, publisher),
                "publication_date": pub_date,
                "retrieved_at": now_iso,
                "passages": [abstract or title],
                "source_role": "authoritative",
            })
        return out

    return _dedup_cached_call(cache_key, DEFAULT_CACHE_TTL_SEC, _fetch)


def retrieve_multi_source_evidence(
    *,
    claim: str,
    queries: list[str],
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Retrieve structured multi-source evidence: authoritative domain sources + Wikipedia discovery."""
    domains = _select_domains_for_claim(claim)
    primary_query = queries[0] if queries else claim
    wiki_client = WikipediaResearchClient(client=client)

    sources: list[dict[str, Any]] = []
    wiki_report: dict[str, Any] = {"queries_used": [], "raw_hits_count": 0, "candidates": [], "errors": []}

    for domain in domains:
        if domain == "nasa":
            sources.extend(search_nasa_images(primary_query, client=client, limit=2))
        elif domain == "noaa":
            sources.extend(search_noaa_datasets(primary_query, client=client, limit=2))
        elif domain == "pubmed":
            sources.extend(search_pubmed(primary_query, client=client, limit=2))
        elif domain == "crossref":
            sources.extend(search_crossref(primary_query, client=client, limit=2))
        elif domain == "wikipedia":
            wiki_report = wiki_client.research_claim(claim=claim, queries=queries, max_queries=3, top_n_articles=3)
            now_iso = datetime.now(timezone.utc).isoformat()
            for cand in wiki_report["candidates"]:
                sources.append({
                    "source_title": cand["title"],
                    "url": cand["url"],
                    "pageid": cand["pageid"],
                    "publisher": "Wikipedia",
                    "source_quality_tier": "COMMUNITY_UGC",
                    "publication_date": cand.get("publication_date") or "",
                    "retrieved_at": now_iso,
                    "passages": cand.get("paragraphs") or ([cand["snippet"]] if cand.get("snippet") else []),
                    "relevance_score": cand.get("relevance_score", 0.0),
                    "matched_queries": cand.get("matched_queries", []),
                    "source_role": "discovery_supplementary",
                })

    return {
        "domains_queried": domains,
        "wiki_report": wiki_report,
        "sources": sources,
    }
