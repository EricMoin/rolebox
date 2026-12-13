import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type {
  ApprovalDecideResult,
  ApprovalDecisionWrite,
  ApprovalRaiseResult,
  ApprovalRequestRecord,
  ApprovalRequestStatus,
} from "../ledger/types.ts";
import { decideApprovalRequestInTransaction } from "./approval-writes.ts";
import { wrapStoreWrite } from "./errors.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import {
  asStoreRow,
  readStoreText,
  requireStoreEpoch,
  requireStoreIdentifier,
} from "./row-readers.ts";
import {
  assertApprovalDecisionShape,
  assertApprovalRequestShape,
  readApprovalRow,
} from "./store-rows.ts";
import type { StoreOperations } from "./store-types.ts";

/** Trusted approval requests, decisions and deadline expiry. */
export class ApprovalStore {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;
  private readonly readCurrentRunId: (graphId: string) => string | undefined;

  constructor(
    db: DatabaseDriver,
    filePath: string,
    ops: StoreOperations,
    readCurrentRunId: (graphId: string) => string | undefined,
  ) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
    this.readCurrentRunId = readCurrentRunId;
  }

  /**
   * ONE ATTEMPT'S approval request, or `undefined`. Inside a transaction it
   * reads that transaction's own uncommitted row, which is what makes a
   * decision and the gate that reads it one boundary.
   */
  readApprovalRequest(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    this.ops.assertOpen("readApprovalRequest");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                decided_by_session, decided_by_agent, decided_at, decision_reason
         FROM ${GRAPH_STORE_TABLES.approvalRequests}
         WHERE graph_id = ? AND attempt_id = ?
         ORDER BY requested_at, rowid LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readApprovalRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests),
      this.filePath,
    );
  }

  /**
   * Every request of ONE RUN — the graph's CURRENT run when `runId` is omitted,
   * exactly like {@link controlDecisions} — in raise order.
   */
  approvalRequestsOf(graphId: string, runId?: string): readonly ApprovalRequestRecord[] {
    this.ops.assertOpen("approvalRequestsOf");
    const scope = runId ?? this.readCurrentRunId(graphId);
    const rows =
      scope === undefined
        ? this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                      requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                      decided_by_session, decided_by_agent, decided_at, decision_reason
               FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? ORDER BY requested_at, rowid`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                      requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                      decided_by_session, decided_by_agent, decided_at, decision_reason
               FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND run_id = ? ORDER BY requested_at, rowid`,
          )
          .all(graphId, scope);
    const requests: ApprovalRequestRecord[] = [];
    for (const row of rows) {
      requests.push(
        readApprovalRow(
          asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests),
          this.filePath,
        ),
      );
    }
    return Object.freeze(requests);
  }

  /**
   * The request that BLOCKS one attempt's acceptance, or `undefined`.
   *
   * The gate is a PURE FUNCTION OF THE PERSISTED STATUS: `approved` opens it,
   * and `pending` / `rejected` / `expired` hold it. Time is deliberately NOT
   * part of this read — a deadline that has passed does not open a gate by
   * itself; only a recorded decision can, and the sweep (or a decision attempt)
   * is what records the expiry. An attempt with no request is not gated, which
   * is the shipped behavior for every graph that raises none.
   */
  blockingApproval(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    const request = this.readApprovalRequest(graphId, attemptId);
    if (request === undefined || request.status === "approved") return undefined;
    return request;
  }

  /**
   * Raise one PENDING approval request — the durable pause.
   *
   * TWO CONDITIONAL RULES IN THE ONE INSERT, both decided against the COMMITTED
   * store rather than a value read earlier: the row lands only when the attempt
   * has NO ACCEPTED EVENT (a settled attempt cannot be paused, and a request and
   * an acceptance can therefore never both land for one attempt, whichever
   * commits first) and only when no request exists under the attempt's key (a
   * repeated raise REPLAYS the persisted request instead of writing a second
   * one). Being the first statement also takes SQLite's RESERVED lock
   * immediately, so a racing acceptance WAITS rather than failing a lock
   * promotion. A row that does not land is CLASSIFIED from the committed store
   * by the re-read below, never assumed.
   */
  raiseApprovalRequest(record: ApprovalRequestRecord): ApprovalRaiseResult {
    this.ops.assertOpen("raiseApprovalRequest");
    assertApprovalRequestShape(record);
    return wrapStoreWrite("raiseApprovalRequest", () => this.ops.joinOrBegin(() => {
      this.db.run(
        `INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.approvalRequests}
           (graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
            requested_by_session, requested_by_agent, approver_session_id, authority, expires_at)
         SELECT ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM ${GRAPH_STORE_TABLES.acceptedEvents}
           WHERE graph_id = ? AND attempt_id = ?
         )`,
        record.graphId,
        record.runId,
        record.nodeId,
        record.attemptId,
        record.reason,
        record.requestedAt,
        record.requestedBy?.sessionId ?? null,
        record.requestedBy?.agentId ?? null,
        record.approverSessionId,
        JSON.stringify(record.authority),
        record.expiresAt,
        record.graphId,
        record.attemptId,
      );
      const stored = this.readApprovalRequest(record.graphId, record.attemptId);
      if (stored === undefined) {
        // NOTHING LANDED AND NO ROW EXISTS: the guard found an accepted event,
        // so the attempt had already settled when this statement ran.
        return Object.freeze({ kind: "settled" as const, attemptId: record.attemptId });
      }
      if (this.ops.changes() === 0) {
        return Object.freeze({ kind: "replayed" as const, request: stored });
      }
      return Object.freeze({ kind: "raised" as const, request: stored });
    }));
  }

  /**
   * Apply one trusted decision to a PENDING request — one conditional UPDATE.
   *
   * THE CONDITION IS THE RULE: `WHERE status = 'pending'` makes the FIRST
   * decision the only one (a decided request is never re-decided), and the
   * verdict is classified from the row as it stands afterwards: the same
   * decision replayed, a different terminal status (`conflict`), or a deadline
   * that had already passed when the decision arrived (`expired`, materialized
   * by THIS statement so the expiry is durable even though the approval was
   * refused). An `expired` row is terminal like the other two.
   */
  decideApprovalRequest(write: ApprovalDecisionWrite): ApprovalDecideResult {
    this.ops.assertOpen("decideApprovalRequest");
    assertApprovalDecisionShape(write);
    return wrapStoreWrite("decideApprovalRequest", () => this.ops.joinOrBegin(() => decideApprovalRequestInTransaction(
      this.db,
      (graphId, attemptId) => this.readApprovalRequest(graphId, attemptId),
      write,
    )));
  }

  /**
   * Take the APPROVAL table's write lock for one graph, and record nothing.
   *
   * THE FIRST STATEMENT OF EVERY SWEEP. Both sweeps read the due rows and then
   * update them, and a transaction that reads before it writes must PROMOTE its
   * shared lock to reserved — which SQLite refuses IMMEDIATELY while another
   * connection holds the write lock ("database is locked", with no
   * `busy_timeout` wait), so two hosts booting one workspace while a request
   * was due could reject the boot with a raw driver error instead of recording
   * the expiry. The UPDATE below is a write whether or not it matches a row: it
   * sets the value that is already there, so a transaction that rolls back
   * leaves no trace, and RESERVED is taken before the first read.
   */
  private lockApprovalWrite(graphId: string): void {
    this.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
       SET status = status
       WHERE graph_id = ?`,
      graphId,
    );
  }

  /**
   * Materialize the expiry of every pending request of one GRAPH whose deadline
   * has passed at `at`, and answer the rows this call expired.
   *
   * IDEMPOTENT AND TERMINAL: a request is expired at most once (the conditional
   * UPDATE only touches `pending` rows), and a request whose deadline has not
   * passed is untouched. The `at` is the caller's explicit input, so expiry is
   * reproducible from the call alone and a test drives it by moving `at`, never
   * by waiting on a clock.
   */
  expireDueApprovals(graphId: string, at: number, reason: string): readonly ApprovalRequestRecord[] {
    this.ops.assertOpen("expireDueApprovals");
    requireStoreEpoch(at, "approval.at");
    requireStoreIdentifier(reason, "approval.reason");
    return wrapStoreWrite("expireDueApprovals", () => this.ops.joinOrBegin(() => {
      this.lockApprovalWrite(graphId);
      const due = this.approvalRows(graphId, "pending", at);
      if (due.length === 0) return Object.freeze([]);
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = 'expired', decided_at = ?, decision_reason = ?
         WHERE graph_id = ? AND status = 'pending' AND expires_at <= ?`,
        at,
        reason,
        graphId,
        at,
      );
      const expired: ApprovalRequestRecord[] = [];
      for (const request of due) {
        const row = this.readApprovalRequest(graphId, request.attemptId);
        if (row !== undefined) expired.push(row);
      }
      return Object.freeze(expired);
    }));
  }

  /**
   * Expire every still-PENDING request of ONE RUN, whatever its deadline.
   *
   * The run-stopping commands call this INSIDE their own transaction: a stopped
   * run's pause can never be answered into a settlement (the run is controlled),
   * so leaving the row `pending` would let a later approval read as a live
   * decision about work that can no longer proceed. The expiry writes ONLY the
   * status, the decision time and the reason: the stopping principal is NOT
   * recorded on this row (`decided_by_session` is written by
   * `decideApprovalRequest` alone), and WHO stopped the run is recoverable from
   * the control-decision stream, not from the request row.
   */
  expireRunApprovals(
    graphId: string,
    runId: string,
    at: number,
    reason: string,
  ): readonly ApprovalRequestRecord[] {
    this.ops.assertOpen("expireRunApprovals");
    requireStoreIdentifier(runId, "approval.runId");
    requireStoreEpoch(at, "approval.at");
    requireStoreIdentifier(reason, "approval.reason");
    return wrapStoreWrite("expireRunApprovals", () => this.ops.joinOrBegin(() => {
      this.lockApprovalWrite(graphId);
      const due = this.approvalRows(graphId, "pending", undefined, runId);
      if (due.length === 0) return Object.freeze([]);
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = 'expired', decided_at = ?, decision_reason = ?
         WHERE graph_id = ? AND run_id = ? AND status = 'pending'`,
        at,
        reason,
        graphId,
        runId,
      );
      const expired: ApprovalRequestRecord[] = [];
      for (const request of due) {
        const row = this.readApprovalRequest(graphId, request.attemptId);
        if (row !== undefined) expired.push(row);
      }
      return Object.freeze(expired);
    }));
  }

  /** Pending (and optionally already-due) request rows of one graph. */
  private approvalRows(
    graphId: string,
    status: ApprovalRequestStatus,
    dueAt?: number,
    runId?: string,
  ): readonly ApprovalRequestRecord[] {
    const rows =
      dueAt === undefined
        ? this.db
          .query(
            `SELECT attempt_id FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND status = ?${runId === undefined ? "" : " AND run_id = ?"}
               ORDER BY requested_at, rowid`,
          )
          .all(...(runId === undefined ? [graphId, status] : [graphId, status, runId]))
        : this.db
          .query(
            `SELECT attempt_id FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND status = ? AND expires_at <= ?${runId === undefined ? "" : " AND run_id = ?"}
               ORDER BY requested_at, rowid`,
          )
          .all(
            ...(runId === undefined
              ? [graphId, status, dueAt]
              : [graphId, status, dueAt, runId]),
          );
    const requests: ApprovalRequestRecord[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests);
      const attemptId = readStoreText(entry, "attempt_id", this.filePath, GRAPH_STORE_TABLES.approvalRequests);
      const request = this.readApprovalRequest(graphId, attemptId);
      if (request !== undefined) requests.push(request);
    }
    return Object.freeze(requests);
  }
}
