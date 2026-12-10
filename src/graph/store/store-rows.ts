import { resolve } from "node:path";
import { describeValue } from "../domain/reading.ts";
import { readApprovalGrant } from "../domain/approval.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStoreFormatError, GraphStoreWriteError } from "./errors.ts";
import { GRAPH_STORE_FORMAT_VERSION, GRAPH_STORE_TABLES } from "./schema.ts";
import type {
  ApprovalDecisionWrite,
  ApprovalRequestRecord,
  ApprovalRequestStatus,
  ControlCommandName,
  ControlDecisionRecord,
  ControlPrincipalRecord,
  RunControlRecord,
  RunControlWrite,
  RunIdentityRecord,
  RunReexecutionRecord,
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

// ── Row readers ─────────────────────────────────────────────────────────────

/** Read one row-shaped answer, or refuse what the driver returned instead. */
export function asStoreRow(value: unknown, path: string, table: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} is not a row — refusing to read it approximately`,
      value,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return value as Record<string, unknown>;
}

/** Read one TEXT column as a non-empty string. */
export function readStoreText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries ${column} as ${describeValue(value)}, not a non-empty string — refusing to read it approximately`,
      value,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return value;
}

/** Read one INTEGER column as epoch milliseconds. */
export function readStoreEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries ${column} as ${describeValue(value)}, not epoch milliseconds — refusing to read it approximately`,
      value,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return value;
}

/** Read one INTEGER column that is not a timestamp, or refuse it by name. */
export function readStoreInteger(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries ${column} as ${describeValue(value)}, not a safe integer — refusing to read it approximately`,
      value,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return value;
}

/** Read one JSON body column and parse its TEXT value. */
export function readStoreJson(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): unknown {
  const text = readStoreText(row, column, path, table);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries ${column} that is not readable JSON (${errorText(error)}) — refusing to read it approximately`,
      text,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
}

// ── Shape checks ────────────────────────────────────────────────────────────

/** Read one control-command column as the closed vocabulary this format writes. */
export function readControlCommand(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): ControlCommandName {
  const value = row[column];
  if (
    value === "failure" ||
    value === "cancel" ||
    value === "timeout" ||
    value === "retry" ||
    value === "budget-stop" ||
    value === "approval-request" ||
    value === "approve" ||
    value === "reject"
  ) {
    return value;
  }
  throw new GraphStoreFormatError(
    "malformed-row",
    path,
    `graph-store: a ${table} row of ${path} carries a control command of ${describeValue(value)}, which is not one this format records — refusing to read it approximately`,
    value,
    GRAPH_STORE_FORMAT_VERSION,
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
  const session = row[sessionColumn];
  const rawAgent = row[agentColumn];
  if (session === null || session === undefined) {
    if (rawAgent !== null && rawAgent !== undefined) {
      throw new GraphStoreFormatError(
        "malformed-row",
        path,
        `graph-store: a ${table} row of ${path} records an agent with no deciding session — refusing to read it approximately`,
        rawAgent,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    return {};
  }
  if (typeof session !== "string" || session.length === 0) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries ${sessionColumn} as ${describeValue(session)}, not a non-empty session — refusing to read it approximately`,
      session,
      GRAPH_STORE_FORMAT_VERSION,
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
      throw new GraphStoreFormatError(
        "malformed-row",
        path,
        `graph-store: a ${table} row of ${path} records a retry with no successor attempt — refusing to read it approximately`,
        successor,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    return Object.freeze({ ...fields, command, successorAttemptId });
  }
  if (successor !== null && successor !== undefined) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} records command ${command} with a successor attempt — refusing to read it approximately`,
      successor,
      GRAPH_STORE_FORMAT_VERSION,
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
      throw new GraphStoreFormatError(
        "malformed-row",
        path,
        `graph-store: a ${table} row of ${path} is pending yet carries a decision — refusing to read it approximately`,
        status,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
  } else if (decidedAt === undefined || decisionReason === undefined) {
    // ONE spelling of this refusal, in the reader that also proves the pair for
    // the terminal arms built below.
    readDecidedApproval(row, path, table, status);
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
    throw new GraphStoreFormatError("malformed-row", path,
      "approval request or decision violates its recorded authority", undefined, GRAPH_STORE_FORMAT_VERSION);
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
  // and a terminal one is built from the facts the checks above proved — the
  // decision pair is read back through the refusing reader, and an approved or
  // rejected row names the approver check 3 demanded.
  if (status === "pending") return Object.freeze({ ...head, status, ...tail });
  const decided = readDecidedApproval(row, path, table, status);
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
  throw new GraphStoreFormatError(
    "malformed-row",
    path,
    `graph-store: a ${table} row of ${path} is ${status} with no deciding approver — refusing to read it approximately`,
    status,
    GRAPH_STORE_FORMAT_VERSION,
  );
}

/**
 * The decision time and reason a NON-pending approval row must carry.
 *
 * The DDL's CHECKs relate both to the status, and the reader's own check
 * refuses a row that disagrees; reading them again THROUGH this function is what
 * lets the terminal arms be built from the values the check proved instead of
 * re-checking a nullable column at the construction site.
 */
export function readDecidedApproval(
  row: Record<string, unknown>,
  path: string,
  table: string,
  status: ApprovalRequestStatus,
): { readonly decidedAt: number; readonly decisionReason: string } {
  const decidedAt = readOptionalStoreEpoch(row, "decided_at", path, table);
  const decisionReason = readOptionalStoreText(row, "decision_reason", path, table);
  if (decidedAt === undefined || decisionReason === undefined) {
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} is ${status} with no decision time or reason — refusing to read it approximately`,
      status,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  return { decidedAt, decisionReason };
}

/** Read one approval status, or refuse a value this format does not write. */
export function readApprovalStatus(
  row: Record<string, unknown>,
  path: string,
  table: string,
): ApprovalRequestStatus {
  const value = row["status"];
  if (value === "pending" || value === "approved" || value === "rejected" || value === "expired") {
    return value;
  }
  throw new GraphStoreFormatError(
    "malformed-row",
    path,
    `graph-store: a ${table} row of ${path} carries an approval status of ${describeValue(value)}, which is not one this format records — refusing to read it approximately`,
    value,
    GRAPH_STORE_FORMAT_VERSION,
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
  readApprovalGrant(record.authority);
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
    throw new GraphStoreFormatError(
      "malformed-row",
      path,
      `graph-store: a ${table} row of ${path} carries a half-written successor (run id ${describeValue(successor)}, started at ${describeValue(startedAt)}) — refusing to read it approximately`,
      successor,
      GRAPH_STORE_FORMAT_VERSION,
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

/** Refuse a field that is not a non-empty identifier. */
export function requireStoreIdentifier(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new GraphStoreWriteError(
      "invalid-record",
      `graph-store: ${field} is ${describeValue(value)}, not a non-empty identifier — the record was not written`,
    );
  }
}

/** Refuse a timestamp that is not epoch milliseconds. */
export function requireStoreEpoch(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphStoreWriteError(
      "invalid-record",
      `graph-store: ${field} is ${describeValue(value)}, not epoch milliseconds (a safe integer) — the record was not written`,
    );
  }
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
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} carries half a refusal record (kind ${describeValue(kind)}, at ${describeValue(at)}) — refusing to read it approximately`,
      kind ?? at,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  if (kind === undefined || at === undefined) return Object.freeze({});
  if (
    kind !== "stale-confirmation" &&
    kind !== "conflicting-execution" &&
    kind !== "unproven-failure"
  ) {
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} records refusal kind ${describeValue(kind)}, which this build does not write — refusing to read it approximately`,
      kind,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const ownerId = readOptionalStoreText(entry, "refused_owner_id", filePath, table);
  if (ownerId === undefined) {
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} records a refusal without the owner that asked — refusing to read it approximately`,
      kind,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const generation = readOptionalStoreEpoch(entry, "refused_generation", filePath, table);
  const executionId = readOptionalStoreText(entry, "refused_execution_id", filePath, table);
  const count = readStoreEpoch(entry, "refused_count", filePath, table);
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

/** Read one nullable TEXT column, or `undefined` when SQL NULL. */
export function readOptionalStoreText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string | undefined {
  const value = row[column];
  if (value === null || value === undefined) return undefined;
  return readStoreText(row, column, path, table);
}

/** Read one nullable INTEGER column, or `undefined` when SQL NULL. */
export function readOptionalStoreEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number | undefined {
  const value = row[column];
  if (value === null || value === undefined) return undefined;
  return readStoreEpoch(row, column, path, table);
}

/** Decode one execution-binding row into the record the reader answers with. */
export function decodeExecutionRow(row: unknown, filePath: string): ExecutionBindingRecord {
  const entry = asStoreRow(row, filePath, GRAPH_STORE_TABLES.executions);
  const effect = {
    graphId: readStoreText(entry, "graph_id", filePath, GRAPH_STORE_TABLES.executions),
    effectId: readStoreText(entry, "effect_id", filePath, GRAPH_STORE_TABLES.executions),
    attemptId: readStoreText(entry, "attempt_id", filePath, GRAPH_STORE_TABLES.executions),
  };
  const table = GRAPH_STORE_TABLES.executions;
  const state = entry["state"];
  if (state !== "pending" && state !== "creating" && state !== "created") {
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} carries state ${describeValue(state)}, which is not pending, creating or created — refusing to read it approximately`,
      state,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const generation = readStoreEpoch(entry, "owner_generation", filePath, table);
  if (generation < 1) {
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} carries claim generation ${String(generation)}, which is not a claim this store mints — refusing to read it approximately`,
      generation,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  const releasedAt = readOptionalStoreEpoch(entry, "released_at", filePath, table);
  if (releasedAt !== undefined && state !== "pending") {
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} is ${state} and carries a release instant — a released claim is pending, so refusing to read it approximately`,
      state,
      GRAPH_STORE_FORMAT_VERSION,
    );
  }
  // The record is assembled in the FIELD ORDER this reader has always written,
  // so a row that reaches a JSON renderer keeps its exact key order; the three
  // pieces are read in the row's own column order as well.
  const identity = {
    graphId: readStoreText(entry, "graph_id", filePath, table),
    effectId: readStoreText(entry, "effect_id", filePath, table),
    attemptId: readStoreText(entry, "attempt_id", filePath, table),
  };
  const claim = {
    ownerId: readStoreText(entry, "owner_id", filePath, table),
    generation,
  };
  const release = {
    ...(releasedAt === undefined ? {} : { releasedAt }),
    ...refusalOf(entry, effect, filePath, table),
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
    throw new GraphStoreFormatError(
      "malformed-row",
      filePath,
      `graph-store: the execution binding for effect ${JSON.stringify(effect.effectId)} is ${state} and still carries an execution id — only a created binding names an execution, so refusing to read it approximately`,
      entry["execution_id"],
      GRAPH_STORE_FORMAT_VERSION,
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

export function readStoredApprovalGrant(row: Record<string, unknown>, path: string, table: string) {
  try {
    return readApprovalGrant(JSON.parse(readStoreText(row, "authority", path, table)));
  } catch {
    throw new GraphStoreFormatError("malformed-row", path, "approval authority is malformed", undefined, GRAPH_STORE_FORMAT_VERSION);
  }
}
