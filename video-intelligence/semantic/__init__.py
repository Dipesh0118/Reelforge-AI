"""Centralized semantic intelligence package for ReelForge AI."""

from semantic.config import SemanticConfig
from semantic.embedding_provider import OpenCLIPEmbeddingProvider, get_embedding_provider
from semantic.fallback import generic_tokens, lexical_pair_similarity, normalize_generic_text
from semantic.image_encoder import encode_image, encode_images
from semantic.interfaces import EmbeddingStatus, SemanticResult
from semantic.semantic_cache import SemanticCache
from semantic.similarity import cosine_similarity, rank_by_similarity
from semantic.text_encoder import encode_text, encode_texts

__all__ = [
    "EmbeddingStatus",
    "OpenCLIPEmbeddingProvider",
    "SemanticCache",
    "SemanticConfig",
    "SemanticResult",
    "cosine_similarity",
    "encode_image",
    "encode_images",
    "encode_text",
    "encode_texts",
    "generic_tokens",
    "get_embedding_provider",
    "lexical_pair_similarity",
    "normalize_generic_text",
    "rank_by_similarity",
]
