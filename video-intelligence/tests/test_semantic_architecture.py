"""Tests for the centralized model-driven semantic layer across unseen domains."""

from __future__ import annotations

import math
import os
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))


def test_semantic_cache_key_invalidation_and_lexical_fallback(monkeypatch, tmp_path: Path) -> None:
    from semantic.config import SemanticConfig
    from semantic.fallback import lexical_pair_similarity
    from semantic.interfaces import EmbeddingStatus
    from semantic.semantic_cache import SemanticCache

    cfg1 = SemanticConfig(model_id="openclip_vit_b32", model_version="v1", cache_dir=tmp_path)
    cfg2 = SemanticConfig(model_id="openclip_vit_b32", model_version="v2", cache_dir=tmp_path)
    c1 = SemanticCache(cfg1)
    c2 = SemanticCache(cfg2)
    assert c1.make_key("quantum entanglement") != c2.make_key("quantum entanglement")

    monkeypatch.setenv("VIDEO_INTEL_LOAD_OPENCLIP", "0")
    sim_same, status = lexical_pair_similarity(
        "Quantum qubits store superposed states",
        "Quantum qubits store superposed information",
    )
    sim_diff, _ = lexical_pair_similarity(
        "Quantum qubits store superposed states",
        "Ancient Roman aqueducts carried fresh water",
    )
    assert status == EmbeddingStatus.LEXICAL_FALLBACK
    assert sim_same > sim_diff


def test_pretrained_openclip_paraphrase_and_unseen_domain_ranking(monkeypatch) -> None:
    from semantic.embedding_provider import has_cached_openclip_weights
    from semantic.interfaces import EmbeddingStatus
    from semantic.similarity import cosine_similarity
    from semantic.text_encoder import encode_texts

    if not has_cached_openclip_weights():
        return

    monkeypatch.setenv("VIDEO_INTEL_LOAD_OPENCLIP", "auto")
    batch = encode_texts([
        "A person staring into a bathroom mirror with an unsettling reflection",
        "Someone looking at their eerie reflection in a bathroom glass mirror",
        "A massive cargo ship unloading containers at a sunny port",
    ])
    assert len(batch) == 3
    for res in batch:
        assert res.status in (EmbeddingStatus.MODEL_APPROVED, EmbeddingStatus.CACHE_HIT)
        assert res.vector is not None and len(res.vector) == 512
        norm = math.sqrt(sum(x * x for x in res.vector))
        assert 0.98 <= norm <= 1.02

    sim_para = cosine_similarity(batch[0].vector, batch[1].vector)  # type: ignore[arg-type]
    sim_unrel = cosine_similarity(batch[0].vector, batch[2].vector)  # type: ignore[arg-type]
    assert sim_para > sim_unrel


def test_script_analyzer_handles_10_unseen_domains_without_dictionaries() -> None:
    from decision_engine.orchestrator import VideoIntelligenceEngine

    eng = VideoIntelligenceEngine(ROOT_DIR)
    domain_scripts = [
        ("Psychology", "Your brain reconstructs childhood memories every time you recall them. Sometimes it blends imagination with old photographs."),
        ("Science", "CRISPR enzymes act like molecular scissors inside living cells. They locate and edit specific DNA sequences."),
        ("Technology", "Zero-knowledge proofs let you verify a password without revealing it. Cryptographers use them to protect privacy."),
        ("Finance", "Compound interest accelerates slowly at first. Over decades, reinvested returns outpace initial principal."),
        ("History", "Roman concrete hardened underwater using volcanic ash. Modern engineers still study its self-healing mineral reactions."),
        ("Space", "Event horizons trap even light inside black holes. Time slows dramatically near intense gravitational wells."),
        ("Sports", "Elite sprinters generate massive horizontal force in the first ten meters. Stride frequency peaks mid-race."),
        ("Health", "Deep slow-wave sleep clears metabolic waste from brain tissue. Sleep deprivation impairs memory consolidation."),
        ("Storytelling", "The lighthouse keeper heard a knock during the storm. Outside stood a boat from fifty years earlier."),
        ("Cybersecurity", "Phishing attacks exploit urgency rather than software bugs. Verifying sender domains prevents credential theft."),
    ]
    for domain, text in domain_scripts:
        parsed = eng.analyze_script(text, topic=domain, duration_seconds=20.0)
        assert len(parsed.scenes) >= 1
        for sc in parsed.scenes:
            assert sc.primary_subject
            assert sc.visual_intent_detail.get("environment")
            assert sc.narrative_purpose


def test_negation_preservation_corruption_recovery_and_image_byte_hash(monkeypatch, tmp_path: Path) -> None:
    from feature_extraction.text_features import tokenize_semantic
    from semantic.config import SemanticConfig
    from semantic.image_encoder import _image_content_key
    from semantic.semantic_cache import SemanticCache

    # Negations must not be stripped by stopword preprocessing across diverse contexts
    for phrase, expected_neg in [
        ("Not visible in the mirror", "not"),
        ("Never happened in reality", "never"),
        ("Without a person in frame", "without"),
        ("No network connection available", "no"),
        ("Cannot remember the event", "cannot"),
    ]:
        toks = tokenize_semantic(phrase)
        assert expected_neg in toks, f"Expected negation '{expected_neg}' preserved in {toks}"

    # Concurrent deduplication failure propagation: Worker B must not hang if Worker A raises
    import threading
    from semantic import text_encoder
    from semantic.interfaces import EmbeddingStatus

    class FailingProvider:
        model_id = "failing_test"
        model_version = "v1"
        dimension = 0

        def encode_texts(self, texts: list[str]):
            raise RuntimeError("Simulated provider crash")

    monkeypatch.setattr(text_encoder, "get_text_embedding_provider", lambda: FailingProvider())
    monkeypatch.setattr(text_encoder, "get_embedding_provider", lambda: FailingProvider())
    results_concurrent: list = []

    def worker():
        try:
            results_concurrent.append(text_encoder.encode_texts(["unique concurrent failure phrase 98765"]))
        except Exception as exc:
            results_concurrent.append(exc)

    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join(timeout=3.0)
    t2.join(timeout=3.0)
    assert not t1.is_alive() and not t2.is_alive()
    assert len(text_encoder._INFLIGHT) == 0

    # Cache corruption recovery & dynamic dimensions (e.g. 384-d and 1536-d)
    cfg = SemanticConfig(cache_dir=tmp_path)
    cache_file = tmp_path / "semantic_embeddings_cache.json"
    cache_file.write_text("{corrupt_json", encoding="utf-8")
    sc = SemanticCache(cfg)
    assert sc.get("missing") is None
    assert (tmp_path / "semantic_embeddings_cache.corrupt.json").exists()
    sc.put("k_384", [0.1] * 384, expected_dim=384)
    sc.put("k_1536", [0.2] * 1536, expected_dim=1536)
    assert len(sc.get("k_384") or []) == 384
    assert len(sc.get("k_1536") or []) == 1536

    # Image key depends on actual bytes, not just path
    img_a = tmp_path / "a.bin"
    img_b = tmp_path / "b.bin"
    img_a.write_bytes(b"identical_bytes_123")
    img_b.write_bytes(b"identical_bytes_123")
    assert _image_content_key(str(img_a)) == _image_content_key(str(img_b))
    img_b.write_bytes(b"different_bytes_456")
    assert _image_content_key(str(img_a)) != _image_content_key(str(img_b))
