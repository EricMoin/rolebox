import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type {
  ApprovalDecideResult,
  ApprovalDecisionWrite,
  ApprovalRequestRecord,
  ApprovalRequestStatus,
} from "../ledger/types.ts";
import { GraphStoreWriteError } from "./errors.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { APPROVAL_DEADLINE_REASON } from "./store-rows.ts";

export function decideApprovalRequestInTransaction(
  db: DatabaseDriver,
  readApprovalRequest: (graphId: string, attemptId: string) => ApprovalRequestRecord | undefined,
  write: ApprovalDecisionWrite,
): ApprovalDecideResult {
  const status: ApprovalRequestStatus = write.command === "approve" ? "approved" : "rejected";
  // THE WRITE LOCK FIRST: this operation reads (does the request exist? is
  // its deadline past?) and then writes, and a read-then-write promotion is
  // what SQLite refuses immediately under another connection's write lock.
  db.run(
    `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = status
         WHERE graph_id = ? AND attempt_id = ?`,
    write.graphId,
    write.attemptId,
  );
  const existing = readApprovalRequest(write.graphId, write.attemptId);
  if (existing === undefined) return Object.freeze({ kind: "absent" as const });
  if (existing.runId !== write.runId || existing.nodeId !== write.nodeId ||
    existing.approverSessionId !== write.decidedBy.sessionId) {
    throw new GraphStoreWriteError("invalid-record", "approval decision does not match the authorized attempt and principal");
  }
  if (existing.status === status) {
    return Object.freeze({ kind: "replayed" as const, request: existing });
  }
  if (existing.status !== "pending") {
    return Object.freeze({ kind: "conflict" as const, request: existing });
  }
  if (existing.expiresAt <= write.decidedAt) {
    // THE DEADLINE PASSED BEFORE THE DECISION ARRIVED. The expiry is
    // materialized HERE and now, by the same conditional update the sweep
    // uses, so an expired request is never approved afterwards and the
    // outcome is durable even if nothing else ever sweeps.
    db.run(
      `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
           SET status = 'expired', decided_at = ?, decision_reason = ?
           WHERE graph_id = ? AND attempt_id = ? AND status = 'pending'`,
      write.decidedAt,
      APPROVAL_DEADLINE_REASON,
      write.graphId,
      write.attemptId,
    );
    const expired = readApprovalRequest(write.graphId, write.attemptId);
    if (expired === undefined) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the approval request of attempt " +
        JSON.stringify(write.attemptId) +
        " disappeared between the expiry and the read — nothing was recorded",
      );
    }
    return Object.freeze({ kind: "expired" as const, request: expired });
  }
  db.run(
    `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = ?, decided_by_session = ?, decided_by_agent = ?, decided_at = ?,
             decision_reason = ?
         WHERE graph_id = ? AND attempt_id = ? AND status = 'pending'`,
    status,
    write.decidedBy.sessionId,
    write.decidedBy.agentId ?? null,
    write.decidedAt,
    write.reason,
    write.graphId,
    write.attemptId,
  );
  const decided = readApprovalRequest(write.graphId, write.attemptId);
  if (decided === undefined || decided.status !== status) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: approval decision " +
      JSON.stringify(write.command) +
      " for attempt " +
      JSON.stringify(write.attemptId) +
      " did not land although the request was pending — nothing was recorded",
    );
  }
  return Object.freeze({ kind: "decided" as const, request: decided });
}
