"""Comprehensive Tests for Factual Research, Two-Stage Wikipedia Search, Multi-Source Retrieval & Claim Verification."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import httpx

from decision_engine.claim_verifier import (
    extract_atomic_claims_with_queries,
    generate_search_queries_for_claim,
    normalize_claim_statement,
    verify_scene_claims,
)
from decision_engine.research_providers import (
    WikipediaResearchClient,
    get_env_url,
    reset_research_caches,
    score_wikipedia_candidate,
)


def _mock_json_response(status_code: int, payload: dict, headers: dict[str, str] | None = None) -> httpx.Response:
    return httpx.Response(
        status_code=status_code,
        headers=headers or {},
        content=json.dumps(payload).encode("utf-8"),
        request=httpx.Request("GET", "https://mock.local"),
    )


def test_fragment_normalization_and_query_generation() -> None:
    raw = "That's because sunlight takes about eight minutes and twenty seconds to reach Earth."
    norm = normalize_claim_statement(raw)
    assert not norm.lower().startswith("that")
    assert "sunlight" in norm.lower()
    queries = generate_search_queries_for_claim(norm)
    assert 2 <= len(queries) <= 3
    assert any("sun" in q.lower() and "earth" in q.lower() for q in queries)


def test_wikipedia_normal_search_and_ranking(monkeypatch) -> None:
    reset_research_caches()
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "https://en.wikipedia.org/w/api.php")

    def fake_request(method, url, **kwargs):
        return (
            _mock_json_response(
                200,
                {
                    "query": {
                        "searchinfo": {"totalhits": 120},
                        "search": [
                            {"pageid": 999, "title": "Eighth Street (disambiguation)", "snippet": "List of streets", "wordcount": 120},
                            {"pageid": 1210, "title": "Astronomical unit", "snippet": "Sunlight takes <span>8 minutes</span> 20 seconds to reach Earth from the Sun.", "wordcount": 3200},
                        ],
                    }
                },
            ),
            {"attempts": 1, "status_code": 200, "error": None},
        )

    with patch("decision_engine.research_providers.request_with_backoff", side_effect=fake_request):
        client = WikipediaResearchClient()
        res = client.search_articles("sunlight travel time Sun to Earth", limit=10)
        assert res["totalhits"] == 120
        assert len(res["results"]) == 2
        s_au = score_wikipedia_candidate(res["results"][1], claim="Sunlight takes 8 minutes 20 seconds to reach Earth", query="sunlight Earth")
        s_disambig = score_wikipedia_candidate(res["results"][0], claim="Sunlight takes 8 minutes 20 seconds to reach Earth", query="sunlight Earth")
        assert s_au > s_disambig


def test_wikipedia_dedup_across_queries_and_article_retrieval(monkeypatch) -> None:
    reset_research_caches()
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "https://en.wikipedia.org/w/api.php")
    calls: list[dict] = []

    def fake_request(method, url, **kwargs):
        params = kwargs.get("params") or {}
        calls.append(params)
        if params.get("list") == "search":
            return (
                _mock_json_response(
                    200,
                    {
                        "query": {
                            "searchinfo": {"totalhits": 10},
                            "search": [
                                {"pageid": 1210, "title": "Astronomical unit", "snippet": "Light from the Sun reaches Earth in about 8 minutes 20 seconds.", "wordcount": 3000},
                            ],
                        }
                    },
                ),
                {"attempts": 1, "status_code": 200, "error": None},
            )
        return (
            _mock_json_response(
                200,
                {
                    "query": {
                        "pages": [
                            {
                                "pageid": 1210,
                                "title": "Astronomical unit",
                                "fullurl": "https://en.wikipedia.org/wiki/Astronomical_unit",
                                "touched": "2026-12-01T00:00:00Z",
                                "extract": "An astronomical unit is the average distance between Earth and the Sun.\n\nLight travels from the Sun to Earth in roughly 8 minutes and 20 seconds.",
                            }
                        ]
                    }
                },
            ),
            {"attempts": 1, "status_code": 200, "error": None},
        )

    with patch("decision_engine.research_providers.request_with_backoff", side_effect=fake_request):
        client = WikipediaResearchClient()
        report = client.research_claim(
            claim="Sunlight takes 8 minutes 20 seconds to reach Earth",
            queries=["sunlight travel time Sun to Earth", "speed of light Sun Earth", "astronomical unit light time"],
        )
        assert len(report["candidates"]) == 1
        cand = report["candidates"][0]
        assert cand["pageid"] == 1210
        assert cand["url"] == "https://en.wikipedia.org/wiki/Astronomical_unit"
        assert len(cand["paragraphs"]) >= 1
        # Cached article retrieval should avoid extra HTTP calls
        cached = client.fetch_articles_by_pageids([1210])
        assert 1210 in cached


def test_wikipedia_pagination_continuation(monkeypatch) -> None:
    reset_research_caches()
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "https://en.wikipedia.org/w/api.php")
    offsets: list[int | None] = []

    def fake_request(method, url, **kwargs):
        params = kwargs.get("params") or {}
        offsets.append(params.get("sroffset"))
        if params.get("sroffset") is None:
            return (
                _mock_json_response(
                    200,
                    {
                        "continue": {"sroffset": 10},
                        "query": {"searchinfo": {"totalhits": 25}, "search": [{"pageid": 1, "title": "Page 1", "snippet": "First", "wordcount": 500}]},
                    },
                ),
                {"attempts": 1, "status_code": 200, "error": None},
            )
        return (
            _mock_json_response(
                200,
                {
                    "query": {"searchinfo": {"totalhits": 25}, "search": [{"pageid": 2, "title": "Page 2", "snippet": "Second", "wordcount": 500}]},
                },
            ),
            {"attempts": 1, "status_code": 200, "error": None},
        )

    with patch("decision_engine.research_providers.request_with_backoff", side_effect=fake_request):
        client = WikipediaResearchClient()
        res = client.search_articles("solar irradiance", limit=10, max_pages=2)
        assert offsets == [None, 10]
        assert [r["pageid"] for r in res["results"]] == [1, 2]


def test_http_429_retry_after_and_network_failure(monkeypatch) -> None:
    reset_research_caches()
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "https://en.wikipedia.org/w/api.php")
    attempts = {"n": 0}

    def fake_client_request(method, url, **kwargs):
        attempts["n"] += 1
        if attempts["n"] == 1:
            return _mock_json_response(429, {"error": "rate_limited"}, headers={"Retry-After": "0"})
        return _mock_json_response(200, {"query": {"searchinfo": {"totalhits": 1}, "search": [{"pageid": 42, "title": "Sun", "snippet": "Star", "wordcount": 1000}]}})

    class DummyClient:
        def request(self, method, url, **kwargs):
            return fake_client_request(method, url, **kwargs)

    client = WikipediaResearchClient(client=DummyClient())  # type: ignore[arg-type]
    with patch("decision_engine.research_providers.time.sleep", return_value=None):
        res = client.search_articles("Sun")
        assert attempts["n"] == 2
        assert len(res["results"]) == 1

    # Network exception must fail gracefully without raising
    reset_research_caches()

    class BrokenClient:
        def request(self, method, url, **kwargs):
            raise httpx.ConnectTimeout("timed out")

    broken = WikipediaResearchClient(client=BrokenClient())  # type: ignore[arg-type]
    with patch("decision_engine.research_providers.time.sleep", return_value=None):
        res_err = broken.search_articles("Sun")
        assert res_err["results"] == []
        assert res_err["error"] is not None


def test_empty_results_never_contradict_and_cannot_auto_approve() -> None:
    with patch("decision_engine.claim_verifier._retrieve_external_evidence", return_value=[]):
        res = verify_scene_claims(
            scene_id="s_empty",
            narration="Quantum entanglement transfers 42 gigabits through basalt.",
            claim_type="statistical",
            allow_network=True,
        )
        assert res["status"] == "INSUFFICIENT_EVIDENCE"
        assert res["status"] != "CONTRADICTED"
        assert res["requires_human_review"] is True
        assert res["auto_approvable"] is False


def test_contradictory_evidence_detected_and_blocks_auto_approval() -> None:
    with patch(
        "decision_engine.claim_verifier._retrieve_external_evidence",
        return_value=[
            {
                "source_title": "NASA Solar Radiation Overview",
                "url": "https://www.nasa.gov/sun-facts",
                "publisher": "NASA",
                "source_quality_tier": "GOVERNMENT_OFFICIAL",
                "publication_date": "2025-01-10",
                "supporting_passage": "Sunlight travels from the Sun to Earth in about 8 minutes, not 8 hours.",
                "passages": ["Sunlight travels from the Sun to Earth in about 8 minutes, not 8 hours."],
            }
        ],
    ):
        res = verify_scene_claims(
            scene_id="s_contra",
            narration="Sunlight takes 8 hours to reach Earth.",
            claim_type="statistical",
            allow_network=True,
        )
        assert res["status"] == "CONTRADICTED"
        assert res["auto_approvable"] is False
        assert res["requires_human_review"] is True
        assert res["qualified_rewrite"]


def test_concurrent_claims_deduplicate_search_requests(monkeypatch) -> None:
    reset_research_caches()
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "https://en.wikipedia.org/w/api.php")
    call_count = {"n": 0}

    def fake_request(method, url, **kwargs):
        call_count["n"] += 1
        return (
            _mock_json_response(200, {"query": {"searchinfo": {"totalhits": 1}, "search": [{"pageid": 77, "title": "Solar physics", "snippet": "Sun physics", "wordcount": 800}]}}),
            {"attempts": 1, "status_code": 200, "error": None},
        )

    with patch("decision_engine.research_providers.request_with_backoff", side_effect=fake_request):
        client = WikipediaResearchClient()
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(client.search_articles, "solar physics") for _ in range(4)]
            results = [f.result() for f in futs]
        assert all(len(r["results"]) == 1 for r in results)
        assert call_count["n"] == 1


def test_gemini_429_backoff_falls_back_cleanly(monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GEMINI_API_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/models")
    with patch(
        "decision_engine.claim_verifier.request_with_backoff",
        return_value=(None, {"attempts": 3, "status_code": 429, "error": "http_429"}),
    ):
        claims = extract_atomic_claims_with_queries(
            "That's because sunlight takes about eight minutes to reach Earth.",
            allow_gemini=True,
        )
        assert len(claims) >= 1
        assert claims[0]["normalized_claim"]
        assert len(claims[0]["queries"]) >= 2


def test_unconfigured_env_url_returns_empty_no_hardcoded_fallback(monkeypatch) -> None:
    monkeypatch.delenv("WIKIPEDIA_ACTION_API_URL", raising=False)
    monkeypatch.setenv("WIKIPEDIA_ACTION_API_URL", "")
    assert get_env_url("WIKIPEDIA_ACTION_API_URL") == ""


def test_evaluate_scene_accepts_non_empty_required_actions() -> None:
    import api.main as api_main
    from api.schemas import Phase2EvaluateAssetRequest

    req = Phase2EvaluateAssetRequest(
        request_id="req_action_direct",
        project_id="proj_action_direct",
        scene_id="scene_001",
        script_context={
            "narration": "A person scans a QR code at a checkout counter.",
            "visual_intent": "scanning_qr_code",
        },
        generated_asset={
            "asset_id": "asset_1",
            "asset_type": "image",
            "storage_uri": "/generated/test.png",
            "description": "person scanning qr code payment terminal",
            "duration_seconds": 4.0,
            "width": 1080,
            "height": 1920,
        },
        expected={
            "required_subjects": ["person", "qr code"],
            "required_actions": ["scanning qr code"],
            "must_not_have": ["watermark"],
            "contains_factual_claim": False,
        },
    )
    out = api_main.engine.orchestrate_evaluate_asset(req)
    assert out["decision"]["op"] in ("APPROVE_SCENE", "REPAIR_ASSET", "REGENERATE", "HUMAN_REVIEW")
