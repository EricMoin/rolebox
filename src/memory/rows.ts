/** Shared row-shaping helpers for the memory store and search queries. */

import type { MemoryEntry } from "../types.ts";

/**
 * Parse a SQLite JSON-array column, tolerating null/invalid values.
 * `stringsOnly` additionally drops non-string entries while keeping the
 * original order (legacy tag columns may contain arbitrary JSON values).
 */
export function parseJsonArray(value: unknown, options?: { stringsOnly?: boolean }): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return options?.stringsOnly === true
      ? parsed.filter((item): item is string => typeof item === "string")
      : parsed;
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

/**
 * Shape one `SELECT * FROM ...memories` row into a MemoryEntry.
 * `extraColumns` are internal query columns beyond `search_text` to omit.
 */
export function memoryEntryFromRow(
  row: Record<string, unknown>,
  extraColumns: readonly string[] = [],
): MemoryEntry {
  return {
    ...withoutColumns(row, ["search_text", ...extraColumns]),
    tags: parseJsonArray(row.tags),
    source_sessions: parseJsonArray(row.source_sessions),
    access_count: Number(row.access_count),
  } as MemoryEntry;
}
