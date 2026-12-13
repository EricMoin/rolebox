import type { DatabaseDriver } from "./db-driver.ts";
import type { MemoryEntry } from "../types.ts";
import { createSubLogger } from "../logger.ts";
import { MemoryStoreError, wrapMemoryFailure } from "./errors.ts";
import { memorySearchQuery } from "./normalize.ts";
import { memoryVisibility } from "./visibility.ts";
import { memoryEntryFromRow } from "./rows.ts";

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

function isFtsSyntaxError(error: unknown): boolean {
  return /fts5: syntax error|no such column:|unterminated string|malformed MATCH expression/i.test(String(error));
}

/**
 * Full-text search across memories using FTS5 MATCH.
 * Returns full MemoryEntry[] ranked by relevance.
 * Supports optional scope and category filtering.
 *
 * A Han-containing query is rewritten to CJK bigram `OR` terms
 * ({@link memorySearchQuery}) so a short term matches inside a longer run;
 * other queries keep their explicit FTS syntax unchanged.
 *
 * Infrastructure failures throw {@link MemoryStoreError} instead of looking
 * like an empty result set.
 */
export function searchMemories(db: DatabaseDriver, sources: MemorySource[], options: MemorySearchOptions): MemoryEntry[] {
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new MemoryStoreError(`Invalid search limit: ${limit}`, {
      code: "invalid-argument",
      operation: "search",
    });
  }
  const matchQuery = memorySearchQuery(options.query);
  if (matchQuery === "" || sources.length === 0) return [];

  const visibility = memoryVisibility(options.roleId);
  const conditions: string[] = [visibility.sql];
  const filterParams: unknown[] = [...visibility.params];

  // Scope filtering
  if (options.scope && options.scope !== "both") {
    conditions.push("scope = ?");
    filterParams.push(options.scope);
  }

  // Category filtering
  if (options.category) {
    conditions.push("category = ?");
    filterParams.push(options.category);
  }

  const matches = sources.map(source =>
    `SELECT m.*, f.rank AS search_rank FROM ${source.schema}.memories_fts(?) AS f
      JOIN ${source.schema}.memories AS m ON m.rowid = f.rowid WHERE m.scope IN ${source.scopes}`,
  ).join(" UNION ALL ");
  const matchParams = sources.map(() => matchQuery);
  const sql = `SELECT * FROM (${matches}) WHERE ${conditions.join(" AND ")} ORDER BY search_rank, id LIMIT ?`;
  const paramsFor = (queries: string[]): unknown[] => [...queries, ...filterParams, limit];

  try {
    const statement = db.query(sql);
    let rows: Record<string, unknown>[];
    try {
      rows = statement.all(...paramsFor(matchParams)) as Record<string, unknown>[];
    } catch (error) {
      if (!isFtsSyntaxError(error)) throw error;
      // Ordinary titles contain punctuation that FTS interprets as operators.
      // Retain explicit valid FTS queries; retry invalid ones as literal AND terms.
      const terms = options.query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
      if (terms.length === 0) return [];
      const literalQuery = terms.map(term => `"${term}"`).join(" AND ");
      rows = statement.all(...paramsFor(matchParams.map(() => literalQuery))) as Record<string, unknown>[];
    }
    return rows.map((row) => memoryEntryFromRow(row, ["search_rank"]));
  } catch (error) {
    log.warn("memory search query failed", { query: options.query, error: String(error) });
    throw wrapMemoryFailure("search", "query-failed", "Memory search query failed", error);
  }
}
