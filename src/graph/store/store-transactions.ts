import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import { createSubLogger } from "../../logger.ts";
import { GraphStoreFormatError, GraphStoreWriteError } from "./errors.ts";
import { verifyStore } from "./format.ts";
import { identityRefusal } from "./identity.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { asStoreRow, readStoreEpoch, readStoreText } from "./row-readers.ts";
import { fenceSharedConnection } from "./store-connection.ts";
import type {
  GraphStoreTransactionObserver,
  GraphStoreTx,
  SharedConnection,
  StoreOperations,
} from "./store-types.ts";

const DIRTY_GRAPHS = "rolebox_notification_dirty_graphs";
const NOTIFICATION_TABLES = [
  GRAPH_STORE_TABLES.definitions,
  GRAPH_STORE_TABLES.origins,
  GRAPH_STORE_TABLES.runs,
  GRAPH_STORE_TABLES.graphState,
  GRAPH_STORE_TABLES.acceptedEvents,
  GRAPH_STORE_TABLES.budgetReservations,
  GRAPH_STORE_TABLES.executions,
  GRAPH_STORE_TABLES.approvalRequests,
  GRAPH_STORE_TABLES.controlDecisions,
] as const;

function ensureDirtyGraphJournal(db: DatabaseDriver): void {
  // TEMP schema changes roll back too, including registration inside a transaction.
  if (db.query("SELECT 1 FROM sqlite_temp_master WHERE type = 'table' AND name = ?").get(DIRTY_GRAPHS) != null) return;
  db.exec(`CREATE TEMP TABLE ${DIRTY_GRAPHS} (graph_id TEXT PRIMARY KEY) WITHOUT ROWID`);
  for (const table of NOTIFICATION_TABLES) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
      db.exec(`CREATE TEMP TRIGGER rolebox_dirty_${table}_${operation}
        AFTER ${operation} ON main.${table} BEGIN
        ${rows.map(row => `INSERT INTO ${DIRTY_GRAPHS} VALUES (${row}.graph_id) ON CONFLICT(graph_id) DO NOTHING;`).join("\n")}
        END`);
    }
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
    const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
    db.exec(`CREATE TEMP TRIGGER rolebox_dirty_observations_${operation}
      AFTER ${operation} ON main.${GRAPH_STORE_TABLES.executionObservations} BEGIN
      ${rows.map(row => `INSERT INTO ${DIRTY_GRAPHS}
        SELECT graph_id FROM ${GRAPH_STORE_TABLES.executions} WHERE execution_id = ${row}.execution_id ON CONFLICT(graph_id) DO NOTHING;`).join("\n")}
      END`);
  }
}

/** Structured failure reporting for post-commit observer callbacks. */
const log = createSubLogger("graph:store");

/** Whether a value can be awaited (a transaction callback must not be). */
function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  if (!("then" in value)) return false;
  return typeof (value as { readonly then?: unknown }).then === "function";
}

/**
 * The connection's transaction domain: the ONE transaction boundary, the
 * dirty-graph observer journal, read-only snapshots and external data versions.
 */
export class StoreTransactions {
  private readonly connection: SharedConnection;
  private readonly connectionKey: string | undefined;
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;
  private verifiedReadVersion: string | undefined;

  constructor(
    connection: SharedConnection,
    connectionKey: string | undefined,
    db: DatabaseDriver,
    filePath: string,
    ops: StoreOperations,
  ) {
    this.connection = connection;
    this.connectionKey = connectionKey;
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /**
   * Run `fn` inside ONE transaction and return its result after COMMIT.
   *
   * The callback MUST be synchronous — a promise would run its writes outside
   * the transaction — and a nested call is REFUSED rather than silently
   * becoming a savepoint whose rollback scope differs.
   */
  transaction<R>(txView: GraphStoreTx, fn: (tx: GraphStoreTx) => R, mode?: "immediate"): R {
    this.ops.assertOpen("transaction");
    if (this.connection.depth > 0) {
      throw new GraphStoreWriteError(
        "nested-transaction",
        "graph-store: transaction is not re-entrant — the store boundary is ONE transaction, and a nested call is refused rather than silently becoming a savepoint whose rollback scope differs",
      );
    }
    return this.inTransaction(() => {
      const result = fn(txView);
      if (isThenable(result)) {
        throw new GraphStoreWriteError(
          "async-transaction",
          "graph-store: the transaction callback returned a promise — the transaction commits synchronously, so an async callback would run its writes OUTSIDE the atomic boundary; pass a synchronous callback",
        );
      }
      return result;
    }, mode);
  }

  /**
   * Read one committed revision on a retained read-only connection.
   * The revision is comparable only between calls on this store. Format changes
   * are verified before the callback, and failed reads invalidate that verification.
   */
  readOnlySnapshot<R>(read: (revision: string) => R): R {
    if (!this.connectionKey?.startsWith("ro\u0000")) {
      throw new GraphStoreWriteError("invalid-record", "graph-store: revision snapshots require a read-only connection");
    }
    let callbackFailed = false;
    try {
      const result = this.ops.transaction(() => {
        const identity = asStoreRow(
          this.db.query(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`).get(),
          this.filePath,
          GRAPH_STORE_TABLES.meta,
        );
        if (identity["store_id"] !== this.connection.bindingId) {
          throw identityRefusal(this.filePath, "the open database identity no longer matches its binding");
        }
        const row = asStoreRow(this.db.query("PRAGMA data_version").get(), this.filePath, "data_version");
        const dataVersion = readStoreEpoch(row, "data_version", this.filePath, "data_version");
        const fileStamp = this.ops.verifiedFileStamp("readOnlySnapshot");
        const previous = this.connection.readSnapshotStamp;
        // In-place restores can preserve SQLite's counter and leave its pager serving old pages.
        if (previous !== undefined && previous.fileStamp !== fileStamp && previous.dataVersion === dataVersion) {
          throw identityRefusal(this.filePath, "the database file changed without a SQLite revision change");
        }
        const revision = `${dataVersion}:${fileStamp}`;
        if (this.verifiedReadVersion !== revision) verifyStore(this.db, this.filePath);
        let value: R;
        try {
          value = read(revision);
        } catch (error) {
          // The caller's own read failed; the connection was not found tampered.
          callbackFailed = true;
          throw error;
        }
        if (this.ops.verifiedFileStamp("readOnlySnapshot") !== fileStamp) {
          throw identityRefusal(this.filePath, "the database file changed during its read snapshot");
        }
        this.verifiedReadVersion = revision;
        this.connection.readSnapshotStamp = { fileStamp, dataVersion };
        return value;
      });
      this.ops.assertOpen("readOnlySnapshot");
      return result;
    } catch (error) {
      this.verifiedReadVersion = undefined;
      // Only an integrity failure fences the SHARED connection and detaches its
      // registry entry; a callback error, closed handle or refused nested call
      // rolled back normally and must leave every other handle's connection intact.
      if (!callbackFailed && error instanceof GraphStoreFormatError) {
        fenceSharedConnection(this.connection, this.connectionKey);
      }
      throw error;
    }
  }

  /**
   * Run `work` inside the OPEN transaction when there is one, and inside the
   * single transaction otherwise.
   */
  joinOrBegin<R>(work: () => R): R {
    this.ops.assertOpen("joinOrBegin");
    if (this.connection.depth > 0) return work();
    // BEGIN IMMEDIATE takes SQLite's RESERVED lock before the callback's first
    // read. A deferred transaction that reads and later writes must promote a
    // shared lock, which SQLite refuses immediately (without invoking
    // busy_timeout) while another process holds the write lock.
    return this.inTransaction(work, "immediate");
  }

  /**
   * Take the RESERVED write lock before a read on THIS transaction.
   *
   * A zero-row no-op UPDATE is a write statement (so it waits on busy_timeout
   * instead of failing a shared-to-reserved lock promotion), matches no row (so
   * it fires no trigger), and commits no change when a later read classifies the
   * operation as a no-op.
   */
  lockWrite(): void {
    this.db.run(`UPDATE ${GRAPH_STORE_TABLES.meta} SET id = id WHERE 0`);
  }

  /**
   * Wrap one synchronous callback in the driver's transaction.
   *
   * The depth lives on the CONNECTION, so a store object that borrowed the same
   * connection sees the open transaction and joins it instead of opening a
   * second one over the same file.
   */
  private inTransaction<R>(work: () => R, mode?: "immediate"): R {
    if ((this.connection.observers?.size ?? 0) > 0) ensureDirtyGraphJournal(this.db);
    this.connection.depth += 1;
    let committed = false;
    let observers: readonly GraphStoreTransactionObserver[] = [];
    try {
      const result = this.db.transaction(() => {
        const result = work();
        const currentObservers = this.connection.observers;
        if (currentObservers !== undefined && currentObservers.size > 0) {
          const graphIds = Object.freeze(this.db.query(`SELECT graph_id FROM ${DIRTY_GRAPHS} ORDER BY graph_id`).all()
            .map(value => readStoreText(asStoreRow(value, this.filePath, DIRTY_GRAPHS), "graph_id", this.filePath, DIRTY_GRAPHS)));
          if (graphIds.length > 0) {
            observers = [...currentObservers];
            for (const observer of observers) observer.beforeCommit(graphIds);
            for (const graphId of graphIds) this.db.run(`DELETE FROM ${DIRTY_GRAPHS} WHERE graph_id = ?`, graphId);
          }
        }
        return result;
      }, mode)();
      committed = true;
      return result;
    } finally {
      this.connection.depth -= 1;
      if (committed) {
        // THE TRANSACTION ALREADY COMMITTED. An observer failure must neither
        // replace the committed result nor skip the remaining observers; each
        // failure is contained and reported through the store's logger.
        for (const observer of observers) {
          try {
            observer.afterCommit();
          } catch (error) {
            log.error("graph store transaction observer afterCommit failed", {
              error: errorText(error),
            });
          }
        }
      }
    }
  }

  /** Observers share changed graph ids before commit; delivery must wait for afterCommit. */
  observeTransactions(observer: GraphStoreTransactionObserver): () => void {
    this.ops.assertOpen("observeTransactions");
    if (this.connectionKey?.startsWith("ro\0")) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: transaction observers require a writable graph store — a read-only handle cannot register one",
      );
    }
    ensureDirtyGraphJournal(this.db);
    const observers = this.connection.observers ??= new Set();
    observers.add(observer);
    return () => { observers.delete(observer); };
  }

  /** Compare only on this connection; commits through other connections advance it. */
  externalDataVersion(): number {
    this.ops.assertOpen("externalDataVersion");
    const row = asStoreRow(this.db.query("PRAGMA data_version").get(), this.filePath, "data_version");
    return readStoreEpoch(row, "data_version", this.filePath, "data_version");
  }
}
