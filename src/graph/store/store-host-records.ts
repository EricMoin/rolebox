import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { describeValue } from "../domain/reading.ts";
import { GraphStoreWriteError, wrapStoreWrite } from "./errors.ts";
import type {
  CredentialRecordIdentity,
  CredentialRetention,
  InvocationOriginRecord,
  RetainedCredential,
} from "./records.ts";
import {
  asStoreRow,
  malformedRowRefusal,
  readOptionalStoreText,
  readStoreClosedText,
  readStoreText,
  requireStoreIdentifier,
} from "./row-readers.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { assertOriginShape, sameOrigin } from "./store-rows.ts";
import type {
  StoreOperations,
  TerminalExecutionObservation,
  WorkerChannelRecord,
} from "./store-types.ts";

const CREDENTIAL_RETENTIONS = ["retained", "not-retained"] as const;

/**
 * Whether one session id can be used as the channel route file's basename.
 *
 * One predicate for the store's durable row and the channel's route filename:
 * a value that can carry a path separator or a traversal segment never reaches
 * either a table or the filesystem.
 */
export function isWorkerChannelSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._-]+$/.test(value);
}

/** Host records: credentials, terminal observations, worker channels and origins. */
export class HostRecordStore {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;

  constructor(db: DatabaseDriver, filePath: string, ops: StoreOperations) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /**
   * Upsert one attempt's credential RECORD.
   *
   * The row is keyed by `(graphId, nodeId, attemptId)` — the runtime's own
   * attempt identity — and the store's CHECK makes `retained` without a value
   * unrepresentable. The DEFAULT deployment passes `"not-retained"` with a
   * NULL value: the binding is durable, the credential is not, which is what
   * lets a recovery say "this attempt's credential was not retained" instead of
   * inventing one.
   */
  rememberCredential(
    identity: CredentialRecordIdentity,
    retention: CredentialRetention,
    credential: string | null,
    now: number,
  ): void {
    this.ops.assertOpen("rememberCredential");
    requireStoreIdentifier(identity.graphId, "credential.graphId");
    requireStoreIdentifier(identity.nodeId, "credential.nodeId");
    requireStoreIdentifier(identity.attemptId, "credential.attemptId");
    if (retention === "retained" && (typeof credential !== "string" || credential.length === 0)) {
      throw new GraphStoreWriteError(
        "invalid-record",
        `graph-store: refusing to record attempt ${JSON.stringify(identity.attemptId)} as retained without a credential value — the CHECK would reject the row, and a retained record that holds nothing reads as a deliverable attempt`,
      );
    }
    wrapStoreWrite("rememberCredential", () => this.db.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.credentials}
         (graph_id, node_id, attempt_id, retention, credential, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (graph_id, node_id, attempt_id) DO UPDATE SET
         retention = excluded.retention,
         credential = excluded.credential,
         updated_at = excluded.updated_at`,
      identity.graphId,
      identity.nodeId,
      identity.attemptId,
      retention,
      retention === "retained" ? credential : null,
      now,
    ));
  }

  /**
   * What the durable store records for one attempt: `"retained"` (the value is
   * on disk), `"not-retained"` (the attempt is recorded, the value is not), or
   * `undefined` (no record at all). A DIAGNOSTIC: it never returns the value.
   */
  readCredentialRetention(
    identity: CredentialRecordIdentity,
  ): CredentialRetention | undefined {
    this.ops.assertOpen("readCredentialRetention");
    const row = this.db
      .query(
        `SELECT retention FROM ${GRAPH_STORE_TABLES.credentials}
         WHERE graph_id = ? AND node_id = ? AND attempt_id = ?`,
      )
      .get(identity.graphId, identity.nodeId, identity.attemptId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.credentials);
    return readStoreClosedText(
      entry,
      "retention",
      CREDENTIAL_RETENTIONS,
      this.filePath,
      GRAPH_STORE_TABLES.credentials,
      (value) =>
        `carries retention of ${describeValue(value)}, which is not one this format records`,
    );
  }

  /** Drop one attempt's credential record. Idempotent. */
  forgetCredential(identity: CredentialRecordIdentity): void {
    this.ops.assertOpen("forgetCredential");
    wrapStoreWrite("forgetCredential", () => this.db.run(
      `DELETE FROM ${GRAPH_STORE_TABLES.credentials} WHERE graph_id = ? AND node_id = ? AND attempt_id = ?`,
      identity.graphId,
      identity.nodeId,
      identity.attemptId,
    ));
  }

  /**
   * Read every RETAINED credential back.
   *
   * A row whose value is not a usable credential is refused as a whole rather
   * than dropped: an attempt silently missing from the vault is exactly the
   * state a recovery must not see.
   */
  retainedCredentials(): readonly RetainedCredential[] {
    this.ops.assertOpen("retainedCredentials");
    const rows = this.db
      .query(
        `SELECT graph_id, node_id, attempt_id, credential FROM ${GRAPH_STORE_TABLES.credentials}
         WHERE retention = 'retained'`,
      )
      .all();
    const out: RetainedCredential[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.credentials);
      const credential = entry["credential"];
      if (typeof credential !== "string" || credential.length === 0) {
        throw malformedRowRefusal(
          this.filePath,
          "graph-store: the credential table holds a retained row with no usable value — refusing the whole table rather than dropping one attempt's credential",
          credential,
        );
      }
      out.push(
        Object.freeze({
          identity: Object.freeze({
            graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.credentials),
            nodeId: readStoreText(entry, "node_id", this.filePath, GRAPH_STORE_TABLES.credentials),
            attemptId: readStoreText(
              entry,
              "attempt_id",
              this.filePath,
              GRAPH_STORE_TABLES.credentials,
            ),
          }),
          credential,
        }),
      );
    }
    return Object.freeze(out);
  }

  rememberExecutionObservation(executionId: string, observation: TerminalExecutionObservation): void {
    this.ops.assertOpen("rememberExecutionObservation");
    if (!executionId || !["completed", "failed"].includes(observation.kind) || !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: Invalid execution observation — a terminal observation requires a non-empty execution id, a completed/failed outcome and a non-negative observed_at",
      );
    }
    wrapStoreWrite("rememberExecutionObservation", () => this.ops.joinOrBegin(() => {
      // WRITE-FIRST, THEN CLASSIFY: a leading INSERT ON CONFLICT DO NOTHING
      // makes concurrent recorders of one terminal observation idempotent. A
      // losing INSERT changes no row, so re-reading the stored row answers the
      // exact case (same outcome = no-op, different outcome = conflict) instead
      // of surfacing a primary-key error from a read-then-insert race.
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.executionObservations} (execution_id, outcome, reason, observed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (execution_id) DO NOTHING`,
        executionId, observation.kind, observation.reason, observation.observedAt,
      );
      if (this.ops.changes() === 1) return;
      const existing = this.readExecutionObservation(executionId);
      if (existing === undefined) {
        throw new GraphStoreWriteError(
          "write-rejected",
          "graph-store: the terminal execution observation for " +
          JSON.stringify(executionId) +
          " was not inserted and cannot be read back — refusing to report it recorded",
        );
      }
      if (existing.kind !== observation.kind) {
        throw new GraphStoreWriteError(
          "invalid-record",
          "graph-store: Conflicting terminal execution observation for " +
          JSON.stringify(executionId) +
          " — the stored outcome is " +
          JSON.stringify(existing.kind) +
          " and this recorder reports " +
          JSON.stringify(observation.kind),
        );
      }
    }));
  }

  readExecutionObservation(executionId: string): TerminalExecutionObservation | undefined {
    this.ops.assertOpen("readExecutionObservation");
    const row = this.db.query(`SELECT outcome, reason, observed_at FROM ${GRAPH_STORE_TABLES.executionObservations} WHERE execution_id = ?`).get(executionId);
    if (!row) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.executionObservations);
    const outcome = entry["outcome"];
    const reason = entry["reason"];
    const observedAt = entry["observed_at"];
    if (
      (outcome !== "completed" && outcome !== "failed") ||
      typeof reason !== "string" ||
      typeof observedAt !== "number" ||
      !Number.isSafeInteger(observedAt)
    ) {
      throw malformedRowRefusal(this.filePath, "Invalid persisted execution observation");
    }
    return { kind: outcome, reason, observedAt };
  }

  rememberWorkerChannel(record: WorkerChannelRecord): void {
    this.ops.assertOpen("rememberWorkerChannel");
    if (!/^[a-f0-9]{64}$/.test(record.tokenDigest) || !isWorkerChannelSessionId(record.sessionId)) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: Invalid worker channel identity — a channel requires a 64-hex token digest and a worker session id",
      );
    }
    wrapStoreWrite("rememberWorkerChannel", () => this.ops.joinOrBegin(() => this.db.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.workerChannels} (token_digest, session_id, agent) VALUES (?, ?, ?)`,
      record.tokenDigest, record.sessionId, record.agent,
    )));
  }

  workerChannels(): readonly WorkerChannelRecord[] {
    this.ops.assertOpen("workerChannels");
    return this.db.query(`SELECT token_digest, session_id, agent FROM ${GRAPH_STORE_TABLES.workerChannels}`).all().map(row => {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.workerChannels);
      const tokenDigest = readStoreText(entry, "token_digest", this.filePath, GRAPH_STORE_TABLES.workerChannels);
      const sessionId = readStoreText(entry, "session_id", this.filePath, GRAPH_STORE_TABLES.workerChannels);
      if (!/^[a-f0-9]{64}$/.test(tokenDigest) || !isWorkerChannelSessionId(sessionId) || typeof entry.agent !== "string") {
        throw malformedRowRefusal(this.filePath, "Invalid persisted worker channel identity");
      }
      return { tokenDigest, sessionId, agent: entry.agent };
    });
  }

  forgetWorkerChannels(sessionId: string): void {
    this.ops.assertOpen("forgetWorkerChannels");
    wrapStoreWrite("forgetWorkerChannels", () => this.ops.joinOrBegin(() =>
      this.db.run(`DELETE FROM ${GRAPH_STORE_TABLES.workerChannels} WHERE session_id = ?`, sessionId)));
  }

  // ── Declaring invocation ──────────────────────────────────────────────────

  /**
   * Record one graph's declaring invocation; returns whether the record
   * CHANGED.
   *
   * One entry per graph id: recording the same attribution again changes
   * nothing, and a DIFFERENT attribution REPLACES it — a re-declaration from a
   * new session is the newer invocation, and a later dispatch must be
   * attributed to the session that is actually running the graph. The module
   * that owns the vocabulary validates the origin before calling; the store
   * enforces the shape the table declares.
   */
  recordInvocationOrigin(
    graphId: string,
    origin: InvocationOriginRecord,
    now: number,
  ): boolean {
    this.ops.assertOpen("recordInvocationOrigin");
    assertOriginShape(graphId, origin, now);
    return wrapStoreWrite("recordInvocationOrigin", () => this.ops.joinOrBegin(() => {
      // The read below decides whether this call CHANGED the attribution, so the
      // transaction must hold the write lock before it reads: a deferred
      // transaction would either fail its shared-to-reserved promotion under a
      // racing writer or let two equal recordings both report "changed".
      this.ops.lockWrite();
      const current = this.readInvocationOrigin(graphId);
      if (current !== undefined && sameOrigin(current, origin)) return false;
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.origins} (graph_id, session_id, agent, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (graph_id) DO UPDATE SET
           session_id = excluded.session_id,
           agent = excluded.agent,
           updated_at = excluded.updated_at`,
        graphId,
        origin.sessionId,
        origin.agent ?? null,
        now,
      );
      return true;
    }));
  }

  /** The invocation that declared this graph, or `undefined`. */
  readInvocationOrigin(graphId: string): InvocationOriginRecord | undefined {
    this.ops.assertOpen("readInvocationOrigin");
    const row = this.db
      .query(
        `SELECT graph_id, session_id, agent FROM ${GRAPH_STORE_TABLES.origins} WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.origins);
    const sessionId = readStoreText(
      entry,
      "session_id",
      this.filePath,
      GRAPH_STORE_TABLES.origins,
    );
    // THE AGENT IS READ THROUGH THE STORE'S REFUSING READER: a value that is
    // neither NULL nor a non-empty string is a malformed row and is refused by
    // name, never read as "the host attributed no agent".
    const agent = readOptionalStoreText(entry, "agent", this.filePath, GRAPH_STORE_TABLES.origins);
    return Object.freeze(agent === undefined ? { sessionId } : { sessionId, agent });
  }

  /** Every graph id this table holds an origin for, sorted. */
  invocationOriginGraphIds(): readonly string[] {
    this.ops.assertOpen("invocationOriginGraphIds");
    const rows = this.db
      .query(`SELECT graph_id FROM ${GRAPH_STORE_TABLES.origins}`)
      .all();
    const ids: string[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.origins);
      ids.push(readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.origins));
    }
    return Object.freeze(ids.sort());
  }
}
