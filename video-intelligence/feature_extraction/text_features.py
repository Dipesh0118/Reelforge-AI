"""Semantic text & embedding utilities for script sentences and visual candidates."""

from __future__ import annotations

import hashlib
import math
import re
from collections import Counter

EMBEDDING_DIM = 128

_STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "your", "you", "are", "was",
    "were", "have", "has", "will", "into", "about", "what", "when", "where", "how",
    "why", "here", "there", "they", "them", "just", "like", "very", "more", "most",
    "some", "only", "than", "then", "its", "can", "all", "one", "not", "but", "now",
    "step", "aboard", "thirty", "twenty", "sixty", "days", "day", "literally", "extra",
    "while", "inside", "outside", "nearly", "every", "single", "without", "makes",
    "gets", "becomes", "shows", "looks", "seems", "around", "back", "backwards",
}

_SYNONYM_GROUPS = {
    "brain": ["brain", "neuron", "neural", "cortex", "synapse", "memory", "mind", "cognition"],
    "eye": ["eye", "eyes", "pupil", "iris", "vision", "optical", "illusion", "look", "mirror"],
    "internet": ["internet", "wifi", "network", "online", "offline", "digital", "connection", "signal"],
    "payment": ["upi", "qr", "payment", "pay", "bank", "atm", "money", "cash", "stock", "finance"],
    "food_delivery": ["food", "delivery", "courier", "order", "restaurant", "package"],
    "maps_nav": ["map", "maps", "gps", "navigation", "route", "satellite", "location"],
    "hospital": ["hospital", "doctor", "medical", "emergency", "ambulance", "heartbeat", "clinic"],
    "code_tech": ["code", "software", "app", "ui", "terminal", "keyboard", "laptop", "computer", "ai", "model", "token"],
    "sports": ["basketball", "court", "ball", "player", "sport", "game", "pass"],
    "morning": ["morning", "sunlight", "sunrise", "coffee", "water", "sleep", "biohack", "health"],
    "space_orbital": ["space", "orbital", "station", "astronaut", "microgravity", "gravity", "orbit", "rocket"],
    "anatomy_spine": ["spine", "vertebrae", "discs", "bone", "blood", "heart", "skeleton", "muscle"],
}


def tokenize_semantic(text: str) -> list[str]:
    words = re.findall(r"[a-z0-9]+", text.lower())
    return [w for w in words if len(w) > 2 and w not in _STOPWORDS]


def expand_semantic_tokens(tokens: list[str]) -> Counter[str]:
    counts: Counter[str] = Counter()
    for tok in tokens:
        counts[tok] += 1.0
        for group_tokens in _SYNONYM_GROUPS.values():
            if tok in group_tokens:
                for related in group_tokens:
                    if related != tok:
                        counts[related] += 0.35
    return counts


def compute_hashed_text_embedding(text: str, dim: int = EMBEDDING_DIM) -> list[float]:
    """L2-normalized signed hashed BoW + character trigram semantic vector (fast fallback when CLIP/Qwen absent)."""
    vec = [0.0] * dim
    tokens = tokenize_semantic(text)
    weighted = expand_semantic_tokens(tokens)

    for tok, w in weighted.items():
        h = int.from_bytes(hashlib.blake2b(tok.encode("utf-8"), digest_size=8).digest(), "little")
        idx = h % dim
        sign = 1.0 if ((h >> 17) & 1) == 0 else -1.0
        vec[idx] += sign * float(w)
        if len(tok) >= 4:
            for i in range(len(tok) - 2):
                tri = tok[i : i + 3]
                th = int.from_bytes(hashlib.blake2b(tri.encode("utf-8"), digest_size=8).digest(), "little")
                t_idx = th % dim
                t_sign = 1.0 if ((th >> 13) & 1) == 0 else -1.0
                vec[t_idx] += t_sign * 0.2

    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-9:
        return vec
    return [round(v / norm, 6) for v in vec]


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-9 or nb <= 1e-9:
        return 0.0
    return float(max(-1.0, min(1.0, dot / (na * nb))))
