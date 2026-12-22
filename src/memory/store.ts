import { randomUUID } from "node:crypto";
import { MemoryStoreError, wrapMemoryFailure } from "./errors.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent } from "../log/index.ts";
import type { MemoryEntry, MemorySummary } from "../types.ts";
import { MEMORY_SCOPES } from "./types.ts";
import { searchMemories, type MemorySearchOptions, type MemorySource } from "./search.ts";
import { memoryVisibility } from "./visibility.ts";
import { memoryEntryFromRow, parseJsonArray } from "./rows.ts";
import { MemoryStoreConnection, type SourceLocation } from "./store-connection.ts";
import {
  buildListQuery,
  buildStaleMemoryDelete,
  buildStaleMemoryQuery,
  memoryRowsSql,
  prepareListQuery,
  relevanceLevels,
  toCountRecord,
  type MemoryListOptions,
  type StaleMemoryCandidate,
} from "./store-queries.ts";
import { buildUpdateMemoryStatement, insertImportedMemoryRow, insertMemoryRow } from "./store-writes.ts";

export type { MemoryListOptions, StaleMemoryCandidate } from "./store-queries.ts";
export type { MemorySearchOptions } from "./search.ts";

/** Options for {@link MemoryStore.cleanupStaleMemories}. */
export interface StaleMemoryCleanupOptions {
  /** ISO cutoff: entries with no access before this instant are stale. */
  readonly cutoffIso: string;
  /** Minimum relevance to keep; defaults to "low" (all levels). */
  readonly minRelevance?: string;
  /** Select candidates without deleting them. */
  readonly dryRun?: boolean;
}

/** Result of a stale-memory cleanup pass. */
export interface StaleMemoryCleanupResult {
  readonly candidates: StaleMemoryCandidate[];
  /** Number of entries actually deleted (0 for a dry run). */
  readonly deleted: number;
}

const log = createSubLogger("memory:store");

/** Summary-read seam used by prompt/hook callers; the owning host closes the store. */
export type MemorySummaryStore = Pick<MemoryStore, "list">;

export interface MemoryListSummary extends MemorySummary {
  scope: string;
  role_id: string;
  source_sessions: string[];
}

export class MemoryStore {
  private readonly connection: MemoryStoreConnection;

  private constructor(workspaceDir: string) {
    this.connection = new MemoryStoreConnection(workspaceDir);
  }

  /** Async compatibility wrapper over {@link MemoryStore.open} for callers that await setup; it performs no I/O. */
  static async create(workspaceDir: string): Promise<MemoryStore> {
    return MemoryStore.open(workspaceDir);
  }

  /** Synchronous constructor for hosts/tools that open the store during setup. */
  static open(workspaceDir: string): MemoryStore {
    return new MemoryStore(workspaceDir);
  }

  private source(location: SourceLocation, create: boolean): MemorySource | undefined {
    return this.connection.source(location, create);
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

  private assertWritable(source: MemorySource, operation: string): void {
    if (this.connection.isReadOnly(source.schema)) {
      throw new MemoryStoreError("Memory database is read-only", { code: "readonly", operation });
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
    if (!MEMORY_SCOPES.some(scope => scope === entry.scope)) {
      throw new MemoryStoreError(`Unknown memory scope: ${entry.scope}`, {
        code: "invalid-argument",
        operation: "write",
      });
    }
    const id = randomUUID();
    const now = new Date().toISOString();

    const source = this.source(entry.scope === "role" ? "roles" : "project", true)!;
    this.assertWritable(source, "write");
    try {
      insertMemoryRow(this.connection.database, source, entry, id, now);
    } catch (error) {
      throw wrapMemoryFailure("write", "write-failed", "Failed to write memory entry", error);
    }
    return id;
  }

  /**
   * Restore a previously exported entry with its original identity, timestamps
   * and access metadata. Accepted ISO timestamps are normalized to canonical
   * UTC so list/export ordering and cleanup cutoffs compare instants. Normal
   * writes keep generating fresh IDs; this separate operation exists for
   * administrative export/import round trips. Fails when an entry with the
   * same ID already exists.
   */
  importEntry(entry: MemoryEntry): void {
    if (!MEMORY_SCOPES.some(scope => scope === entry.scope)) {
      throw new MemoryStoreError(`Unknown memory scope: ${entry.scope}`, {
        code: "invalid-argument",
        operation: "import",
      });
    }
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      throw new MemoryStoreError("Imported memory entry requires a non-empty id", {
        code: "invalid-argument",
        operation: "import",
      });
    }
    if (this.read(entry.id)) {
      throw new MemoryStoreError(`Memory entry already exists: ${entry.id}`, {
        code: "invalid-argument",
        operation: "import",
      });
    }
    const source = this.source(entry.scope === "role" ? "roles" : "project", true)!;
    this.assertWritable(source, "import");
    try {
      insertImportedMemoryRow(this.connection.database, source, entry);
    } catch (error) {
      throw wrapMemoryFailure("import", "write-failed", "Failed to import memory entry", error);
    }
  }

  /**
   * Read a memory entry by ID. Returns null if not found.
   * Parses `tags` and `source_sessions` from JSON strings to arrays.
   * Database failures throw {@link MemoryStoreError} rather than looking like
   * a missing ID.
   */
  read(id: string, roleId?: string): MemoryEntry | null {
    try {
      for (const source of this.sources(roleId)) {
        const entry = this.readFrom(source, id, roleId);
        if (entry) return entry;
      }
      return null;
    } catch (error) {
      logEvent("store.read-failed", { id, error: String(error) });
      throw wrapMemoryFailure("read", "query-failed", `Failed to read memory entry ${id}`, error);
    }
  }

  private readFrom(source: MemorySource, id: string, roleId?: string): MemoryEntry | null {
    const visibility = memoryVisibility(roleId);
    const row = this.connection.database
      .query(`SELECT * FROM ${source.schema}.memories WHERE id = ? AND scope IN ${source.scopes} AND ${visibility.sql}`)
      .get(id, ...visibility.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return memoryEntryFromRow(row);
  }

  /**
   * Update an existing memory entry. Only the provided fields are changed.
   * Automatically sets `updated_at` to the current time.
   * Merges source sessions so provenance survives later updates.
   */
  update(id: string, fields: Partial<MemoryEntry>, roleId?: string): boolean {
    for (const source of this.sources(roleId)) {
      let updated: boolean | undefined;
      try {
        updated = this.connection.database.transaction(() => {
          const existing = this.readFrom(source, id, roleId);
          if (!existing) return undefined;
          this.assertWritable(source, "update");
          return this.updateEntry(source, existing, fields);
        }, "immediate")();
      } catch (error) {
        throw wrapMemoryFailure("update", "write-failed", `Failed to update memory entry ${id}`, error);
      }
      if (updated !== undefined) return updated;
    }
    return false;
  }

  private updateEntry(source: MemorySource, existing: MemoryEntry, fields: Partial<MemoryEntry>): boolean {
    const prepared = buildUpdateMemoryStatement(source, existing, fields);
    if (prepared === undefined) return false;
    this.connection.database.run(prepared.sql, ...prepared.params);
    return true;
  }

  /**
   * Delete a memory entry by ID. The AFTER DELETE trigger cleans up the FTS index.
   */
  delete(id: string, roleId?: string): void {
    const visibility = memoryVisibility(roleId);
    try {
      for (const source of this.sources(roleId)) {
        const existing = this.readFrom(source, id, roleId);
        if (!existing) continue;
        this.assertWritable(source, "delete");
        this.connection.database.query(`DELETE FROM ${source.schema}.memories
          WHERE id = ? AND scope IN ${source.scopes} AND ${visibility.sql} RETURNING id`).get(id, ...visibility.params);
        return;
      }
    } catch (error) {
      throw wrapMemoryFailure("delete", "write-failed", `Failed to delete memory entry ${id}`, error);
    }
  }

  // ── Query ───────────────────────────────────────────────────────────────

  /**
   * List memory summaries with optional filters.
   * Includes identity and provenance, but not memory content.
   */
  list(options?: MemoryListOptions): MemoryListSummary[] {
    const query = prepareListQuery(options);
    const sources = [...this.sources(options?.roleId, options?.scope)];
    if (sources.length === 0) return [];
    const { sql, params } = buildListQuery(sources, query);

    try {
      const rows = this.connection.database.query(sql).all(...params) as Record<string, unknown>[];
      return rows.map(row => ({ ...row, source_sessions: parseJsonArray(row.source_sessions) })) as MemoryListSummary[];
    } catch (error) {
      log.warn("memory list query failed", { error: String(error) });
      throw wrapMemoryFailure("list", "query-failed", "Memory list query failed", error);
    }
  }

  /**
   * Full-text search across memories using FTS5 MATCH.
   * Returns full MemoryEntry[] ranked by relevance.
   * Supports optional scope and category filtering.
   */
  search(options: MemorySearchOptions): MemoryEntry[] {
    return searchMemories(this.connection.database, [...this.sources(options.roleId, options.scope)], options);
  }

  /**
   * Update accessed_at and increment access_count for a memory.
   * Called when a memory is recalled via search or direct read.
   */
  touch(id: string, roleId?: string): void {
    this.touchMany([id], roleId);
  }

  /**
   * Touch many memory IDs in one transaction and one UPDATE per attached
   * database instead of one write transaction per recalled entry.
   * Read-only attached databases are skipped: access bookkeeping must not turn
   * a successful read into a failure in a read-only checkout.
   */
  touchMany(ids: readonly string[], roleId?: string): void {
    const unique = [...new Set(ids)].filter(id => id.length > 0);
    if (unique.length === 0) return;
    const sources = [...this.sources(roleId)].filter(source => !this.connection.isReadOnly(source.schema));
    if (sources.length === 0) return;
    const now = new Date().toISOString();
    const visibility = memoryVisibility(roleId);
    const placeholders = unique.map(() => "?").join(", ");
    try {
      this.connection.database.transaction(() => {
        for (const source of sources) {
          this.connection.database.run(
            `UPDATE ${source.schema}.memories SET accessed_at = ?, access_count = access_count + 1
             WHERE id IN (${placeholders}) AND scope IN ${source.scopes} AND ${visibility.sql}`,
            now,
            ...unique,
            ...visibility.params,
          );
        }
      }, "immediate")();
    } catch (error) {
      throw wrapMemoryFailure("touch", "write-failed", "Failed to update memory access metadata", error);
    }
  }

  // ── Cleanup ─────────────────────────────────────────────────────────────

  /**
   * Find stale entries in the project's workspace scopes (`workspace`,
   * `workspace_role`) and, unless `dryRun` is set, delete them in one
   * transaction. Role-scoped entries in a shared database are never touched.
   */
  cleanupStaleMemories(options: StaleMemoryCleanupOptions): StaleMemoryCleanupResult {
    const source = this.source("project", false);
    if (!source) return { candidates: [], deleted: 0 };

    let candidates: StaleMemoryCandidate[];
    try {
      const minRelevance = options.minRelevance ?? "low";
      const allowedLevels = relevanceLevels(minRelevance);
      if (allowedLevels.length === 0) {
        throw new MemoryStoreError(`Unknown minimum relevance: ${minRelevance}`, {
          code: "invalid-argument",
          operation: "clean",
        });
      }
      const query = buildStaleMemoryQuery(source, options.cutoffIso);
      const rows = this.connection.database.query(query.sql).all(...query.params) as StaleMemoryCandidate[];
      candidates = rows.filter((entry) => allowedLevels.includes(entry.relevance));
    } catch (error) {
      log.warn("memory stale cleanup query failed", { error: String(error) });
      throw wrapMemoryFailure("clean", "query-failed", "Memory cleanup query failed", error);
    }

    if (options.dryRun === true || candidates.length === 0) {
      return { candidates, deleted: 0 };
    }

    try {
      this.assertWritable(source, "clean");
      const deleteSql = buildStaleMemoryDelete(source);
      const deleted = this.connection.database.transaction(() => {
        for (const candidate of candidates) {
          this.connection.database.run(deleteSql, candidate.id);
        }
        return candidates.length;
      }, "immediate")();
      return { candidates, deleted };
    } catch (error) {
      log.warn("memory stale cleanup delete failed", { error: String(error) });
      throw wrapMemoryFailure("clean", "write-failed", "Failed to clean stale memory entries", error);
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
    const sources = [...this.sources(roleId)];
    if (sources.length === 0) return { total: 0, byScope: {}, byCategory: {}, byRelevance: {} };
    try {
      const visibility = memoryVisibility(roleId);
      const table = `FROM (${memoryRowsSql(sources)}) WHERE ${visibility.sql}`;
      const { count: total } = this.connection.database.query(`SELECT COUNT(*) AS count ${table}`).get(...visibility.params) as { count: number };
      const byScope = this.connection.database.query(`SELECT scope, COUNT(*) AS count ${table} GROUP BY scope`).all(...visibility.params) as Record<string, unknown>[];
      const byCategory = this.connection.database.query(`SELECT category, COUNT(*) AS count ${table} GROUP BY category`).all(...visibility.params) as Record<string, unknown>[];
      const byRelevance = this.connection.database.query(`SELECT relevance, COUNT(*) AS count ${table} GROUP BY relevance`).all(...visibility.params) as Record<string, unknown>[];
      return {
        total,
        byScope: toCountRecord(byScope, "scope"),
        byCategory: toCountRecord(byCategory, "category"),
        byRelevance: toCountRecord(byRelevance, "relevance"),
      };
    } catch (error) {
      log.warn("memory stats query failed", { error: String(error) });
      throw wrapMemoryFailure("stats", "query-failed", "Memory stats query failed", error);
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Close the database connection. Call when the store is no longer needed.
   */
  close(): void {
    if (this.connection.isClosed) return;
    try {
      this.connection.close();
    } catch (err) {
      log.warn("memory store close error", { error: String(err) });
    }
  }
}
