import { existsSync, openSync, readdirSync, readSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { storeIdentityPath, verifyStoreIdentity } from "./identity.ts";

import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStoreFormatError } from "./errors.ts";
import { malformedRow } from "./row-readers.ts";
import {
  GRAPH_STORE_COLUMNS,
  GRAPH_STORE_FORMAT_VERSION,
  GRAPH_STORE_TABLES,
  RETIRED_AUTHORITY_FILES,
  RETIRED_AUTHORITY_PREFIX,
  RETIRED_AUTHORITY_SUFFIX,
  SCHEMA_STATEMENTS,
  graphStoreFilePath,
  type GraphStoreColumn,
} from "./schema.ts";

// ── Directory inspection ────────────────────────────────────────────────────

/**
 * What the authoritative path holds, decided WITHOUT opening a connection.
 *
 * Only an unbound, absent store can be initialized. A missing bound database
 * or retired authority blocks recovery; a present file must pass verification.
 */
export type StoreDirectoryReading =
  | { readonly kind: "missing-bound-store"; readonly filePath: string }
  /**
   * The authoritative file exists. `empty` is true for a ZERO-BYTE file, which
   * is refused BEFORE any connection exists: opening a zero-byte path with
   * SQLite writes a fresh database header into it, which would turn "the
   * authoritative file is damaged" into "the store was initialized".
   */
  | { readonly kind: "store"; readonly filePath: string; readonly empty: boolean }
  /** Nothing authoritative and nothing retired: a genuinely absent store. */
  | { readonly kind: "absent"; readonly filePath: string }
  /** No authoritative file, but a NON-EMPTY retired authority is present. */
  | {
    readonly kind: "retired";
    readonly filePath: string;
    readonly files: readonly string[];
  };

/** Whether one directory entry exists and holds bytes (checked defensively). */
function isNonEmptyEntry(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 0;
  } catch {
    // A file that cannot be stat'ed is not evidence of records; the gate
    // reports the store it was actually asked to open.
    return false;
  }
}

/**
 * The non-empty retired per-graph containers (`engine-*.json`) under one
 * directory, sorted by name.
 *
 * The retired v2 layout wrote one such file per graph; this build has no decoder
 * for them. A missing/unreadable directory or a path that cannot be stat'ed is
 * not evidence of records, so it is omitted rather than reported.
 */
export function retiredEngineStateFiles(directory: string): readonly string[] {
  let names: string[];
  try {
    names = readdirSync(directory, { encoding: "utf-8" });
  } catch {
    return [];
  }
  return names.sort().filter((name) =>
    name.startsWith(RETIRED_AUTHORITY_PREFIX) &&
    name.endsWith(RETIRED_AUTHORITY_SUFFIX) &&
    isNonEmptyEntry(join(directory, name))
  );
}

/** Classify the workspace's store directory without creating or changing it. */
export function readStoreDirectory(root: string): StoreDirectoryReading {
  const filePath = graphStoreFilePath(root);
  if (existsSync(filePath)) {
    let empty = false;
    try {
      empty = statSync(filePath).size === 0;
    } catch {
      // A file that exists but cannot be stat'ed is not "empty"; the open
      // below reports what it actually is.
    }
    return { kind: "store", filePath, empty };
  }
  if (existsSync(storeIdentityPath(filePath))) return { kind: "missing-bound-store", filePath };
  const retired: string[] = [];
  for (const name of RETIRED_AUTHORITY_FILES) {
    if (isNonEmptyEntry(join(root, name))) retired.push(name);
  }
  // The retired per-graph containers are consulted only when the authoritative
  // file is absent.
  retired.push(...retiredEngineStateFiles(root));
  if (retired.length === 0) return { kind: "absent", filePath };
  return { kind: "retired", filePath, files: Object.freeze(retired.sort()) };
}

/**
 * The refusal a ZERO-BYTE authoritative file produces: it is a damaged store,
 * never an absent one, and never a new run. Opening it with SQLite would write
 * a fresh database header over it, so the caller must refuse before the open.
 */
export function emptyStoreRefusal(filePath: string): GraphStoreFormatError {
  return new GraphStoreFormatError(
    "foreign-store",
    filePath,
    "graph-store: " +
    filePath +
    " exists and is ZERO BYTES — it is a damaged authoritative store, not an " +
    "absent one, and this build neither initializes over it nor treats the " +
    "graph as new",
    undefined,
    GRAPH_STORE_FORMAT_VERSION,
  );
}

/**
 * The refusal a retired authority produces: this build does not convert it, and
 * it must not be read as "no records" either.
 */
export function retiredAuthorityRefusal(
  reading: Extract<StoreDirectoryReading, { kind: "retired" }>,
): GraphStoreFormatError {
  return new GraphStoreFormatError(
    // An OLDER layout this build registers no migration for — the same problem
    // the load path reports as `unsupported`, so the refusal a write open
    // throws and the verdict a load answers say the same thing.
    "older-format",
    reading.filePath,
    "graph-store: " +
    reading.filePath +
    " does not exist, but this root still holds " +
    reading.files.join(", ") +
    " — a retired authority this build neither reads nor converts. It is NOT " +
    "treated as an empty store: the execution bindings it carries are what " +
    "keep a recovery from creating a second execution for one effect, so the " +
    "records must be inventoried and archived before a new store is " +
    "initialized here",
    reading.files,
    GRAPH_STORE_FORMAT_VERSION,
  );
}

// ── Schema creation ─────────────────────────────────────────────────────────

/**
 * Create every table and the version row in ONE transaction.
 *
 * The file opener claims the identity marker before entering this transaction.
 * Interrupted initialization leaves that marker in place and blocks recovery.
 */
export function initializeStore(db: DatabaseDriver, filePath: string, storeId: string = randomUUID()): void {
  try {
    const create = db.transaction(() => {
      for (const statement of SCHEMA_STATEMENTS) db.exec(statement);
      db.run(
        `INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.meta} (id, format_version, store_id) VALUES (1, ?, ?)`,
        GRAPH_STORE_FORMAT_VERSION,
        storeId,
      );
    });
    create();
  } catch (error) {
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " could not be initialized as this build's graph store (" +
      errorText(error) +
      ")",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
}

// ── Schema verification ─────────────────────────────────────────────────────

/**
 * Verify a non-empty existing file — version, tables, columns — or refuse it.
 *
 * The version discriminator is read before checking this format's columns. A file
 * whose version says "newer" is refused as NEWER even when its own layout
 * renames or drops the tables this build knows.
 */
export function verifyStore(db: DatabaseDriver, filePath: string): void {
  const tables = inspectTables(db, filePath);
  if (!tables.includes(GRAPH_STORE_TABLES.meta)) {
    throw new GraphStoreFormatError(
      "foreign-store",
      filePath,
      "graph-store: " +
      filePath +
      " is not this build's graph store — it holds " +
      (tables.length === 0 ? "no tables" : tables.join(", ")) +
      " and no " +
      GRAPH_STORE_TABLES.meta +
      " table, and refusing is the only honest answer to a file whose contents " +
      "this build cannot name",
      tables,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  requireFormatVersion(db, filePath);
  requireTableShape(db, "meta", filePath);
  for (const table of TABLE_ORDER) {
    if (table === "meta") continue;
    if (!tables.includes(GRAPH_STORE_TABLES[table])) {
      throw new GraphStoreFormatError(
        "incomplete-store",
        filePath,
        "graph-store: " +
        filePath +
        " carries " +
        GRAPH_STORE_TABLES.meta +
        " but is missing " +
        GRAPH_STORE_TABLES[table] +
        " — refusing to recreate a store that is not intact",
        GRAPH_STORE_TABLES[table],
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    requireTableShape(db, table, filePath);
  }
  verifyStoreIdentity(db, filePath);
}

/**
 * Every table role this format owns, in gate order.
 *
 * Spelled as a typed list rather than an `Object.keys` cast so the gate's order
 * is explicit and every entry is checked against the table vocabulary.
 */
const TABLE_ORDER = Object.freeze([
  "meta",
  "receipts",
  "acceptedEvents",
  "pendingEffects",
  "graphState",
  "acceptedResults",
  "definitions",
  "executions",
  "credentials",
  "executionObservations",
  "workerChannels",
  "origins",
  "runs",
  "controlDecisions",
  "runReexecutions",
  "approvalRequests",
  "budgetReservations",
] as const satisfies readonly (keyof typeof GRAPH_STORE_TABLES)[]);

/** The user tables a SQLite file holds, sorted; a foreign file fails here. */
export function inspectTables(db: DatabaseDriver, filePath: string): string[] {
  let rows: unknown[];
  try {
    rows = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
  } catch (error) {
    throw new GraphStoreFormatError(
      "foreign-store",
      filePath,
      "graph-store: " +
      filePath +
      " could not be read as a graph store (" +
      errorText(error) +
      ") — refusing to create a store over a file this build cannot recognize",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const names: string[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const name = (row as { readonly name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) names.push(name);
  }
  return names.sort();
}

/** One column a store declares, as `PRAGMA table_info` reports it. */
interface ObservedColumn {
  readonly name: string;
  readonly affinity: "text" | "integer" | "numeric" | "other";
  readonly primaryKey: number;
  readonly notNull: boolean;
}

/**
 * SQLite's own type-affinity rule, narrowed to the classes this format writes.
 *
 * The gate compares AFFINITY rather than the spelled type because affinity is
 * what SQLite itself applies when it stores or converts a value: `TEXT` and
 * `VARCHAR` describe the same column here, `REAL` and `DOUBLE` the same
 * numeric one, `BLOB` where this format writes `TEXT` is a reshape, and
 * anything else is `other` and refused.
 *
 * `numeric` was added with the budget rows, whose cost columns are REAL: a
 * monetary amount cannot be stored in an INTEGER column without truncating the
 * fraction an overrun is reported in, and refusing the class the format itself
 * writes would make the budget table unopenable by its own gate.
 */
function affinityOf(declaredType: string): ObservedColumn["affinity"] {
  const type = declaredType.toUpperCase();
  if (type.includes("INT")) return "integer";
  if (type.includes("CHAR") || type.includes("CLOB") || type.includes("TEXT")) {
    return "text";
  }
  if (
    type.includes("REAL") ||
    type.includes("FLOA") ||
    type.includes("DOUB") ||
    type.includes("NUMERIC") ||
    type.includes("DECIMAL")
  ) {
    return "numeric";
  }
  return "other";
}

/**
 * The columns one table declares, or a typed refusal.
 *
 * A table named like a store table but holding columns this build cannot read
 * is not thereby foreign — it is refused with the same `incomplete-store`
 * problem as any other half-shaped store, BEFORE a row is touched.
 */
function inspectColumns(
  db: DatabaseDriver,
  table: keyof typeof GRAPH_STORE_TABLES,
  filePath: string,
): ObservedColumn[] {
  const name = GRAPH_STORE_TABLES[table];
  let rows: unknown[];
  try {
    rows = db.query(`PRAGMA table_info(${name})`).all();
  } catch (error) {
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " carries " +
      name +
      ", but its columns could not be read (" +
      errorText(error) +
      ") — refusing to open a store whose layout this build cannot know",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const columns: ObservedColumn[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw malformedRow(filePath, name, "the driver answered a non-row");
    }
    const entry = row as Record<string, unknown>;
    const columnName = entry["name"];
    const declaredType = entry["type"];
    if (
      typeof columnName !== "string" ||
      columnName.length === 0 ||
      typeof declaredType !== "string"
    ) {
      throw new GraphStoreFormatError(
        "incomplete-store",
        filePath,
        "graph-store: " +
        filePath +
        " carries " +
        name +
        ", but a column description of it is unreadable — refusing to open a store whose layout this build cannot know",
        undefined,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    const rawPrimaryKey = entry["pk"];
    const rawNotNull = entry["notnull"];
    columns.push({
      name: columnName,
      affinity: affinityOf(declaredType),
      primaryKey: typeof rawPrimaryKey === "number" ? rawPrimaryKey : 0,
      notNull: rawNotNull === 1 || rawNotNull === true,
    });
  }
  return columns;
}

/** Normalize whitespace and the optional `IF NOT EXISTS` marker for DDL comparison. */
function normalizeTableDeclaration(sql: string): string {
  return sql
    .replace(/^CREATE TABLE IF NOT EXISTS /, "CREATE TABLE ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;\s*$/, "");
}

/** The CREATE TABLE declaration this format generates for one table role. */
function expectedTableDeclaration(table: keyof typeof GRAPH_STORE_TABLES): string {
  const name = GRAPH_STORE_TABLES[table];
  const marker = "CREATE TABLE IF NOT EXISTS " + name + " (";
  const statement = SCHEMA_STATEMENTS.find((entry) => entry.startsWith(marker));
  if (statement === undefined) {
    // An internal catalog invariant, not a property of the store being read.
    throw new Error("graph-store: the schema catalog has no declaration for " + name);
  }
  return normalizeTableDeclaration(statement);
}

/** Read one table's stored declaration from `sqlite_master`, or refuse unreadable text. */
function readTableDeclaration(
  db: DatabaseDriver,
  table: keyof typeof GRAPH_STORE_TABLES,
  filePath: string,
): string {
  const name = GRAPH_STORE_TABLES[table];
  let raw: unknown;
  try {
    raw = db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
  } catch (error) {
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " carries " +
      name +
      ", but its declaration could not be read (" +
      errorText(error) +
      ") — refusing to open a store whose constraints this build cannot know",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const row =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  const sql = row?.["sql"];
  if (typeof sql !== "string" || sql.length === 0) {
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " carries " +
      name +
      ", but its stored declaration is missing — refusing to open a store whose constraints this build cannot know",
      sql,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return normalizeTableDeclaration(sql);
}

/**
 * Refuse a store whose table is not the shape this format version writes.
 *
 * Table NAMES are not identity: a store can carry a `ledger_receipts` with a
 * renamed or dropped column, a retyped timestamp, a dropped CHECK/UNIQUE or a
 * key that enforces nothing, and the first statement against it would then fail
 * with a raw driver error — the very outcome the format gate exists to prevent.
 * Every column's name, affinity, NOT NULL declaration and PRIMARY KEY position is
 * compared against {@link GRAPH_STORE_COLUMNS}, and the table's stored CREATE
 * TABLE declaration is compared against the catalog-generated DDL; the whole
 * file is refused BEFORE any row is read.
 */
export function requireTableShape(
  db: DatabaseDriver,
  table: keyof typeof GRAPH_STORE_TABLES,
  filePath: string,
): void {
  const expected: readonly GraphStoreColumn[] = GRAPH_STORE_COLUMNS[table];
  const observed = inspectColumns(db, table, filePath);
  const problems: string[] = [];
  const byName = new Map(observed.map((column) => [column.name, column]));
  for (const column of expected) {
    const found = byName.get(column.name);
    if (found === undefined) {
      problems.push(`column ${column.name} is missing`);
      continue;
    }
    if (found.affinity !== column.affinity) {
      problems.push(
        `column ${column.name} is ${found.affinity} where this format writes ${column.affinity}`,
      );
    }
    if (found.notNull !== column.notNull) {
      problems.push(
        `column ${column.name} is ${found.notNull ? "declared NOT NULL" : "nullable"} where this format writes it ${column.notNull ? "NOT NULL" : "nullable"}`,
      );
    }
    if (found.primaryKey !== column.primaryKey) {
      problems.push(
        `column ${column.name} is ${found.primaryKey === 0 ? "outside the PRIMARY KEY" : `at PRIMARY KEY position ${found.primaryKey}`} where this format writes ${column.primaryKey === 0 ? "it outside the key" : `PRIMARY KEY position ${column.primaryKey}`}`,
      );
    }
  }
  for (const column of observed) {
    if (!expected.some((entry) => entry.name === column.name)) {
      problems.push(
        `column ${column.name} is not part of format ${GRAPH_STORE_FORMAT_VERSION}`,
      );
    }
  }
  const expectedDeclaration = expectedTableDeclaration(table);
  const observedDeclaration = readTableDeclaration(db, table, filePath);
  if (observedDeclaration !== expectedDeclaration) {
    // COLUMNS ARE ONLY HALF THE SHAPE. A table can keep every column name,
    // affinity, NOT NULL and key position while dropping a CHECK or a UNIQUE
    // clause — the constraints the rule model relies on as "unrepresentable"
    // facts. The stored CREATE TABLE text is compared against the declaration
    // generated from the schema catalog (modulo whitespace and `IF NOT
    // EXISTS`), so a missing/changed CHECK, UNIQUE, DEFAULT or key spelling is
    // refused before any row is touched.
    problems.push(
      "the table declaration does not carry the CHECK/UNIQUE/key/default clauses this format writes",
    );
  }
  if (problems.length === 0) return;
  throw new GraphStoreFormatError(
    "incomplete-store",
    filePath,
    "graph-store: " +
    filePath +
    " carries " +
    GRAPH_STORE_TABLES[table] +
    " in a shape format " +
    GRAPH_STORE_FORMAT_VERSION +
    " does not write (" +
    problems.join("; ") +
    ") — refusing to open a store whose layout this build cannot know",
    problems,
    GRAPH_STORE_FORMAT_VERSION,
  );
}

/**
 * Read and check the format-version row.
 *
 * A missing row, a value that is not a positive safe integer, or a version this
 * build does not write is refused here, before any other table is touched: the
 * store is left exactly as it was found. Newer and older are DIFFERENT
 * problems with the same answer — refuse, never downgrade and never widen.
 */
export function requireFormatVersion(db: DatabaseDriver, filePath: string): void {
  let raw: unknown;
  try {
    raw = db
      .query(`SELECT format_version FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`)
      .get();
  } catch (error) {
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " carries a " +
      GRAPH_STORE_TABLES.meta +
      " table whose version row cannot be read (" +
      errorText(error) +
      ") — refusing to open a store this build cannot identify",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  if (raw === undefined || raw === null) {
    throw new GraphStoreFormatError(
      "malformed-format",
      filePath,
      "graph-store: " +
      filePath +
      " carries no format-version row — a store without its format identity is refused, never recreated",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const row =
    typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  const found = row?.["format_version"];
  if (typeof found !== "number" || !Number.isSafeInteger(found) || found <= 0) {
    throw new GraphStoreFormatError(
      "malformed-format",
      filePath,
      "graph-store: " +
      filePath +
      " carries format_version " +
      JSON.stringify(found) +
      ", which is not a positive safe integer — this build writes " +
      String(GRAPH_STORE_FORMAT_VERSION),
      found,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  if (found > GRAPH_STORE_FORMAT_VERSION) {
    throw new GraphStoreFormatError(
      "newer-format",
      filePath,
      "graph-store: " +
      filePath +
      " was written with format " +
      String(found) +
      ", which is NEWER than the " +
      String(GRAPH_STORE_FORMAT_VERSION) +
      " this build writes — refusing to open a store whose layout this build cannot know",
      found,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  if (found < GRAPH_STORE_FORMAT_VERSION) {
    throw new GraphStoreFormatError(
      "older-format",
      filePath,
      "graph-store: " +
      filePath +
      " was written with format " +
      String(found) +
      ", and this build registers no migration to " +
      String(GRAPH_STORE_FORMAT_VERSION) +
      " — refusing to downgrade, widen or recreate the store",
      found,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
}

export { malformedRow } from "./row-readers.ts";

// ── Journal-mode inspection ─────────────────────────────────────────────────

/** SQLite's own file magic, the first 16 bytes of every database file. */
const SQLITE_MAGIC = "SQLite format 3\u0000";

/**
 * Is this file a SQLite database in WAL journal mode? Decided from the FILE
 * HEADER, before any connection exists.
 *
 * The header's bytes 18/19 are the "file format read version" and "write
 * version": 2 for a WAL database, 1 for a rollback-journal one, and the mode is
 * durable in the file. Reading 20 bytes cannot touch a side file, which is
 * exactly the point: opening a WAL database through SQLite — even read-only —
 * attaches to its `-shm` shared-memory file and rewrites it.
 *
 * A file that cannot be read, or does not carry the magic, is NOT this check's
 * problem: the open and the format gate report it with their own vocabulary.
 */
export function isWalStore(filePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return false;
  }
  try {
    const header = Buffer.alloc(20);
    const read = readSync(fd, header, 0, 20, 0);
    return (
      read === 20 &&
      header.subarray(0, 16).toString("latin1") === SQLITE_MAGIC &&
      (header[18] === 2 || header[19] === 2)
    );
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}
