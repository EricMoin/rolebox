/** Shared bounds and sanitizer for LLM-offered Pi recall queries. */

const DEFAULT_MAX_QUERY_CHARS = 80;
const DEFAULT_MAX_OFFERED_QUERIES = 5;

/**
 * Trim, whitespace-collapse and bound offered queries, dropping empties and
 * case-insensitive duplicates in first-seen order.
 */
export function sanitizeRecallQueries(
  queries: readonly unknown[],
  options: { maxQueries?: number; maxChars?: number } = {},
): string[] {
  const maxQueries = options.maxQueries ?? DEFAULT_MAX_OFFERED_QUERIES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_QUERY_CHARS;
  if (maxQueries <= 0) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const query of queries) {
    if (typeof query !== "string") continue;
    const normalized = query.replace(/\s+/g, " ").trim();
    if (normalized.length === 0 || normalized.length > maxChars) continue;
    const folded = normalized.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    kept.push(normalized);
    if (kept.length >= maxQueries) break;
  }
  return kept;
}
