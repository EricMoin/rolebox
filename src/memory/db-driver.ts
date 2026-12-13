import { createRequire } from "node:module";

/** How a database file is opened. */
export interface DatabaseOpenOptions {
  /**
   * Open the file READ-ONLY.
   *
   * The connection then refuses every write at the SQLite layer, which is what
   * makes a read-only consumer (the graph drain audit) read-only BY
   * CONSTRUCTION rather than by convention. Defaults to `false` — the
   * existing read/write open is byte-for-byte unchanged.
   */
  readonly readonly?: boolean;
}

/** Thin abstraction over a single prepared statement. */
export interface StatementDriver {
  get(...params: unknown[]): unknown | undefined;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): void;
}

/** Thin abstraction over an SQLite database connection. */
export interface DatabaseDriver {
  exec(sql: string): void;
  run(sql: string, ...params: unknown[]): void;
  query(sql: string): StatementDriver;
  transaction<R>(fn: () => R, mode?: "immediate"): () => R;
  close(): void;
}

/** The `node:sqlite` surface this driver uses. */
interface NodeSqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface NodeSqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): NodeSqliteStatement;
  close(): unknown;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => NodeSqliteDatabase;
}

let nodeSqlite: NodeSqliteModule | undefined;

function loadNodeSqlite(): NodeSqliteModule {
  nodeSqlite ??= createRequire(import.meta.url)("node:sqlite") as NodeSqliteModule;
  return nodeSqlite;
}

/** Maximum prepared statements retained per connection before oldest-first eviction. */
const MAX_PREPARED_STATEMENTS = 256;

/**
 * Async compatibility wrapper over {@link createDatabaseSync} for callers that
 * await connection setup; opening itself is synchronous.
 */
export async function createDatabase(
  path: string,
  options: DatabaseOpenOptions = {},
): Promise<DatabaseDriver> {
  return createDatabaseSync(path, options);
}

/** Synchronous entry for host capabilities constructed during setup. */
export function createDatabaseSync(
  path: string,
  options: DatabaseOpenOptions = {},
): DatabaseDriver {
  const { DatabaseSync } = loadNodeSqlite();
  const db =
    options.readonly === true
      ? new DatabaseSync(path, { readOnly: true })
      : new DatabaseSync(path);
  const statements = new Map<string, NodeSqliteStatement>();
  const statement = (sql: string): NodeSqliteStatement => {
    let prepared = statements.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      // Bound the cache for long-lived connections that generate dynamic SQL
      // (for example varying IN-list placeholder counts).
      if (statements.size >= MAX_PREPARED_STATEMENTS) {
        const oldest = statements.keys().next().value;
        if (oldest !== undefined) statements.delete(oldest);
      }
      statements.set(sql, prepared);
    }
    return prepared;
  };
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    run(sql: string, ...params: unknown[]): void {
      statement(sql).run(...params);
    },
    query(sql: string): StatementDriver {
      const stmt = statement(sql);
      return {
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params),
        run: (...params: unknown[]) => {
          stmt.run(...params);
        },
      };
    },
    transaction<R>(fn: () => R, mode?: "immediate"): () => R {
      return () => {
        db.exec(mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN");
        let result: R;
        try {
          result = fn();
        } catch (error) {
          // A failing ROLLBACK must not mask the original failure that caused it.
          try {
            db.exec("ROLLBACK");
          } catch {
            // Preserve the original error below.
          }
          throw error;
        }
        try {
          db.exec("COMMIT");
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Preserve the commit failure below.
          }
          throw error;
        }
        return result;
      };
    },
    close(): void {
      statements.clear();
      db.close();
    },
  };
}
