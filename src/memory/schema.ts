import type { DatabaseDriver } from "./db-driver.ts";
import { memorySearchText } from "./normalize.ts";
import { parseJsonArray } from "./rows.ts";

/** SQLite namespaces this module may inspect (never caller-controlled). */
type SchemaNamespace = "main" | "project" | "roles";

/** Column/full-text definition markers used to detect the pre-bigram schema. */
const CURRENT_FTS_MARKER = "search_text";
const TRIGGER_MARKERS: Readonly<Record<string, string>> = {
  memories_ai: "new.search_text",
  memories_ad: "old.search_text",
  memories_au: "new.search_text",
};
const REQUIRED_INDEXES = ["idx_scope_role", "idx_category", "idx_accessed", "idx_relevance"] as const;

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Row
    : undefined;
}

function rowsOf(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(asRow).filter((row): row is Row => row !== undefined) : [];
}

function tableColumnNames(db: DatabaseDriver, namespace: SchemaNamespace): string[] {
  return rowsOf(db.query(`PRAGMA ${namespace}.table_info(memories)`).all())
    .flatMap(row => typeof row.name === "string" ? [row.name] : []);
}

function ftsDefinition(db: DatabaseDriver, namespace: SchemaNamespace): string | undefined {
  const row = asRow(db
    .query(`SELECT sql FROM ${namespace}.sqlite_master WHERE type = 'table' AND name = 'memories_fts'`)
    .get());
  return typeof row?.sql === "string" ? row.sql : undefined;
}

function triggerDefinitions(db: DatabaseDriver, namespace: SchemaNamespace): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rowsOf(db
    .query(`SELECT name, sql FROM ${namespace}.sqlite_master WHERE type = 'trigger' AND name IN ('memories_ai', 'memories_ad', 'memories_au')`)
    .all())) {
    if (typeof row.name !== "string") continue;
    map.set(row.name, typeof row.sql === "string" ? row.sql : "");
  }
  return map;
}

/**
 * True when the namespace already contains the complete current schema
 * (memories columns, FTS table, sync triggers and indexes). Every query here is
 * read-only, so an attached read-only database can be verified without taking a
 * write transaction.
 */
export function hasCurrentMemorySchema(
  db: DatabaseDriver,
  namespace: SchemaNamespace = "main",
): boolean {
  if (!tableColumnNames(db, namespace).includes("search_text")) return false;

  const ftsSql = ftsDefinition(db, namespace);
  if (ftsSql === undefined || !ftsSql.includes(CURRENT_FTS_MARKER)) return false;

  const triggersByName = triggerDefinitions(db, namespace);
  for (const [name, marker] of Object.entries(TRIGGER_MARKERS)) {
    const sql = triggersByName.get(name);
    if (sql === undefined || !sql.includes(marker)) return false;
  }

  const indexNames = new Set(
    rowsOf(db
      .query(`SELECT name FROM ${namespace}.sqlite_master WHERE type = 'index' AND name IN ('idx_scope_role', 'idx_category', 'idx_accessed', 'idx_relevance')`)
      .all())
      .flatMap(row => typeof row.name === "string" ? [row.name] : []),
  );
  return REQUIRED_INDEXES.every(name => indexNames.has(name));
}

/**
 * Ensure the memory database schema exists.
 * Creates tables, FTS virtual table, triggers, and indexes for the memory store,
 * and migrates a pre-bigram database in place. A database that already has the
 * complete schema returns without taking a write lock. All creation is idempotent.
 */
export function ensureMemorySchema(db: DatabaseDriver): void {
  if (hasCurrentMemorySchema(db)) return;
  // Concurrent workspaces can open the same, still-empty role database.
  // Acquire the writer lock before deciding whether its FTS index needs repair.
  db.transaction(() => initializeSchema(db), "immediate")();
}

function initializeSchema(db: DatabaseDriver): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id              TEXT PRIMARY KEY,
      scope           TEXT NOT NULL,
      role_id         TEXT,
      category        TEXT,
      title           TEXT NOT NULL,
      content         TEXT NOT NULL,
      tags            TEXT,
      relevance       TEXT DEFAULT 'medium',
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      accessed_at     TEXT,
      access_count    INTEGER DEFAULT 0,
      session_id      TEXT,
      source_sessions TEXT,
      search_text     TEXT
    )
  `);

  // A pre-bigram database has no search_text column, indexes the raw
  // title/content/tags, and its triggers copy those columns. Detect any of the
  // three and rebuild the index in place without losing a row or a field.
  const ftsSql = ftsDefinition(db, "main");
  const triggerSql = triggerDefinitions(db, "main");
  if (needsMigration(db, ftsSql, triggerSql)) {
    migrate(db);
  } else {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        search_text,
        content='memories',
        content_rowid='rowid'
      )
    `);
    createTriggers(db);
    // Writes made while any sync trigger was missing may have left the index
    // out of date. Creating the trigger only brings future writes back in sync.
    if (ftsSql === undefined || Object.keys(TRIGGER_MARKERS).some(name => !triggerSql.has(name))) {
      db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_scope_role ON memories(scope, role_id)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_category ON memories(category)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_accessed ON memories(accessed_at)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_relevance ON memories(relevance)
  `);
}

/** True when the table, the FTS index or its triggers predate the bigram index. */
function needsMigration(
  db: DatabaseDriver,
  ftsSql: string | undefined,
  triggerSql: ReadonlyMap<string, string>,
): boolean {
  if (!tableColumnNames(db, "main").includes("search_text")) return true;

  if (ftsSql !== undefined && !ftsSql.includes(CURRENT_FTS_MARKER)) return true;

  for (const [name, marker] of Object.entries(TRIGGER_MARKERS)) {
    const sql = triggerSql.get(name);
    if (sql !== undefined && !sql.includes(marker)) return true;
  }
  return false;
}

/**
 * Rebuild the index for a pre-bigram database: drop the triggers and the FTS
 * table, add `search_text`, backfill every row through {@link memorySearchText},
 * then recreate the FTS table and triggers and rebuild the index from the
 * content table.
 */
function migrate(db: DatabaseDriver): void {
  dropTriggers(db);
  db.exec("DROP TABLE IF EXISTS memories_fts");

  if (!tableColumnNames(db, "main").includes("search_text")) {
    db.exec("ALTER TABLE memories ADD COLUMN search_text TEXT");
  }

  const rows = rowsOf(db.query("SELECT rowid, title, content, tags FROM memories").all());
  for (const row of rows) {
    const rowid = row.rowid;
    if (typeof rowid !== "number" && typeof rowid !== "bigint") continue;
    db.run(
      "UPDATE memories SET search_text = ? WHERE rowid = ?",
      memorySearchText({
        title: String(row.title ?? ""),
        content: String(row.content ?? ""),
        tags: parseJsonArray(row.tags, { stringsOnly: true }),
      }),
      rowid,
    );
  }

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      search_text,
      content='memories',
      content_rowid='rowid'
    )
  `);
  createTriggers(db);
  db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
}

/** Drop every FTS-sync trigger so a reindex cannot write a stale index. */
function dropTriggers(db: DatabaseDriver): void {
  db.exec("DROP TRIGGER IF EXISTS memories_ai");
  db.exec("DROP TRIGGER IF EXISTS memories_ad");
  db.exec("DROP TRIGGER IF EXISTS memories_au");
}

/** Create the INSERT/DELETE/UPDATE triggers that keep the FTS index in sync. */
function createTriggers(db: DatabaseDriver): void {
  // INSERT trigger — keeps FTS in sync
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, search_text)
      VALUES (new.rowid, new.search_text);
    END
  `);

  // DELETE trigger — removes entry from FTS
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, search_text)
      VALUES ('delete', old.rowid, old.search_text);
    END
  `);

  // UPDATE trigger — re-indexes in FTS
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, search_text)
      VALUES ('delete', old.rowid, old.search_text);
      INSERT INTO memories_fts(rowid, search_text)
      VALUES (new.rowid, new.search_text);
    END
  `);
}
