import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { createDatabaseSync, type DatabaseDriver } from "./db-driver.ts";
import {
  MemoryStoreError,
  isSqliteReadonlyError,
  sqliteErrno,
  wrapMemoryFailure,
} from "./errors.ts";
import { memoryDbPath, roleMemoryDbPath } from "../utils/state-paths.ts";
import { ensureMemorySchema, hasCurrentMemorySchema } from "./schema.ts";
import type { MemorySource } from "./search.ts";

export type SourceLocation = "project" | "roles";

interface AttachedSource {
  schema: SourceLocation;
  dev: bigint;
  ino: bigint;
  immutable: boolean;
}

/**
 * Connection and attachment lifecycle for a memory store.
 *
 * Opening is lazy per source database: a role-only write can run in a
 * read-only checkout, and reading an empty scope does not create a database in
 * either location. Existing databases with the current schema are attached
 * without taking a write transaction or changing the journal mode. When the
 * filesystem is read-only, the database is attached through SQLite's immutable
 * read-only URI as a fallback (only when no WAL sidecar is active).
 */
export class MemoryStoreConnection {
  private readonly db: DatabaseDriver;
  private readonly paths: Record<SourceLocation, string>;
  private readonly attached = new Map<string, AttachedSource>();
  private readonly readOnlySchemas = new Set<SourceLocation>();
  private closed = false;

  constructor(workspaceDir: string) {
    this.db = createDatabaseSync(":memory:");
    this.paths = { project: memoryDbPath(workspaceDir), roles: roleMemoryDbPath() };
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  get database(): DatabaseDriver {
    return this.db;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  isReadOnly(schema: SourceLocation): boolean {
    return this.readOnlySchemas.has(schema);
  }

  /** Attach on demand, or return undefined for a missing database when `create` is false. */
  source(location: SourceLocation, create: boolean): MemorySource | undefined {
    if (this.closed) {
      throw new MemoryStoreError("Memory database is closed", { code: "closed", operation: "open" });
    }
    const path = this.paths[location];
    const cached = this.attached.get(path);
    if (cached) return this.sourceFor(cached.schema, location);

    if (!create && !existsSync(path)) return undefined;

    let fresh = false;
    if (create) {
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        if (!existsSync(path)) {
          closeSync(openSync(path, "a", 0o600));
          fresh = true;
        } else {
          fresh = statSync(path).size === 0;
        }
      } catch (error) {
        throw wrapMemoryFailure("attach", "attach-failed", "Failed to create memory database", error);
      }
    }

    let dev: bigint;
    let ino: bigint;
    try {
      const stat = statSync(path, { bigint: true });
      dev = stat.dev;
      ino = stat.ino;
    } catch (error) {
      throw wrapMemoryFailure("attach", "attach-failed", "Failed to inspect memory database", error);
    }

    // The workspace may itself be the home directory (also via a symlink).
    const sameFile = [...this.attached.values()].find(candidate => candidate.dev === dev && candidate.ino === ino);
    if (sameFile) {
      this.attached.set(path, sameFile);
      return this.sourceFor(sameFile.schema, location);
    }

    if (fresh) {
      this.initializeDatabaseFile(path);
    }

    let attached = this.attachDatabase(location, path);
    let schemaCurrent: boolean;
    try {
      schemaCurrent = hasCurrentMemorySchema(this.db, location);
    } catch (error) {
      this.detachDatabase(location);
      throw wrapMemoryFailure("attach", "query-failed", "Failed to inspect memory database schema", error);
    }

    if (!schemaCurrent) {
      if (attached.immutable) {
        this.detachDatabase(location);
        throw new MemoryStoreError("Memory database schema requires migration but the database is read-only", {
          code: "schema-failed",
          operation: "attach",
        });
      }
      this.detachDatabase(location);
      this.initializeDatabaseFile(path);
      attached = this.attachDatabase(location, path);
      try {
        if (!hasCurrentMemorySchema(this.db, location)) {
          this.detachDatabase(location);
          throw new MemoryStoreError("Memory database schema is not current after initialization", {
            code: "schema-failed",
            operation: "attach",
          });
        }
      } catch (error) {
        if (error instanceof MemoryStoreError && error.code === "schema-failed") throw error;
        this.detachDatabase(location);
        throw wrapMemoryFailure("attach", "query-failed", "Failed to verify memory database schema", error);
      }
    }

    const entry: AttachedSource = { schema: location, dev, ino, immutable: attached.immutable };
    if (attached.immutable) this.readOnlySchemas.add(location);
    this.attached.set(path, entry);
    return this.sourceFor(entry.schema, location);
  }

  private sourceFor(schema: SourceLocation, location: SourceLocation): MemorySource {
    return {
      schema,
      scopes: location === "roles" ? "('role')" : "('workspace','workspace_role')",
    };
  }

  /** Attach normally; fall back to immutable read-only attach on read-only filesystems. */
  private attachDatabase(location: SourceLocation, path: string): { immutable: boolean } {
    let attachError: unknown;
    try {
      this.db.run(`ATTACH DATABASE ? AS ${location}`, path);
      return { immutable: false };
    } catch (error) {
      attachError = error;
      if (!isSqliteReadonlyError(error)) {
        throw wrapMemoryFailure("attach", "attach-failed", "Failed to attach memory database", error);
      }
    }
    if (!canUseImmutableFallback(path)) {
      throw new MemoryStoreError(
        "Memory database is read-only and has active WAL sidecar files",
        { code: "attach-failed", operation: "attach", cause: attachError },
      );
    }
    try {
      this.db.run(`ATTACH DATABASE ? AS ${location}`, immutableDatabaseUri(path));
      return { immutable: true };
    } catch (error) {
      throw wrapMemoryFailure("attach", "attach-failed", "Failed to attach read-only memory database", error);
    }
  }

  private detachDatabase(location: SourceLocation): void {
    try {
      this.db.exec(`DETACH DATABASE ${location}`);
    } catch {
      // Best effort: the connection is either about to fail or re-attach.
    }
  }

  /** Initialize a new or legacy database file on a short-lived connection. */
  private initializeDatabaseFile(path: string): void {
    let storage: DatabaseDriver | undefined;
    try {
      storage = createDatabaseSync(path);
    } catch (error) {
      throw wrapMemoryFailure("attach", "attach-failed", "Failed to open memory database for initialization", error);
    }
    try {
      storage.exec("PRAGMA busy_timeout = 5000");
      let journalMode: unknown;
      try {
        journalMode = (storage.query("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)?.journal_mode;
      } catch {
        journalMode = undefined;
      }
      if (typeof journalMode !== "string" || journalMode.toLowerCase() !== "wal") {
        try {
          storage.exec("PRAGMA journal_mode = WAL");
        } catch (error) {
          // Simultaneous first opens may race to switch the journal to WAL.
          // SQLite retains a valid journal, so schema setup can still proceed.
          if (sqliteErrno(error) !== 5) throw error;
        }
      }
      ensureMemorySchema(storage);
    } catch (error) {
      throw wrapMemoryFailure("schema", "schema-failed", "Failed to initialize memory database schema", error);
    } finally {
      try {
        storage.close();
      } catch {
        // Best effort close of the short-lived initialization connection.
      }
    }
  }

  /**
   * Close the underlying connection. The closed flag flips before the driver
   * call so a failing close still leaves the store permanently closed.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * `immutable=1` tells SQLite the file cannot change and ignores WAL content, so
 * it is only safe when no active WAL/SHM sidecar files exist.
 */
function canUseImmutableFallback(path: string): boolean {
  return !existsSync(`${path}-wal`) && !existsSync(`${path}-shm`);
}

function immutableDatabaseUri(path: string): string {
  return `${pathToFileURL(path).href}?immutable=1`;
}
