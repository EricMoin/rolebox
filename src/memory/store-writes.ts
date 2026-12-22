import type { DatabaseDriver } from "./db-driver.ts";
import type { MemoryEntry } from "../types.ts";
import { memorySearchText } from "./normalize.ts";
import type { MemorySource } from "./search.ts";

type NewMemoryEntry = Omit<
  MemoryEntry,
  "id" | "created_at" | "updated_at" | "accessed_at" | "access_count"
>;

/** Insert one entry row into the attached source schema. */
export function insertMemoryRow(
  db: DatabaseDriver,
  source: MemorySource,
  entry: NewMemoryEntry,
  id: string,
  now: string,
): void {
  db.run(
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
}

/**
 * Normalize an imported ISO timestamp to canonical UTC so stored text ordering
 * and cleanup cutoffs compare instants rather than timezone-dependent strings.
 * Unparseable values are preserved for legacy/debug data.
 */
function canonicalTimestamp(timestamp: string): string {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : timestamp;
}

/**
 * Insert an imported entry with its original identity, timestamps and access
 * metadata. Accepted ISO timestamps are normalized to canonical UTC. Used by
 * administrative restore; normal writes keep generating fresh IDs and timestamps.
 */
export function insertImportedMemoryRow(
  db: DatabaseDriver,
  source: MemorySource,
  entry: MemoryEntry,
): void {
  db.run(
    `INSERT INTO ${source.schema}.memories (id, scope, role_id, category, title, content, tags, relevance, created_at, updated_at, accessed_at, access_count, session_id, source_sessions, search_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.id,
    entry.scope,
    entry.role_id,
    entry.category,
    entry.title,
    entry.content,
    JSON.stringify(entry.tags ?? []),
    entry.relevance,
    canonicalTimestamp(entry.created_at),
    canonicalTimestamp(entry.updated_at),
    entry.accessed_at === null ? null : canonicalTimestamp(entry.accessed_at),
    entry.access_count,
    entry.session_id,
    JSON.stringify(entry.source_sessions ?? []),
    memorySearchText({ title: entry.title, content: entry.content, tags: entry.tags }),
  );
}

export interface PreparedMemoryUpdate {
  readonly sql: string;
  readonly params: unknown[];
}

/**
 * Build the partial UPDATE statement for an existing entry.
 * Returns undefined when the update tries to change scope/role_id, which are
 * immutable identity columns.
 */
export function buildUpdateMemoryStatement(
  source: MemorySource,
  existing: MemoryEntry,
  fields: Partial<MemoryEntry>,
): PreparedMemoryUpdate | undefined {
  if ((fields.scope !== undefined && fields.scope !== existing.scope) ||
      (fields.role_id !== undefined && fields.role_id !== existing.role_id)) return undefined;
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
  return { sql, params };
}
