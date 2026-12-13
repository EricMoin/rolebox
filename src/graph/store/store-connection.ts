import { mkdirSync, statSync } from "node:fs";

import {
  createDatabase,
  createDatabaseSync,
  type DatabaseDriver,
} from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStoreFormatError } from "./errors.ts";
import {
  emptyStoreRefusal,
  initializeStore,
  readStoreDirectory,
  retiredAuthorityRefusal,
  verifyStore,
} from "./format.ts";
import {
  identityRefusal,
  initializeStoreIdentity,
  readStoreIdentity,
  withStoreOpenLockAsync,
  withStoreOpenLockSync,
} from "./identity.ts";
import { asStoreRow, readStoreEpoch } from "./row-readers.ts";
import { GRAPH_STORE_FORMAT_VERSION, graphStoreFilePath } from "./schema.ts";
import { resolvePath } from "./store-rows.ts";
import type {
  BorrowedConnection,
  SharedConnection,
} from "./store-types.ts";

// ── Shared connection verification and registry ─────────────────────────────

/** The open connections of this process, by path and mode. */
const CONNECTIONS = new Map<string, SharedConnection>();

/**
 * Verify that the open connection still addresses the same file and identity
 * binding, and return the file-content stamp used by read-snapshot checks.
 */
export function verifyConnectionFile(
  connection: SharedConnection,
  filePath: string,
): string | undefined {
  if (filePath === ":memory:") return undefined;
  if (connection.readSnapshotFenced) {
    throw identityRefusal(filePath, "the open read-only database changed outside a verified SQLite commit; close existing handles before restoring");
  }
  let stamp: string;
  let contentStamp: string;
  try {
    const stat = statSync(filePath, { bigint: true });
    stamp = `${stat.dev}:${stat.ino}`;
    contentStamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    throw identityRefusal(filePath, "the open database file has disappeared");
  }
  if (connection.fileStamp !== undefined && connection.fileStamp !== stamp) {
    throw identityRefusal(filePath, "the open database file has been replaced; close existing handles before restoring");
  }
  const bindingId = readStoreIdentity(filePath);
  if (connection.bindingId !== undefined && connection.bindingId !== bindingId) {
    throw identityRefusal(filePath, "the open database identity binding has changed");
  }
  connection.fileStamp = stamp;
  connection.bindingId = bindingId;
  return contentStamp;
}

/**
 * Fence a shared read-only connection after an integrity failure and detach
 * its registry entry. Does NOT release the store's borrow.
 */
export function fenceSharedConnection(
  connection: SharedConnection,
  key: string | undefined,
): void {
  connection.readSnapshotFenced = true;
  if (key !== undefined && CONNECTIONS.get(key) === connection) CONNECTIONS.delete(key);
}

/**
 * Borrow the process's connection for `key`, opening one when it is the first.
 * The borrow is reference counted; {@link releaseSharedConnection} returns it.
 */
export function acquireSharedConnection(
  key: string,
  open: () => DatabaseDriver,
): SharedConnection {
  const existing = CONNECTIONS.get(key);
  if (existing !== undefined) {
    existing.refs += 1;
    return existing;
  }
  const connection: SharedConnection = { db: open(), refs: 1, depth: 0 };
  CONNECTIONS.set(key, connection);
  return connection;
}

export async function acquireSharedConnectionAsync(
  key: string,
  open: () => Promise<DatabaseDriver>,
): Promise<SharedConnection> {
  const existing = CONNECTIONS.get(key);
  if (existing !== undefined) {
    existing.refs += 1;
    return existing;
  }
  const db = await open();
  // A sync or async opener may have published the connection while we awaited the driver.
  const raced = CONNECTIONS.get(key);
  if (raced !== undefined) {
    db.close();
    raced.refs += 1;
    return raced;
  }
  const connection: SharedConnection = { db, refs: 1, depth: 0 };
  CONNECTIONS.set(key, connection);
  return connection;
}

/** Return one borrow; the LAST one closes the connection. */
export function releaseSharedConnection(
  connection: SharedConnection,
  key: string | undefined,
): void {
  if (key === undefined) {
    try {
      connection.db.close();
    } catch {
      // A release failure cannot replace the caller's own outcome.
    }
    return;
  }
  connection.refs -= 1;
  if (connection.refs > 0) return;
  if (CONNECTIONS.get(key) === connection) CONNECTIONS.delete(key);
  try {
    connection.db.close();
  } catch {
    // A release failure cannot replace the caller's own outcome.
  }
}

/** Borrow the process's read-only connection for one store file, synchronously. */
export function acquireReadOnlyConnection(filePath: string): BorrowedConnection {
  const key = "ro\u0000" + resolvePath(filePath);
  return {
    connection: acquireSharedConnection(key, () =>
      createDatabaseSync(filePath, { readonly: true }),
    ),
    key,
  };
}

/** Borrow the process's read-only connection for one store file, asynchronously. */
export async function acquireReadOnlyConnectionAsync(
  filePath: string,
): Promise<BorrowedConnection> {
  const key = "ro\u0000" + resolvePath(filePath);
  const connection = await acquireSharedConnectionAsync(key, () =>
    createDatabase(filePath, { readonly: true }),
  );
  return { connection, key };
}

// ── Store opening ───────────────────────────────────────────────────────────

/** The opened connection triple a GraphStore is constructed over. */
export interface OpenedStoreConnection {
  readonly connection: SharedConnection;
  readonly connectionKey: string | undefined;
  readonly filePath: string;
}

/**
 * Open (or initialize) the store inside `root` under the cross-process open
 * lock, SYNCHRONOUSLY. `create` runs while the lock is still held, matching the
 * original open path's lock scope through store construction.
 */
export function openStoreSync<T>(
  root: string,
  create: (opened: OpenedStoreConnection) => T,
): T {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const filePath = graphStoreFilePath(root);
  return withStoreOpenLockSync(root, filePath, () => openStoreAt(root, create));
}

/** Open (or initialize) the store inside `root` under the cross-process open lock, ASYNCHRONOUSLY. */
export async function openStoreAsync<T>(
  root: string,
  create: (opened: OpenedStoreConnection) => T,
): Promise<T> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const filePath = graphStoreFilePath(root);
  return withStoreOpenLockAsync(root, filePath, () => openStoreAt(root, create));
}

function openStoreAt<T>(
  root: string,
  create: (opened: OpenedStoreConnection) => T,
): T {
  const reading = readStoreDirectory(root);
  if (reading.kind === "retired") throw retiredAuthorityRefusal(reading);
  if (reading.kind === "missing-bound-store") {
    throw identityRefusal(reading.filePath, "the bound database is missing or initialization was interrupted");
  }
  const filePath = reading.filePath;
  // A ZERO-BYTE authoritative file is refused BEFORE the connection exists:
  // opening it with SQLite writes a fresh database header into it, which
  // would silently convert "damaged store" into "initialized store".
  if (reading.kind === "store" && reading.empty) {
    throw emptyStoreRefusal(filePath);
  }
  // A file that is already there is NEVER initialized, whatever it holds: the
  // gate below refuses a foreign or reshaped store.
  const initialize = reading.kind === "absent";
  const storeId = initialize ? initializeStoreIdentity(filePath) : undefined;
  const key = "rw\u0000" + resolvePath(filePath);
  const opened = openVerifiedConnection(
    acquireSharedConnection(key, () => createDatabaseSync(filePath)),
    key,
    filePath,
    initialize,
    storeId,
  );
  return create(opened);
}

/** The open-time gate, shared by every opener: verify, or create then verify. */
function openVerifiedConnection(
  connection: SharedConnection,
  connectionKey: string | undefined,
  filePath: string,
  initialize: boolean,
  storeId?: string,
): OpenedStoreConnection {
  const db = connection.db;
  try {
    // Two hosts may sweep and raise approvals in the same workspace. On a
    // loaded runner, a writer can hold or repeatedly reacquire SQLite's
    // single write lock beyond five seconds; wait for the committed turn.
    db.exec("PRAGMA busy_timeout = 20000");
    if (initialize) initializeStore(db, filePath, storeId);
    verifyStore(db, filePath);
    verifyConnectionFile(connection, filePath);
  } catch (error) {
    releaseSharedConnection(connection, connectionKey);
    if (error instanceof GraphStoreFormatError) throw error;
    throw new GraphStoreFormatError(
      "incomplete-store",
      filePath,
      "graph-store: " +
      filePath +
      " could not be opened as this build's graph store (" +
      errorText(error) +
      ") — refusing to treat a file this build cannot read as a new store",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return { connection, connectionKey, filePath };
}

/** Open a private in-memory store connection with the SAME schema. */
export function openMemoryStoreConnection(): OpenedStoreConnection {
  const connection: SharedConnection = {
    db: createDatabaseSync(":memory:"),
    refs: 1,
    depth: 0,
  };
  try {
    connection.db.exec("PRAGMA busy_timeout = 5000");
    initializeStore(connection.db, ":memory:");
    verifyStore(connection.db, ":memory:");
  } catch (error) {
    connection.db.close();
    if (error instanceof GraphStoreFormatError) throw error;
    throw new GraphStoreFormatError(
      "incomplete-store",
      ":memory:",
      "graph-store: the in-memory store could not be initialized (" +
      errorText(error) +
      ")",
      undefined,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return { connection, connectionKey: undefined, filePath: ":memory:" };
}

/**
 * Verify an ALREADY OPEN, READ-ONLY connection and its schema, fencing and
 * releasing the borrow on any refusal.
 */
export function verifyReadOnlyOpen(
  connection: SharedConnection,
  connectionKey: string,
  filePath: string,
): void {
  try {
    if (connection.fileStamp !== undefined) verifyConnectionFile(connection, filePath);
    connection.db.exec("PRAGMA busy_timeout = 5000");
    const verify = () => {
      verifyStore(connection.db, filePath);
      const version = asStoreRow(connection.db.query("PRAGMA data_version").get(), filePath, "data_version");
      const fileStamp = verifyConnectionFile(connection, filePath);
      connection.readSnapshotStamp ??= { fileStamp, dataVersion: readStoreEpoch(version, "data_version", filePath, "data_version") };
    };
    if (connection.depth > 0) verify();
    else connection.db.transaction(verify)();
  } catch (error) {
    // A refused read-only open must not leak the borrowed connection.
    fenceSharedConnection(connection, connectionKey);
    releaseSharedConnection(connection, connectionKey);
    throw error;
  }
}
