/** Shared row-shaping helpers for the memory store and search queries. */

/** Parse a SQLite JSON-array column, tolerating null/invalid values. */
export function parseJsonArray(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(value as string);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Copy a raw row without internal derived columns. */
export function withoutColumns(
  row: Record<string, unknown>,
  columns: readonly string[],
): Record<string, unknown> {
  const copy = { ...row };
  for (const column of columns) delete copy[column];
  return copy;
}
