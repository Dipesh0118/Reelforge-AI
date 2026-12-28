/**
 * Single shared generic English function-word list for TypeScript query normalization.
 * Contains zero domain-specific topic vocabularies or synonym maps.
 */
export const GENERIC_FUNCTION_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "so", "yet", "for", "nor",
  "in", "on", "at", "to", "of", "by", "from", "with", "into", "about",
  "is", "are", "was", "were", "be", "been", "being", "am",
  "have", "has", "had", "do", "does", "did", "will", "would", "can", "could", "should", "may", "might",
  "this", "that", "these", "those", "it", "its", "they", "them", "their", "you", "your", "we", "our",
  "what", "when", "where", "who", "whom", "which", "why", "how",
  "not", "no", "all", "each", "every", "some", "any", "more", "most", "other", "than", "then",
  "very", "just", "only", "also", "even", "really", "actually", "here", "there", "now",
]);

export function tokenizeGenericText(text: string, minLen = 3): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= minLen && !GENERIC_FUNCTION_WORDS.has(w));
}
