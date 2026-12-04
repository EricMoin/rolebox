import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { type DatabaseDriver, createDatabaseSync } from "./db-driver.ts";
import { memoryDbPath, roleMemoryDbPath } from "../utils/state-paths.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent } from "../log/index.ts";
import type { MemoryEntry, MemorySummary } from "../types.ts";
import { MEMORY_SCOPES } from "./types.ts";
import { ensureMemorySchema } from "./schema.ts";
import { memorySearchText } from "./normalize.ts";
import { searchMemories, type MemorySearchOptions, type MemorySource } from "./search.ts";
import { memoryVisibility } from "./visibility.ts";

const log = createSubLogger("memory:store");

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

export interface MemoryListSummary extends MemorySummary {
  scope: string;
  role_id: string;
  source_sessions: string[];
}

export type { MemorySearchOptions } from "./search.ts";

export class MemoryStore {
  private readonly db = createDatabaseSync(":memory:");
  private readonly paths: Record<"project" | "roles", string>;
  private readonly attached = new Map<string, { schema: "project" | "roles"; dev: bigint; ino: bigint }>();
  private closed = false;

  private constructor(workspaceDir: string) {
    this.paths = { project: memoryDbPath(workspaceDir), roles: roleMemoryDbPath() };
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  static async create(workspaceDir: string): Promise<MemoryStore> {
    return MemoryStore.open(workspaceDir);
  }

  static open(workspaceDir: string): MemoryStore {
    return new MemoryStore(workspaceDir);
  }

  /**
   * Attach on demand. A role-only write can run in a read-only checkout;
   * reading an empty scope does not create a database in either location.
   */
  private source(location: "project" | "roles", create: boolean): MemorySource | undefined {
    if (this.closed) throw new Error("Memory database is closed");
    const path = this.paths[location];
    let file = this.attached.get(path);
    if (!file) {
      if (!create && !existsSync(path)) return undefined;
      if (create) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        closeSync(openSync(path, "a", 0o600));
      }
      const { dev, ino } = statSync(path, { bigint: true });
      // The workspace may itself be the home directory (also via a symlink).
      file = [...this.attached.values()].find(candidate => candidate.dev === dev && candidate.ino === ino);
      if (!file) {
        const storage = createDatabaseSync(path);
        try {
          storage.exec("PRAGMA busy_timeout = 5000");
          try {
            storage.exec("PRAGMA journal_mode = WAL");
          } catch (error) {
            // Simultaneous first opens may race to switch the journal to WAL.
            // SQLite retains a valid journal, so schema setup can still proceed.
            if ((error as { errcode?: number }).errcode !== 5) throw error;
          }
          ensureMemorySchema(storage);
        } finally {
          storage.close();
        }
        this.db.run(`ATTACH DATABASE ? AS ${location}`, path);
        file = { schema: location, dev, ino };
      }
      this.attached.set(path, file);
    }
    return { schema: file.schema, scopes: location === "roles" ? "('role')" : "('workspace','workspace_role')" };
  }

  private *sources(roleId?: string, scope?: string): Generator<MemorySource> {
    if (scope !== "role") {
      const project = this.source("project", false);
      if (project) yield project;
    }
    if (roleId !== "" && (!scope || scope === "both" || scope === "role")) {
      const roles = this.source("roles", false);
      if (roles) yield roles;
    }
  }

  // ── CRUD ────────────────────────────────────────────────────────────────

  /**
   * Write a new memory entry. Generates an independent ID,
   * sets timestamps, and inserts atomically. Returns the new ID.
   */
  write(
    entry: Omit<MemoryEntry, "id" | "created_at" | "updated_at" | "accessed_at" | "access_count">,
  ): string {
    if (!MEMORY_SCOPES.some(scope => scope === entry.scope)) throw new Error(`Unknown memory scope: ${entry.scope}`);
    const id = randomUUID();
    const now = new Date().toISOString();

    const source = this.source(entry.scope === "role" ? "roles" : "project", true)!;
    this.db.run(
      `INSERT INTO ${source.schema}.memories (id, scope, role_id, category, title, content, tags, relevance, created_at, updated_at, session_id, source_sessions, search_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      entry.scope,
      entry.role_id,
      entry.category,
      entry.title,
      entry.content,
      JSON.stringify(entry.tags ?? []),
      entry.relevance ?? "medium",
      now,
      now,
      entry.session_id,
      JSON.stringify(entry.source_sessions ?? []),
      memorySearchText({ title: entry.title, content: entry.content, tags: entry.tags }),
    );
    return id;
  }

  /**
   * Read a memory entry by ID. Returns null if not found.
   * Parses `tags` and `source_sessions` from JSON strings to arrays.
   */
  read(id: string, roleId?: string): MemoryEntry | null {
    try {
      for (const source of this.sources(roleId)) {
        const entry = this.readFrom(source, id, roleId);
        if (entry) return entry;
      }
      return null;
    } catch (err) {
      logEvent("store.read-failed", { id, error: String(err) });
      return null;
    }
  }

  private readFrom(source: MemorySource, id: string, roleId?: string): MemoryEntry | null {
    const visibility = memoryVisibility(roleId);
    const row = this.db.query(`SELECT * FROM ${source.schema}.memories WHERE id = ? AND scope IN ${source.scopes} AND ${visibility.sql}`)
      .get(id, ...visibility.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      ...withoutSearchText(row),
      tags: parseJsonArray(row.tags),
      source_sessions: parseJsonArray(row.source_sessions),
      access_count: Number(row.access_count),
    } as MemoryEntry;
  }

  /**
   * Update an existing memory entry. Only the provided fields are changed.
   * Automatically sets `updated_at` to the current time.
   * Merges source sessions so provenance survives later updates.
   */
  update(id: string, fields: Partial<MemoryEntry>, roleId?: string): boolean {
    for (const source of this.sources(roleId)) {
      const updated = this.db.transaction(() => {
        const existing = this.readFrom(source, id, roleId);
        return existing ? this.updateEntry(source, existing, fields) : undefined;
      }, "immediate")();
      if (updated !== undefined) return updated;
    }
    return false;
  }

  private updateEntry(source: MemorySource, existing: MemoryEntry, fields: Partial<MemoryEntry>): boolean {
    if ((fields.scope !== undefined && fields.scope !== existing.scope) ||
        (fields.role_id !== undefined && fields.role_id !== existing.role_id)) return false;
    const now = new Date().toISOString();
    const sets: string[] = [];
    const params: unknown[] = [];

    const fieldMap: Array<[keyof MemoryEntry, string]> = [
      ["category", "category"],
      ["title", "title"],
      ["content", "content"],
      ["relevance", "relevance"],
      ["session_id", "session_id"],
    ];

    for (const [key, col] of fieldMap) {
      if (fields[key] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(fields[key]);
      }
    }

    if (fields.tags !== undefined) {
      sets.push("tags = ?");
      params.push(JSON.stringify(fields.tags));
    }

    if (fields.source_sessions !== undefined) {
      sets.push("source_sessions = ?");
      params.push(JSON.stringify([...new Set([...existing.source_sessions, ...fields.source_sessions])]));
    }

    if (fields.title !== undefined || fields.content !== undefined || fields.tags !== undefined) {
      sets.push("search_text = ?");
      params.push(memorySearchText({
        title: fields.title ?? existing.title,
        content: fields.content ?? existing.content,
        tags: fields.tags ?? existing.tags,
      }));
    }

    sets.push("updated_at = ?");
    params.push(now);

    const sql = `UPDATE ${source.schema}.memories SET ${sets.join(", ")} WHERE id = ?`;
    params.push(existing.id);
    this.db.run(sql, ...params);
    return true;
  }

  /**
   * Delete a memory entry by ID. The AFTER DELETE trigger cleans up the FTS index.
   */
  delete(id: string, roleId?: string): void {
    const visibility = memoryVisibility(roleId);
    for (const source of this.sources(roleId)) {
      const removed = this.db.query(`DELETE FROM ${source.schema}.memories
        WHERE id = ? AND scope IN ${source.scopes} AND ${visibility.sql} RETURNING id`).get(id, ...visibility.params);
      if (removed) return;
    }
  }

  // ── Query ───────────────────────────────────────────────────────────────

  /**
   * List memory summaries with optional filters.
   * Includes identity and provenance, but not memory content.
   */
  list(options?: MemoryListOptions): MemoryListSummary[] {
    const visibility = memoryVisibility(options?.roleId);
    const conditions: string[] = [visibility.sql];
    const params: unknown[] = [...visibility.params];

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
      default:
        orderClause = "ORDER BY updated_at DESC";
        break;
    }

    // Limit
    const limit = options?.limit ?? 20;

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sources = [...this.sources(options?.roleId, options?.scope)];
    if (sources.length === 0) return [];
    const sql = `SELECT id, title, category, relevance, updated_at, scope, role_id, source_sessions FROM (${memoryRows(sources)}) ${where} ${orderClause}, id LIMIT ? OFFSET ?`;

    params.push(limit, options?.offset ?? 0);

    try {
      const rows = this.db.query(sql).all(...params) as Record<string, unknown>[];
      return rows.map(row => ({ ...row, source_sessions: parseJsonArray(row.source_sessions) })) as MemoryListSummary[];
    } catch (err) {
      log.warn("memory list query failed", { error: String(err) });
      return [];
    }
  }

  /**
   * Full-text search across memories using FTS5 MATCH.
   * Returns full MemoryEntry[] ranked by relevance.
   * Supports optional scope and category filtering.
   */
  search(options: MemorySearchOptions): MemoryEntry[] {
    return searchMemories(this.db, [...this.sources(options.roleId, options.scope)], options);
  }

  /**
   * Update the accessed_at timestamp and increment access_count for a memory.
   * Called when a memory is recalled via search or direct read.
   */
  touch(id: string, roleId?: string): void {
    const now = new Date().toISOString();
    const visibility = memoryVisibility(roleId);
    for (const source of this.sources(roleId)) {
      const touched = this.db.query(`UPDATE ${source.schema}.memories SET accessed_at = ?, access_count = access_count + 1
        WHERE id = ? AND scope IN ${source.scopes} AND ${visibility.sql} RETURNING id`).get(now, id, ...visibility.params);
      if (touched) return;
    }
  }

  // ── Stats ───────────────────────────────────────────────────────────────

  /**
   * Return aggregated statistics about the memory store.
   */
  stats(roleId?: string): {
    total: number;
    byScope: Record<string, number>;
    byCategory: Record<string, number>;
    byRelevance: Record<string, number>;
  } {
    try {
      const sources = [...this.sources(roleId)];
      if (sources.length === 0) return { total: 0, byScope: {}, byCategory: {}, byRelevance: {} };
      const visibility = memoryVisibility(roleId);
      const table = `FROM (${memoryRows(sources)}) WHERE ${visibility.sql}`;
      const { count: total } = this.db.query(`SELECT COUNT(*) AS count ${table}`).get(...visibility.params) as { count: number };
      const byScope = this.db.query(`SELECT scope, COUNT(*) AS count ${table} GROUP BY scope`).all(...visibility.params) as Record<string, unknown>[];
      const byCategory = this.db.query(`SELECT category, COUNT(*) AS count ${table} GROUP BY category`).all(...visibility.params) as Record<string, unknown>[];
      const byRelevance = this.db.query(`SELECT relevance, COUNT(*) AS count ${table} GROUP BY relevance`).all(...visibility.params) as Record<string, unknown>[];
      return {
        total,
        byScope: toRecord(byScope, "scope"),
        byCategory: toRecord(byCategory, "category"),
        byRelevance: toRecord(byRelevance, "relevance"),
      };
    } catch (err) {
      log.warn("memory stats query failed", { error: String(err) });
      return { total: 0, byScope: {}, byCategory: {}, byRelevance: {} };
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Close the database connection. Call when the store is no longer needed.
   */
  close(): void {
    try {
      this.closed = true;
      this.db.close();
    } catch (err) {
      log.warn("memory store close error", { error: String(err) });
    }
  }
}

function memoryRows(sources: MemorySource[]): string {
  return sources.map(source => `SELECT * FROM ${source.schema}.memories WHERE scope IN ${source.scopes}`).join(" UNION ALL ");
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Copy a raw row without the derived `search_text` index column, so the
 * internal index text never leaks onto a MemoryEntry.
 */
function withoutSearchText(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.search_text;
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

/**
 * Convert an array of { key, count } objects to a Record<string, number>.
 */
function toRecord(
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
function relevanceLevels(minRelevance: string): string[] {
  const order = ["high", "medium", "low"];
  const idx = order.indexOf(minRelevance);
  if (idx === -1) return [];
  return order.slice(0, idx + 1);
}
