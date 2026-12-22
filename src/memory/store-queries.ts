import { MemoryStoreError } from "./errors.ts";
import type { MemorySource } from "./search.ts";
import { memoryVisibility } from "./visibility.ts";

/** Options for {@link MemoryStore.list}. */
export interface MemoryListOptions {
  /** Undefined allows administrative access; an empty string allows only workspace entries. */
  roleId?: string;
  scope?: string;
  category?: string;
  limit?: number;
  offset?: number;
  sort?: "recent" | "relevance" | "accessed";
  minRelevance?: string;
}

/** Validated list filters and SQL fragments, built before any database attach. */
export interface PreparedMemoryListQuery {
  readonly whereClause: string;
  readonly orderClause: string;
  readonly filterParams: readonly unknown[];
  readonly limit: number;
  readonly offset: number;
}

/**
 * Validate list arguments and build the filter/sort fragments. Validation order
 * matches the historical list implementation so the first invalid argument
 * still wins over database attach errors.
 */
export function prepareListQuery(options?: MemoryListOptions): PreparedMemoryListQuery {
  const visibility = memoryVisibility(options?.roleId);
  const conditions: string[] = [visibility.sql];
  const params: unknown[] = [...visibility.params];

  if (options?.minRelevance !== undefined && relevanceLevels(options.minRelevance).length === 0) {
    throw new MemoryStoreError(`Unknown minimum relevance: ${options.minRelevance}`, {
      code: "invalid-argument",
      operation: "list",
    });
  }
  const limit = options?.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new MemoryStoreError(`Invalid list limit: ${limit}`, { code: "invalid-argument", operation: "list" });
  }
  const offset = options?.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new MemoryStoreError(`Invalid list offset: ${offset}`, { code: "invalid-argument", operation: "list" });
  }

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

  // Relevance filtering
  if (options?.minRelevance && options.minRelevance !== "low") {
    const levels = relevanceLevels(options.minRelevance);
    const placeholders = levels.map(() => "?").join(", ");
    conditions.push(`relevance IN (${placeholders})`);
    for (const level of levels) {
      params.push(level);
    }
  }

  // Sorting
  let orderClause: string;
  switch (options?.sort) {
    case "relevance":
      orderClause = "ORDER BY CASE relevance WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 END";
      break;
    case "accessed":
      orderClause = "ORDER BY accessed_at DESC NULLS LAST";
      break;
    case "recent":
    case undefined:
      orderClause = "ORDER BY updated_at DESC";
      break;
    default:
      throw new MemoryStoreError(`Unknown memory sort: ${String(options?.sort)}`, {
        code: "invalid-argument",
        operation: "list",
      });
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    orderClause,
    filterParams: params,
    limit,
    offset,
  };
}

export function buildListQuery(
  sources: MemorySource[],
  query: PreparedMemoryListQuery,
): { sql: string; params: unknown[] } {
  const sql = `SELECT id, title, category, relevance, updated_at, scope, role_id, source_sessions FROM (${memoryRowsSql(sources)}) ${query.whereClause} ${query.orderClause}, id LIMIT ? OFFSET ?`;
  return {
    sql,
    params: [...query.filterParams, query.limit, query.offset],
  };
}

/** One stale workspace-scoped memory selected for cleanup. */
export interface StaleMemoryCandidate {
  id: string;
  title: string;
  category: string;
  relevance: string;
  accessed_at: string | null;
}

/**
 * Build the stale-cleanup selection query for one attached project source.
 * Only the source's own workspace scopes are queried, so role-scoped entries
 * sharing the same database are never candidates.
 */
export function buildStaleMemoryQuery(
  source: MemorySource,
  cutoffIso: string,
): { sql: string; params: unknown[] } {
  const sql = `SELECT id, title, category, relevance, accessed_at
    FROM ${source.schema}.memories
    WHERE scope IN ${source.scopes}
      AND access_count = 0
      AND (accessed_at IS NULL OR accessed_at < ?)`;
  return { sql, params: [cutoffIso] };
}

/** Build the scope-guarded delete statement for one stale-cleanup candidate. */
export function buildStaleMemoryDelete(source: MemorySource): string {
  return `DELETE FROM ${source.schema}.memories WHERE id = ? AND scope IN ${source.scopes}`;
}

export function memoryRowsSql(sources: readonly MemorySource[]): string {
  return sources.map(source => `SELECT * FROM ${source.schema}.memories WHERE scope IN ${source.scopes}`).join(" UNION ALL ");
}

/** Convert an array of { key, count } rows to a Record<string, number>. */
export function toCountRecord(
  rows: Record<string, unknown>[],
  keyField: string,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[String(row[keyField])] = Number(row.count);
  }
  return result;
}

/**
 * Return the relevance levels that satisfy a given minimum relevance filter.
 * "high" → ["high"]; "medium" → ["high", "medium"]; "low" → ["high", "medium", "low"].
 */
export function relevanceLevels(minRelevance: string): string[] {
  const order = ["high", "medium", "low"];
  const idx = order.indexOf(minRelevance);
  if (idx === -1) return [];
  return order.slice(0, idx + 1);
}
