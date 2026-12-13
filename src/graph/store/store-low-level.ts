import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type { StoreOperations, PendingNotificationEffect, Row } from "./store-types.ts";
import { readChangedRowCount } from "./errors.ts";
import { asStoreRow, readStoreInteger, readStoreText } from "./row-readers.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";

/** The raw SQL surface and the typed accessors the raw bag used to serve. */
export class LowLevelAccess {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;

  constructor(db: DatabaseDriver, filePath: string, ops: StoreOperations) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /** Run one statement. */
  run(sql: string, ...params: unknown[]): void {
    this.ops.assertOpen("run");
    this.db.run(sql, ...params);
  }

  /** One row, or `undefined`. */
  get(sql: string, ...params: unknown[]): Row | undefined {
    this.ops.assertOpen("get");
    const row = this.db.query(sql).get(...params);
    return typeof row === "object" && row !== null && !Array.isArray(row)
      ? (row as Row)
      : undefined;
  }

  /** Every row. */
  all(sql: string, ...params: unknown[]): Row[] {
    this.ops.assertOpen("all");
    const rows = this.db.query(sql).all(...params);
    const out: Row[] = [];
    for (const row of rows) {
      if (typeof row === "object" && row !== null && !Array.isArray(row)) {
        out.push(row as Row);
      }
    }
    return out;
  }

  /**
   * SQLite's own count of rows the last statement changed on THIS connection.
   * The conditional transitions depend on it, so the driver's `run` (which
   * discards the count) is not used for them.
   */
  changes(): number {
    this.ops.assertOpen("changes");
    const row = this.get("SELECT changes() AS changed");
    return readChangedRowCount(row, "the store's conditional write");
  }

  /**
   * How many execution binding rows this store holds. A count, never a listing.
   *
   * The host index used to read this off the raw `Row` bag and decide what a
   * missing or non-numeric `total` meant; here the column is read by name and a
   * value that is not a safe integer is refused like every other row.
   */
  countExecutions(): number {
    this.ops.assertOpen("countExecutions");
    const table = GRAPH_STORE_TABLES.executions;
    const row = this.db.query(`SELECT COUNT(*) AS total FROM ${table}`).get();
    return readStoreInteger(asStoreRow(row, this.filePath, table), "total", this.filePath, table);
  }

  /**
   * The UNSETTLED effects of one `kind`, oldest first.
   *
   * The drain is the ONE reader that needs its own kind's pending rows across
   * graphs, and it needs the `payload` as the stored TEXT: the envelope belongs
   * to the drain, so the store hands the bytes over undecoded instead of
   * asserting a shape over `unknown`. A `payload` column that is not text is
   * REPORTED as `undefined` — never coerced, never thrown — so the caller can
   * complete a row it cannot read instead of aborting delivery for the rest.
   */
  readPendingNotificationEffects(kind: string): readonly PendingNotificationEffect[] {
    this.ops.assertOpen("readPendingNotificationEffects");
    const table = GRAPH_STORE_TABLES.pendingEffects;
    const rows = this.db
      .query(
        `SELECT rowid AS row_id, graph_id, effect_id, payload
           FROM ${table}
           WHERE kind = ? AND status IN ('pending', 'started')
           ORDER BY created_at, rowid`,
      )
      .all(kind);
    const effects: PendingNotificationEffect[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, table);
      const payload = entry["payload"];
      effects.push({
        rowId: readStoreInteger(entry, "row_id", this.filePath, table),
        graphId: readStoreText(entry, "graph_id", this.filePath, table),
        effectId: readStoreText(entry, "effect_id", this.filePath, table),
        payload: typeof payload === "string" ? payload : undefined,
      });
    }
    return effects;
  }
}
