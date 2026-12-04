import type { DatabaseDriver } from "./db-driver.ts";
import type { MemoryEntry } from "../types.ts";
import { createSubLogger } from "../logger.ts";
import { memorySearchQuery } from "./normalize.ts";
import { memoryVisibility } from "./visibility.ts";

const log = createSubLogger("memory:search");

export interface MemorySearchOptions {
  query: string;
  /** Undefined allows administrative access; an empty string allows only workspace entries. */
  roleId?: string;
  scope?: string;
  category?: string;
  limit?: number;
}

export interface MemorySource {
  schema: "project" | "roles";
  scopes: "('workspace','workspace_role')" | "('role')";
}

/**
 * Full-text search across memories using FTS5 MATCH.
 * Returns full MemoryEntry[] ranked by relevance.
 * Supports optional scope and category filtering.
 *
 * A Han-containing query is rewritten to CJK bigram `OR` terms
 * ({@link memorySearchQuery}) so a short term matches inside a longer run;
 * other queries keep their explicit FTS syntax unchanged.
 */
export function searchMemories(db: DatabaseDriver, sources: MemorySource[], options: MemorySearchOptions): MemoryEntry[] {
  const matchQuery = memorySearchQuery(options.query);
  if (matchQuery === "" || sources.length === 0) return [];
  const conditions: string[] = [];
  const params: unknown[] = [];

  const matches = sources.map(source => {
    params.push(matchQuery);
    return `SELECT m.*, f.rank AS search_rank FROM ${source.schema}.memories_fts(?) AS f
      JOIN ${source.schema}.memories AS m ON m.rowid = f.rowid WHERE m.scope IN ${source.scopes}`;
  }).join(" UNION ALL ");
  const visibility = memoryVisibility(options.roleId);
  conditions.push(visibility.sql);
  params.push(...visibility.params);

  // Scope filtering
  if (options?.scope && options.scope !== "both") {
    conditions.push("scope = ?");
    params.push(options.scope);
  }

  // Category filtering
  if (options?.category) {
    conditions.push("category = ?");
    params.push(options.category);
  }

  const limit = options?.limit ?? 10;
  const where = conditions.join(" AND ");
  const sql = `SELECT * FROM (${matches}) WHERE ${where} ORDER BY search_rank, id LIMIT ?`;
  params.push(limit);

  try {
    const statement = db.query(sql);
    let rows: Record<string, unknown>[];
    try {
      rows = statement.all(...params) as Record<string, unknown>[];
    } catch (error) {
      if (!/fts5: syntax error|no such column:|unterminated string|malformed MATCH expression/i.test(String(error))) {
        throw error;
      }
      // Ordinary titles contain punctuation that FTS interprets as operators.
      // Retain explicit valid FTS queries; retry invalid ones as literal AND terms.
      const terms = options.query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
      if (terms.length === 0) return [];
      params.fill(terms.map(term => `"${term}"`).join(" AND "), 0, sources.length);
      rows = statement.all(...params) as Record<string, unknown>[];
    }
    return rows.map((row) => ({
      ...withoutSearchText(row),
      tags: parseJsonArray(row.tags),
      source_sessions: parseJsonArray(row.source_sessions),
      access_count: Number(row.access_count),
    })) as MemoryEntry[];
  } catch (err) {
    log.warn("memory search query failed", { query: options.query, error: String(err) });
    return [];
  }
}

/**
 * Copy a raw row without the derived `search_text` index column, so the
 * internal index text never leaks onto a MemoryEntry.
 */
function withoutSearchText(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.search_text;
  delete copy.search_rank;
  return copy;
}

/**
 * Parse a value from SQLite as a JSON array.
 * Returns an empty array for null, undefined, or invalid values.
 */
function parseJsonArray(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(value as string);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
