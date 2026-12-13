import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type {
  ControlCommandName,
  ControlDecisionRecord,
  RunControlRecord,
  RunControlWrite,
  RunControlWriteResult,
} from "../ledger/types.ts";
import { GraphStoreWriteError } from "./errors.ts";
import { GRAPH_STORE_TABLES, STOPPING_CONTROL_COMMAND_SQL } from "./schema.ts";

export interface ControlWriteTransaction {
  readonly db: DatabaseDriver;
  changes(): number;
  readControlCommandDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    command: ControlCommandName,
  ): ControlDecisionRecord | undefined;
  readStoppingControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    except: ControlCommandName,
  ): ControlDecisionRecord | undefined;
  readRunControlOf(graphId: string, runId: string): RunControlRecord | undefined;
}

export function writeControlDecisionInTransaction(
  tx: ControlWriteTransaction,
  write: RunControlWrite,
): RunControlWriteResult {
  const key = write.decision;
  // THE DECISIVE WRITE IS THE FIRST STATEMENT, and both halves of its rule
  // are inside it: the row lands only when no accepted event exists for this
  // attempt AT THIS MOMENT, and `OR IGNORE` keeps the attempt's primary key
  // as the other half. Being FIRST also matters for concurrency: a write
  // statement takes SQLite's RESERVED lock immediately, so a racing writer
  // WAITS on `busy_timeout` instead of failing a shared-to-reserved lock
  // PROMOTION after a read — the "database is locked" failure a
  // read-then-write shape produces cross-process (reproduced by
  // `tests/graph/graph-store-cross-process.test.ts`). A row that does not
  // land is CLASSIFIED from the committed store by the re-read below.
  tx.db.run(
    `INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}
           (graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
            decided_by_session, decided_by_agent, successor_attempt_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM ${GRAPH_STORE_TABLES.acceptedEvents}
           WHERE graph_id = ? AND attempt_id = ?
         )
         AND NOT (
           ? IN (${STOPPING_CONTROL_COMMAND_SQL})
           AND EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.controlDecisions}
             WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ?
               AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
               AND command <> ?
           )
         )`,
    key.graphId,
    key.runId,
    key.nodeId,
    key.attemptId,
    key.command,
    key.reason,
    key.decidedAt,
    key.decidedBy?.sessionId ?? null,
    key.decidedBy?.agentId ?? null,
    key.successorAttemptId ?? null,
    key.graphId,
    key.attemptId,
    key.command,
    key.graphId,
    key.runId,
    key.nodeId,
    key.attemptId,
    key.command,
  );
  if (tx.changes() === 0) {
    // NOTHING LANDED. Three facts of the COMMITTED store explain it, and
    // they are read back here rather than assumed: this attempt already
    // carries THIS command (a replay), it carries ANOTHER STOPPING command
    // (a conflict), or it SETTLED through the acceptance core.
    const raced = tx.readControlCommandDecision(
      key.graphId,
      key.runId,
      key.nodeId,
      key.attemptId,
      key.command,
    );
    if (raced !== undefined) {
      return Object.freeze({
        kind: "replayed" as const,
        decision: raced,
        runControl: tx.readRunControlOf(key.graphId, key.runId),
      });
    }
    const competing = tx.readStoppingControlDecision(
      key.graphId,
      key.runId,
      key.nodeId,
      key.attemptId,
      key.command,
    );
    return Object.freeze(
      competing === undefined
        ? {
          kind: "settled" as const,
          attemptId: key.attemptId,
          runControl: tx.readRunControlOf(key.graphId, key.runId),
        }
        : {
          kind: "conflict" as const,
          existing: competing,
          runControl: tx.readRunControlOf(key.graphId, key.runId),
        },
    );
  }
  const claimed = write.runControl;
  if (claimed !== undefined) {
    tx.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.runs}
           SET control_command = ?, control_reason = ?, control_decided_at = ?,
               control_decided_by_session = ?, control_decided_by_agent = ?
           WHERE graph_id = ? AND run_id = ? AND control_command IS NULL`,
      claimed.command,
      claimed.reason,
      claimed.decidedAt,
      claimed.decidedBy?.sessionId ?? null,
      claimed.decidedBy?.agentId ?? null,
      claimed.graphId,
      claimed.runId,
    );
    // THE STORED FACT IS THE ANSWER, not the value this call proposed: a
    // racing command may have claimed the run between the read and the
    // update, and reporting this call's candidate would name a command that
    // is not the one that stands. A run row that is not there at all is an
    // inconsistency, not a fact to invent.
    const stored = tx.readRunControlOf(claimed.graphId, claimed.runId);
    if (stored === undefined) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: control decision for graph " +
        JSON.stringify(key.graphId) +
        " was recorded, but the store holds no run control fact for it — the run " +
        "identity is missing and the decision was rolled back",
      );
    }
    return Object.freeze({
      kind: "recorded" as const,
      decision: key,
      runControl: stored,
    });
  }
  // A DECISION THAT DOES NOT CLAIM THE RUN (a retry): the run keeps the fact
  // it has — which may be the failure the retry succeeds — and the answer
  // reports whatever stands rather than a candidate.
  return Object.freeze({
    kind: "recorded" as const,
    decision: key,
    runControl: tx.readRunControlOf(key.graphId, key.runId),
  });
}
