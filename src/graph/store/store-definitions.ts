import { createHash } from "node:crypto";
import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import type {
  DefinitionWriteResult,
  GraphDefinitionFingerprint,
  GraphDefinitionRecord,
} from "./records.ts";
import { GraphStoreWriteError, wrapStoreWrite } from "./errors.ts";
import { encodeJsonBody } from "./json.ts";
import {
  asStoreRow,
  readStoreEpoch,
  readStoreJson,
  readStoreText,
} from "./row-readers.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { assertDefinitionShape } from "./store-rows.ts";
import type { StoreOperations } from "./store-types.ts";

/** Immutable graph definitions and their cheap identity fingerprints. */
export class DefinitionStore {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;

  constructor(db: DatabaseDriver, filePath: string, ops: StoreOperations) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /**
   * Write one graph's immutable definition, or preserve/refuse the stored one.
   *
   * The rule is the declaration path's own (`declaration-changed`): an
   * unchanged digest with the same plan revision is PRESERVED without a write,
   * and a different one is refused WITHOUT a write — a definition a run may be
   * executing is never replaced in place.
   */
  writeDefinition(record: GraphDefinitionRecord): DefinitionWriteResult {
    this.ops.assertOpen("writeDefinition");
    assertDefinitionShape(record);
    return wrapStoreWrite("writeDefinition", () => this.ops.joinOrBegin(() => {
      // THE CONDITIONAL INSERT IS THE FIRST STATEMENT. A read-then-insert shape
      // lets two processes both observe "absent" (or fails the shared-to-reserved
      // lock promotion as `database is locked`); `ON CONFLICT DO NOTHING` makes
      // the store choose the first writer and the read-back below classify the
      // row that actually stands.
      const declaration = encodeJsonBody(
        record.declaration,
        `the declaration of graph ${record.graphId}`,
        "unrepresentable-record",
      );
      const plan = encodeJsonBody(
        record.plan,
        `the compiled plan of graph ${record.graphId}`,
        "unrepresentable-record",
      );
      try {
        this.db.run(
          `INSERT INTO ${GRAPH_STORE_TABLES.definitions}
             (graph_id, declaration_digest, plan_revision, declaration, plan, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (graph_id) DO NOTHING`,
          record.graphId,
          record.declarationDigest,
          record.planRevision,
          declaration,
          plan,
          record.recordedAt,
        );
      } catch (error) {
        if (error instanceof GraphStoreWriteError) throw error;
        throw new GraphStoreWriteError(
          "write-rejected",
          `graph-store: the store rejected the definition of graph ${record.graphId} (${errorText(error)}) — the transaction rolled back, so nothing from it was committed`,
        );
      }
      const inserted = this.ops.changes() === 1;
      const current = this.readDefinition(record.graphId);
      if (current === undefined) {
        throw new GraphStoreWriteError(
          "write-rejected",
          `graph-store: the definition of graph ${record.graphId} was neither inserted nor found on read-back — refusing to report a definition this store does not hold`,
        );
      }
      if (inserted) return { kind: "recorded" as const };
      return current.declarationDigest === record.declarationDigest &&
        current.planRevision === record.planRevision
        ? { kind: "preserved" as const, definition: current }
        : { kind: "changed" as const, definition: current };
    }));
  }

  /**
   * The cheap identity of one stored definition row.
   *
   * Reads the two identity columns and hashes the raw JSON bodies without
   * parsing either: a cached runtime can be corroborated against the row it was
   * opened from on every use without repeating the full plan decode/verify.
   */
  readDefinitionFingerprint(graphId: string): GraphDefinitionFingerprint | undefined {
    this.ops.assertOpen("readDefinitionFingerprint");
    const row = this.db
      .query(
        `SELECT graph_id, declaration_digest, plan_revision, declaration, plan
         FROM ${GRAPH_STORE_TABLES.definitions}
         WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
    const declaration = readStoreText(entry, "declaration", this.filePath, GRAPH_STORE_TABLES.definitions);
    const plan = readStoreText(entry, "plan", this.filePath, GRAPH_STORE_TABLES.definitions);
    return {
      graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      declarationDigest: readStoreText(entry, "declaration_digest", this.filePath, GRAPH_STORE_TABLES.definitions),
      planRevision: readStoreText(entry, "plan_revision", this.filePath, GRAPH_STORE_TABLES.definitions),
      contentDigest: createHash("sha256")
        .update(declaration, "utf8")
        .update("\u0000", "utf8")
        .update(plan, "utf8")
        .digest("hex"),
    };
  }

  /** The persisted definition of one graph, or `undefined`. */
  readDefinition(graphId: string): GraphDefinitionRecord | undefined {
    this.ops.assertOpen("readDefinition");
    const row = this.db
      .query(
        `SELECT graph_id, declaration_digest, plan_revision, declaration, plan, recorded_at
         FROM ${GRAPH_STORE_TABLES.definitions}
         WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
    return {
      graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      declarationDigest: readStoreText(
        entry,
        "declaration_digest",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      planRevision: readStoreText(
        entry,
        "plan_revision",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      declaration: readStoreJson(
        entry,
        "declaration",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      plan: readStoreJson(entry, "plan", this.filePath, GRAPH_STORE_TABLES.definitions),
      recordedAt: readStoreEpoch(
        entry,
        "recorded_at",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
    };
  }

  /**
   * Every graph id this store holds an immutable DEFINITION for, sorted.
   *
   * The declared-graph read paths enumerate through this: a graph this build
   * can run is one whose definition is in the store, so the listing is the
   * "which graphs exist" answer the retired per-graph container used to give by
   * its file names. It reads the primary key only — a caller that needs the
   * definition calls {@link readDefinition}.
   */
  definitionGraphIds(): readonly string[] {
    this.ops.assertOpen("definitionGraphIds");
    const rows = this.db
      .query(`SELECT graph_id FROM ${GRAPH_STORE_TABLES.definitions}`)
      .all();
    const ids: string[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
      ids.push(
        readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      );
    }
    return Object.freeze(ids.sort());
  }
}
