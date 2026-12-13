import { resolve } from "node:path";
import { describeValue } from "../domain/reading.ts";
import { readApprovalGrant, type ApprovalGrant } from "../domain/approval.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStoreWriteError } from "./errors.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import {
  CONTROL_COMMAND_NAMES,
  type ApprovalDecisionWrite,
  type ApprovalRequestRecord,
  type ApprovalRequestStatus,
  type ControlCommandName,
  type ControlDecisionRecord,
  type ControlPrincipalRecord,
  type RunControlRecord,
  type RunControlWrite,
  type RunIdentityRecord,
  type RunReexecutionRecord,
} from "../ledger/types.ts";
import type {
  ExecutionBindingRecord,
  ExecutionClaim,
  ExecutionIdentity,
  GraphDefinitionRecord,
  HostExecutionRefusal,
  InvocationOriginRecord,
  StoreEffectKey,
} from "./records.ts";
import {
  asStoreRow,
  malformedRowRefusal,
  readOptionalStoreEpoch,
  readOptionalStoreInteger,
  readOptionalStoreText,
  readStoreClosedText,
  readStoreEpoch,
  readStoreInteger,
  readStoreJson,
  readStoreText,
  requireStoreEpoch,
  requireStoreIdentifier,
  unreadableRecord,
  unreadableRow,
} from "./row-readers.ts";

// The reader surface keeps its historical import path here while every
// implementation lives in `row-readers.ts`.
export {
  asStoreRow,
  readOptionalStoreEpoch,
  readOptionalStoreText,
  readStoreClosedText,
  readStoreEpoch,
  readStoreInteger,
  readStoreJson,
  readStoreText,
  requireStoreEpoch,
  requireStoreIdentifier,
} from "./row-readers.ts";

// ── Shape checks ────────────────────────────────────────────────────────────

/** Read one control-command column as the closed vocabulary this format writes. */
export function readControlCommand(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): ControlCommandName {
  return readStoreClosedText(
    row,
    column,
    CONTROL_COMMAND_NAMES,
    path,
    table,
    (value) =>
      `carries a control command of ${describeValue(value)}, which is not one this format records`,
  );
}

/**
 * Read the principal columns of a control row.
 *
 * The session is the identity the permission rule compared; the agent is
 * recorded only when the host attributed one, and an agent without a session is
 * unrepresentable (the DDL says so) and therefore refused here as malformed.
 */
export function readDecidedBy(
  row: Record<string, unknown>,
  sessionColumn: string,
  agentColumn: string,
  path: string,
  table: string,
): { readonly decidedBy?: ControlPrincipalRecord } {
  for (const column of [sessionColumn, agentColumn]) {
    if (!Object.prototype.hasOwnProperty.call(row, column)) {
      throw unreadableRow(path, table, `is missing the ${column} column`, undefined);
    }
  }
  const session = row[sessionColumn];
  const rawAgent = row[agentColumn];
  if (session === null || session === undefined) {
    if (rawAgent !== null && rawAgent !== undefined) {
      throw unreadableRow(
        path,
        table,
        "records an agent with no deciding session",
        rawAgent,
      );
    }
    return {};
  }
  if (typeof session !== "string" || session.length === 0) {
    throw unreadableRow(
      path,
      table,
      `carries ${sessionColumn} as ${describeValue(session)}, not a non-empty session`,
      session,
    );
  }
  // THE AGENT IS READ THROUGH THE STORE'S REFUSING READER, here where the row
  // holds a session and an agent may legitimately be absent or named: a value
  // that is neither NULL nor a non-empty string is a MALFORMED row and is
  // refused by name, never silently read as "the host attributed no agent".
  const agent = readOptionalStoreText(row, agentColumn, path, table);
  if (agent !== undefined) {
    return { decidedBy: Object.freeze({ sessionId: session, agentId: agent }) };
  }
  return { decidedBy: Object.freeze({ sessionId: session }) };
}

/**
 * Read one control-decision row.
 *
 * Each arm is BUILT with its own command, so the record this reader returns is
 * the discriminated variant {@link ControlDecisionRecord} declares rather than
 * a flat bag with a conditional field. The successor link is still validated
 * against its command at the read: it is present EXACTLY for a retry (the DDL's
 * CHECK says so), so a row that disagrees with its own command is refused
 * rather than read approximately — a retry whose successor was lost could never
 * answer which attempt it minted, and another command carrying one would name an
 * attempt it never created.
 */
export function readControlDecisionRow(
  row: Record<string, unknown>,
  path: string,
): ControlDecisionRecord {
  const table = GRAPH_STORE_TABLES.controlDecisions;
  const command = readControlCommand(row, "command", path, table);
  const successor = row["successor_attempt_id"];
  const successorAttemptId =
    typeof successor === "string" && successor.length > 0 ? successor : undefined;
  const fields = {
    graphId: readStoreText(row, "graph_id", path, table),
    runId: readStoreText(row, "run_id", path, table),
    nodeId: readStoreText(row, "node_id", path, table),
    attemptId: readStoreText(row, "attempt_id", path, table),
    reason: readStoreText(row, "reason", path, table),
    decidedAt: readStoreEpoch(row, "decided_at", path, table),
    ...readDecidedBy(row, "decided_by_session", "decided_by_agent", path, table),
  };
  if (command === "retry") {
    if (successorAttemptId === undefined) {
      throw unreadableRow(
        path,
        table,
        "records a retry with no successor attempt",
        successor,
      );
    }
    return Object.freeze({ ...fields, command, successorAttemptId });
  }
  if (successor !== null && successor !== undefined) {
    throw unreadableRow(
      path,
      table,
      `records command ${command} with a successor attempt`,
      successor,
    );
  }
  return Object.freeze({ ...fields, command });
}

/**
 * Read one `graph_approval_requests` row.
 *
 * STRICT, like every other row reader here: the status must be one this format
 * writes, a non-`pending` row MUST carry the decision time and reason and a
 * `pending` row MUST carry neither (the DDL's CHECKs say so; a hand-edited or
 * foreign row that disagrees is refused rather than read approximately), and an
 * `approved` or `rejected` row MUST name the approver that decided it — an
 * approval with no principal would be a decision nobody took.
 */
export function readApprovalRow(
  row: Record<string, unknown>,
  path: string,
): ApprovalRequestRecord {
  const table = GRAPH_STORE_TABLES.approvalRequests;
  const status = readApprovalStatus(row, path, table);
  const decidedAt = readOptionalStoreEpoch(row, "decided_at", path, table);
  const decisionReason = readOptionalStoreText(row, "decision_reason", path, table);
  const decidedBy = readDecidedBy(row, "decided_by_session", "decided_by_agent", path, table);
  if (status === "pending") {
    if (decidedAt !== undefined || decisionReason !== undefined || decidedBy.decidedBy !== undefined) {
      throw unreadableRow(path, table, "is pending yet carries a decision", status);
    }
  } else {
    // ONE spelling of this refusal, in the helper that also proves the pair for
    // the terminal arms built below; the values were already read above.
    requireDecidedApprovalFields(decidedAt, decisionReason, path, table, status);
  }
  if ((status === "approved" || status === "rejected") && decidedBy.decidedBy === undefined) {
    refuseMissingApprover(path, table, status);
  }
  const requestedBy = readDecidedBy(
    row,
    "requested_by_session",
    "requested_by_agent",
    path,
    table,
  );
  const authority = readStoredApprovalGrant(row, path, table);
  const approverSessionId = readStoreText(row, "approver_session_id", path, table);
  if ((authority.mode === "independent-review" &&
    (!requestedBy.decidedBy || requestedBy.decidedBy.sessionId === approverSessionId)) ||
    (decidedBy.decidedBy !== undefined && decidedBy.decidedBy.sessionId !== approverSessionId)) {
    throw malformedRowRefusal(path, "approval request or decision violates its recorded authority");
  }
  // The record is assembled in the FIELD ORDER this reader has always written
  // (`status` stays between the attempt and the reason), so a row that reaches a
  // JSON renderer keeps its exact key order.
  const head = {
    graphId: readStoreText(row, "graph_id", path, table),
    runId: readStoreText(row, "run_id", path, table),
    nodeId: readStoreText(row, "node_id", path, table),
    attemptId: readStoreText(row, "attempt_id", path, table),
  };
  const tail = {
    reason: readStoreText(row, "reason", path, table),
    requestedAt: readStoreEpoch(row, "requested_at", path, table),
    authority,
    approverSessionId,
    expiresAt: readStoreEpoch(row, "expires_at", path, table),
    ...(requestedBy.decidedBy === undefined ? {} : { requestedBy: requestedBy.decidedBy }),
  };
  // READ THE ARM THE STATUS NAMES (the record is a union, see
  // {@link ApprovalRequestRecord}): a pending row carries no decision at all,
  // and a terminal one is built from the decided pair proved above and, for an
  // approved or rejected row, the deciding approver the reader required.
  if (status === "pending") return Object.freeze({ ...head, status, ...tail });
  const decided = requireDecidedApprovalFields(decidedAt, decisionReason, path, table, status);
  if (status === "expired") {
    return Object.freeze({
      ...head,
      status,
      ...tail,
      ...(decidedBy.decidedBy === undefined ? {} : { decidedBy: decidedBy.decidedBy }),
      decidedAt: decided.decidedAt,
      decisionReason: decided.decisionReason,
    });
  }
  return Object.freeze({
    ...head,
    status,
    ...tail,
    decidedBy: decidedBy.decidedBy ?? refuseMissingApprover(path, table, status),
    decidedAt: decided.decidedAt,
    decisionReason: decided.decisionReason,
  });
}

/**
 * Refuse a decided approval row that names no approver; NEVER returns.
 *
 * ONE spelling of the refusal: the reader's up-front check calls it for the
 * `approved`/`rejected` arm it is about to build, and that arm names the same
 * helper as the total fallback for the value the check proved — so a row that
 * disagrees with its own status is refused in one place rather than two.
 */
export function refuseMissingApprover(
  path: string,
  table: string,
  status: ApprovalRequestStatus,
): never {
  throw unreadableRow(
    path,
    table,
    `is ${status} with no deciding approver`,
    status,
  );
}

/**
 * Prove the decision time and reason a NON-pending approval row must carry.
 *
 * ONE spelling of this refusal for the row reader above (which already holds
 * the two values) and for {@link readDecidedApproval} below (which reads them
 * from the row).
 */
function requireDecidedApprovalFields(
  decidedAt: number | undefined,
  decisionReason: string | undefined,
  path: string,
  table: string,
  status: ApprovalRequestStatus,
): { readonly decidedAt: number; readonly decisionReason: string } {
  if (decidedAt === undefined || decisionReason === undefined) {
    throw unreadableRow(
      path,
      table,
      `is ${status} with no decision time or reason`,
      status,
    );
  }
  return { decidedAt, decisionReason };
}

/** Read the decision time and reason a non-pending approval row must carry. */
export function readDecidedApproval(
  row: Record<string, unknown>,
  path: string,
  table: string,
  status: ApprovalRequestStatus,
): { readonly decidedAt: number; readonly decisionReason: string } {
  return requireDecidedApprovalFields(
    readOptionalStoreEpoch(row, "decided_at", path, table),
    readOptionalStoreText(row, "decision_reason", path, table),
    path,
    table,
    status,
  );
}

const APPROVAL_STATUSES: readonly ApprovalRequestStatus[] = Object.freeze([
  "pending",
  "approved",
  "rejected",
  "expired",
]);

/** Read one approval status, or refuse a value this format does not write. */
export function readApprovalStatus(
  row: Record<string, unknown>,
  path: string,
  table: string,
): ApprovalRequestStatus {
  return readStoreClosedText(
    row,
    "status",
    APPROVAL_STATUSES,
    path,
    table,
    (value) =>
      `carries an approval status of ${describeValue(value)}, which is not one this format records`,
  );
}

/**
 * The reason text one deadline expiry records.
 *
 * ONE constant for both drivers — the deadline sweep and a decision that arrives
 * after the deadline — so the row reads the same whichever path materialized it.
 * The deadline itself is the row's own `expires_at`, so the text does not repeat
 * it and cannot go stale against it.
 */
export const APPROVAL_DEADLINE_REASON =
  "the approval deadline passed before a decision was recorded";

/** Refuse an approval request that violates the record model before it is stored. */
export function assertApprovalRequestShape(record: ApprovalRequestRecord): void {
  try {
    readApprovalGrant(record.authority);
  } catch (error) {
    if (error instanceof GraphStoreWriteError) throw error;
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: the approval authority of attempt " +
      JSON.stringify(record.attemptId) +
      " is not a valid approval grant (" +
      errorText(error) +
      ") — the request was not written",
    );
  }
  if (record.authority.mode === "independent-review" &&
    (!record.requestedBy || record.requestedBy.sessionId === record.approverSessionId)) {
    throw new GraphStoreWriteError("invalid-record", "independent review requires a distinct requester and approver");
  }
  requireStoreIdentifier(record.graphId, "approval.graphId");
  requireStoreIdentifier(record.runId, "approval.runId");
  requireStoreIdentifier(record.nodeId, "approval.nodeId");
  requireStoreIdentifier(record.attemptId, "approval.attemptId");
  requireStoreIdentifier(record.reason, "approval.reason");
  requireStoreIdentifier(record.approverSessionId, "approval.approverSessionId");
  requireStoreEpoch(record.requestedAt, "approval.requestedAt");
  requireStoreEpoch(record.expiresAt, "approval.expiresAt");
  if (record.status !== "pending") {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: an approval request is RAISED as pending; " +
      JSON.stringify(record.status) +
      " is a decision and is written by the decision path, never by the raise",
    );
  }
  assertPrincipalShape(record.requestedBy, "approval.requestedBy");
}

/** Refuse an approval decision that violates the record model before it is stored. */
export function assertApprovalDecisionShape(write: ApprovalDecisionWrite): void {
  requireStoreIdentifier(write.graphId, "approval.graphId");
  requireStoreIdentifier(write.runId, "approval.runId");
  requireStoreIdentifier(write.nodeId, "approval.nodeId");
  requireStoreIdentifier(write.attemptId, "approval.attemptId");
  requireStoreIdentifier(write.reason, "approval.reason");
  requireStoreEpoch(write.decidedAt, "approval.decidedAt");
  if (write.command !== "approve" && write.command !== "reject") {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: " +
      JSON.stringify(write.command) +
      " is not an approval decision command — only approve and reject resolve a request",
    );
  }
  assertPrincipalShape(write.decidedBy, "approval.decidedBy");
  if (write.decidedBy === undefined) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: an approval decision without a deciding principal is a decision nobody took, so it is not recorded",
    );
  }
}

/** Read one `graph_run_reexecutions` row. */
export function readReexecutionRow(
  row: Record<string, unknown>,
  path: string,
): RunReexecutionRecord {
  const table = GRAPH_STORE_TABLES.runReexecutions;
  const successor = row["successor_run_id"];
  const startedAt = row["successor_started_at"];
  const hasSuccessor = typeof successor === "string" && successor.length > 0;
  if (hasSuccessor !== (typeof startedAt === "number")) {
    throw unreadableRow(
      path,
      table,
      `carries a half-written successor (run id ${describeValue(successor)}, started at ${describeValue(startedAt)})`,
      successor,
    );
  }
  // BOTH COLUMNS ARE READ THROUGH THE STORE'S REFUSING READERS: a value that is
  // neither NULL nor what this format writes is a MALFORMED row, not an absent
  // successor — the presence check above must not collapse "wrong type" into
  // "nothing to read". The pair is then positively discriminated, so the
  // successor arm needs no assertion about the value it was built from.
  const successorRunId = readOptionalStoreText(row, "successor_run_id", path, table);
  const successorStartedAt = readOptionalStoreEpoch(row, "successor_started_at", path, table);
  return Object.freeze({
    graphId: readStoreText(row, "graph_id", path, table),
    runId: readStoreText(row, "run_id", path, table),
    reason: readStoreText(row, "reason", path, table),
    decidedAt: readStoreEpoch(row, "decided_at", path, table),
    ...readDecidedBy(row, "decided_by_session", "decided_by_agent", path, table),
    ...(successorRunId === undefined || successorStartedAt === undefined
      ? {}
      : { successorRunId, successorStartedAt }),
  });
}

/** Refuse a run CONTROL fact that violates the record model before it is stored. */
export function assertRunControlShape(control: RunControlRecord): void {
  requireStoreIdentifier(control.graphId, "runControl.graphId");
  requireStoreIdentifier(control.runId, "runControl.runId");
  requireStoreIdentifier(control.reason, "runControl.reason");
  requireStoreEpoch(control.decidedAt, "runControl.decidedAt");
  assertPrincipalShape(control.decidedBy, "runControl.decidedBy");
}

/** Refuse a run row that violates the record model before it is stored. */
export function assertRunShape(record: RunIdentityRecord): void {
  requireStoreIdentifier(record.graphId, "run.graphId");
  requireStoreIdentifier(record.runId, "run.runId");
  requireStoreIdentifier(record.planRevision, "run.planRevision");
  requireStoreEpoch(record.startedAt, "run.startedAt");
}

/** Refuse a control write that violates the record model before it is stored. */
export function assertControlWriteShape(write: RunControlWrite): void {
  const decision = write.decision;
  const control = write.runControl;
  if (control !== undefined) {
    if (decision.graphId !== control.graphId || decision.runId !== control.runId) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the control decision names run " +
        JSON.stringify(decision.graphId + "/" + decision.runId) +
        " while the run control fact names " +
        JSON.stringify(control.graphId + "/" + control.runId) +
        " — the write was not made",
      );
    }
    if (decision.command !== control.command) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the control decision records " +
        JSON.stringify(decision.command) +
        " while the run control fact records " +
        JSON.stringify(control.command) +
        " — one write cannot record two commands, so nothing was written",
      );
    }
    requireStoreIdentifier(control.reason, "control.reason");
    requireStoreEpoch(control.decidedAt, "control.decidedAt");
    assertPrincipalShape(control.decidedBy, "control.decidedBy");
  }
  requireStoreIdentifier(decision.graphId, "control.graphId");
  requireStoreIdentifier(decision.runId, "control.runId");
  requireStoreIdentifier(decision.nodeId, "control.nodeId");
  requireStoreIdentifier(decision.attemptId, "control.attemptId");
  requireStoreIdentifier(decision.reason, "control.reason");
  requireStoreEpoch(decision.decidedAt, "control.decidedAt");
  assertPrincipalShape(decision.decidedBy, "control.decidedBy");
  if (control !== undefined) {
    // THE DECISION AND THE RUN FACT ARE TWO PROJECTIONS OF ONE TRUSTED FACT.
    // Same command for a different reason/time/principal would persist two
    // contradictory audit records in one transaction, so every shared field is
    // required to agree rather than re-derived silently.
    if (decision.reason !== control.reason) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the control decision records reason " +
        JSON.stringify(decision.reason) +
        " while the run control fact records " +
        JSON.stringify(control.reason) +
        " — one write cannot record two reasons, so nothing was written",
      );
    }
    if (decision.decidedAt !== control.decidedAt) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the control decision records decidedAt " +
        String(decision.decidedAt) +
        " while the run control fact records " +
        String(control.decidedAt) +
        " — one write cannot record two decision times, so nothing was written",
      );
    }
    const decisionSession = decision.decidedBy?.sessionId;
    const controlSession = control.decidedBy?.sessionId;
    const decisionAgent = decision.decidedBy?.agentId;
    const controlAgent = control.decidedBy?.agentId;
    if (decisionSession !== controlSession || decisionAgent !== controlAgent) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the control decision records principal " +
        JSON.stringify({ sessionId: decisionSession, agentId: decisionAgent }) +
        " while the run control fact records " +
        JSON.stringify({ sessionId: controlSession, agentId: controlAgent }) +
        " — one write cannot record two principals, so nothing was written",
      );
    }
  }
  // THE SUCCESSOR LINK IS PART OF THE RETRY'S SHAPE (the DDL's CHECK says the
  // same): a retry that named no successor could never answer which attempt it
  // minted, and a successor on another command would name an attempt that
  // command never created. The union makes both shapes unrepresentable to a
  // typed caller; the writer keeps its own check for a caller it cannot see,
  // and reads the link once so the two arms stay a matched pair.
  const successorAttemptId: string | undefined = decision.successorAttemptId;
  if (decision.command === "retry") {
    requireStoreIdentifier(successorAttemptId, "control.successorAttemptId");
  } else if (successorAttemptId !== undefined) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: the control decision records command " +
      JSON.stringify(decision.command) +
      " with successor attempt " +
      JSON.stringify(successorAttemptId) +
      " — only a retry mints an attempt, so nothing was written",
    );
  }
}

/** Refuse a re-execution decision that violates the record model. */
export function assertReexecutionShape(record: RunReexecutionRecord): void {
  requireStoreIdentifier(record.graphId, "reexecution.graphId");
  requireStoreIdentifier(record.runId, "reexecution.runId");
  requireStoreIdentifier(record.reason, "reexecution.reason");
  requireStoreEpoch(record.decidedAt, "reexecution.decidedAt");
  assertPrincipalShape(record.decidedBy, "reexecution.decidedBy");
  if (record.successorRunId !== undefined) {
    requireStoreIdentifier(record.successorRunId, "reexecution.successorRunId");
    requireStoreEpoch(record.successorStartedAt, "reexecution.successorStartedAt");
  } else if (record.successorStartedAt !== undefined) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: the re-execution decision of run " +
      JSON.stringify(record.runId) +
      " carries a successor start time without a successor run — nothing was written",
    );
  }
}

/** Refuse a principal that is not a session with an optional non-empty agent. */
export function assertPrincipalShape(
  principal: ControlPrincipalRecord | undefined,
  field: string,
): void {
  if (principal === undefined) return;
  const raw: unknown = principal;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: " +
      field +
      " is " +
      describeValue(raw) +
      ", not a principal record with a sessionId — the record was not written",
    );
  }
  requireStoreIdentifier(principal.sessionId, field + ".sessionId");
  if (
    principal.agentId !== undefined &&
    (typeof principal.agentId !== "string" || principal.agentId.length === 0)
  ) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: " +
      field +
      ".agentId is " +
      describeValue(principal.agentId) +
      ", not a non-empty agent — the record was not written",
    );
  }
}

/** Refuse a definition row that violates the record model before it is stored. */
export function assertDefinitionShape(record: GraphDefinitionRecord): void {
  requireStoreIdentifier(record.graphId, "definition.graphId");
  requireStoreIdentifier(record.declarationDigest, "definition.declarationDigest");
  requireStoreIdentifier(record.planRevision, "definition.planRevision");
  requireStoreEpoch(record.recordedAt, "definition.recordedAt");
}

/** Refuse an origin row that violates the record model before it is stored. */
export function assertOriginShape(
  graphId: string,
  origin: InvocationOriginRecord,
  now: number,
): void {
  requireStoreIdentifier(graphId, "origin.graphId");
  requireStoreIdentifier(origin.sessionId, "origin.sessionId");
  if (
    origin.agent !== undefined &&
    (typeof origin.agent !== "string" || origin.agent.length === 0)
  ) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: origin.agent is " + describeValue(origin.agent) + ", not a non-empty string — the origin was not written",
    );
  }
  requireStoreEpoch(now, "origin.updatedAt");
}

/** The explicit refusal the create-once rule needs. */
export function heldClaim(row: ExecutionBindingRecord): ExecutionClaim {
  return Object.freeze({ kind: "held" as const, row });
}

/**
 * The execution one `created` binding records, by the DDL's own invariant.
 *
 * `execution_id` is NOT NULL exactly for a `created` row, so it is read with the
 * store's refusing text reader; a row that says `created` without one is a
 * malformed row, not a binding without a name. The task id stays optional and
 * is normalized the way the write path normalizes it.
 */
export function readExecutionIdentity(
  entry: Record<string, unknown>,
  filePath: string,
  table: string,
): ExecutionIdentity {
  const executionId = readStoreText(entry, "execution_id", filePath, table);
  const taskId = entry["task_id"];
  return Object.freeze({
    executionId,
    ...(typeof taskId === "string" && taskId.length > 0 ? { taskId } : {}),
  });
}

/** One host execution identity, normalized (the task id only when it is named). */
export function identityOf(execution: ExecutionIdentity): ExecutionIdentity {
  return Object.freeze({
    executionId: execution.executionId,
    ...(typeof execution.taskId === "string" && execution.taskId.length > 0
      ? { taskId: execution.taskId }
      : {}),
  });
}

/** Why one confirmation was fenced, as host-authored (credential-free) text. */
export function fencedReason(
  row: ExecutionBindingRecord,
  ownerId: string,
  generation: number,
): string {
  if (row.ownerId !== ownerId) {
    return (
      "the row belongs to owner " +
      JSON.stringify(row.ownerId) +
      " and not to " +
      JSON.stringify(ownerId)
    );
  }
  if (row.generation !== generation) {
    return (
      "the row belongs to claim " +
      String(row.generation) +
      " of this owner and not to the presented claim " +
      String(generation)
    );
  }
  return (
    "the row is " +
    JSON.stringify(row.state) +
    ", not 'creating' — a confirmation records the execution a claim handed over"
  );
}

/**
 * The refusal one row carries, as the projection reads it, or nothing to add.
 *
 * The group is all-or-nothing: a row that names a refusal KIND without recording
 * when it happened (or the reverse) is a half-written record and is refused by
 * name. `refused_generation` is NULL when the refused write held no claim, and
 * the projection reports that as 0.
 */
export function refusalOf(
  entry: Record<string, unknown>,
  effect: StoreEffectKey,
  filePath: string,
  table: string,
): { readonly refused?: HostExecutionRefusal } {
  const kind = readOptionalStoreText(entry, "refused_kind", filePath, table);
  const at = readOptionalStoreEpoch(entry, "refused_at", filePath, table);
  if ((kind === undefined) !== (at === undefined)) {
    throw unreadableRecord(
      filePath,
      `the execution binding for effect ${JSON.stringify(effect.effectId)}`,
      `carries half a refusal record (kind ${describeValue(kind)}, at ${describeValue(at)})`,
      kind ?? at,
    );
  }
  if (kind === undefined || at === undefined) return Object.freeze({});
  if (
    kind !== "stale-confirmation" &&
    kind !== "conflicting-execution" &&
    kind !== "unproven-failure"
  ) {
    throw unreadableRecord(
      filePath,
      `the execution binding for effect ${JSON.stringify(effect.effectId)}`,
      `records refusal kind ${describeValue(kind)}, which this build does not write`,
      kind,
    );
  }
  const ownerId = readOptionalStoreText(entry, "refused_owner_id", filePath, table);
  if (ownerId === undefined) {
    throw unreadableRecord(
      filePath,
      `the execution binding for effect ${JSON.stringify(effect.effectId)}`,
      "records a refusal without the owner that asked",
      kind,
    );
  }
  const generation = readOptionalStoreInteger(entry, "refused_generation", filePath, table);
  if (generation !== undefined && generation < 1) {
    throw unreadableRecord(
      filePath,
      `the execution binding for effect ${JSON.stringify(effect.effectId)}`,
      `carries refusal generation ${String(generation)}, which is not a claim this store mints`,
      generation,
    );
  }
  const executionId = readOptionalStoreText(entry, "refused_execution_id", filePath, table);
  const count = readStoreInteger(entry, "refused_count", filePath, table);
  if (count < 0) {
    throw unreadableRecord(
      filePath,
      `the execution binding for effect ${JSON.stringify(effect.effectId)}`,
      `carries refusal count ${String(count)}, which is not a count this store records`,
      count,
    );
  }
  return Object.freeze({
    refused: Object.freeze({
      kind,
      ownerId,
      generation: generation ?? 0,
      ...(executionId === undefined ? {} : { executionId }),
      at,
      count,
    }),
  });
}

/** Decode one execution-binding row into the record the reader answers with. */
export function decodeExecutionRow(row: unknown, filePath: string): ExecutionBindingRecord {
  const table = GRAPH_STORE_TABLES.executions;
  const entry = asStoreRow(row, filePath, table);
  // The record is assembled in the FIELD ORDER this reader has always written,
  // so a row that reaches a JSON renderer keeps its exact key order; the
  // effect identity is read once and reused by the refusal checks below.
  const identity = {
    graphId: readStoreText(entry, "graph_id", filePath, table),
    effectId: readStoreText(entry, "effect_id", filePath, table),
    attemptId: readStoreText(entry, "attempt_id", filePath, table),
  };
  const subject = `the execution binding for effect ${JSON.stringify(identity.effectId)}`;
  const state = entry["state"];
  if (state !== "pending" && state !== "creating" && state !== "created") {
    throw unreadableRecord(
      filePath,
      subject,
      `carries state ${describeValue(state)}, which is not pending, creating or created`,
      state,
    );
  }
  const generation = readStoreInteger(entry, "owner_generation", filePath, table);
  if (generation < 1) {
    throw unreadableRecord(
      filePath,
      subject,
      `carries claim generation ${String(generation)}, which is not a claim this store mints`,
      generation,
    );
  }
  const releasedAt = readOptionalStoreEpoch(entry, "released_at", filePath, table);
  if (releasedAt !== undefined && state !== "pending") {
    throw malformedRowRefusal(
      filePath,
      `graph-store: ${subject} is ${state} and carries a release instant — a released claim is pending, so refusing to read it approximately`,
      state,
    );
  }
  const claim = {
    ownerId: readStoreText(entry, "owner_id", filePath, table),
    generation,
  };
  const release = {
    ...(releasedAt === undefined ? {} : { releasedAt }),
    ...refusalOf(entry, identity, filePath, table),
  };
  const times = {
    claimedAt: readStoreEpoch(entry, "claimed_at", filePath, table),
    updatedAt: readStoreEpoch(entry, "updated_at", filePath, table),
  };
  // THE STATE CARRIES THE PAYLOAD. The DDL relates the two with
  // `(state = 'created') = (execution_id IS NOT NULL)`, so this reader does
  // not re-derive "was an execution named?" from a nullable column: it reads
  // the identity on the arm that owns one, and refuses a row that contradicts
  // its own state instead of returning a record the union cannot describe.
  if (state === "created") {
    return Object.freeze({
      ...identity,
      state,
      ...claim,
      execution: readExecutionIdentity(entry, filePath, table),
      ...release,
      ...times,
    });
  }
  if (readOptionalStoreText(entry, "execution_id", filePath, table) !== undefined) {
    throw malformedRowRefusal(
      filePath,
      `graph-store: ${subject} is ${state} and still carries an execution id — only a created binding names an execution, so refusing to read it approximately`,
      entry["execution_id"],
    );
  }
  return Object.freeze({ ...identity, state, ...claim, ...release, ...times });
}

/** The absolute spelling of one store path, so two callers share one connection. */
export function resolvePath(filePath: string): string {
  return resolve(filePath);
}

/** Whether two origins name the same invocation. */
export function sameOrigin(
  left: InvocationOriginRecord,
  right: InvocationOriginRecord,
): boolean {
  return left.sessionId === right.sessionId && left.agent === right.agent;
}

export function readStoredApprovalGrant(
  row: Record<string, unknown>,
  path: string,
  table: string,
): ApprovalGrant {
  const parsed = readStoreJson(row, "authority", path, table);
  try {
    return readApprovalGrant(parsed);
  } catch (error) {
    throw malformedRowRefusal(
      path,
      "graph-store: approval authority is malformed (" + errorText(error) + ")",
      parsed,
    );
  }
}
