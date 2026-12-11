import { describeValue, hasExactKeys } from "../domain/reading.ts";
import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import {
  type AcceptedEventRecord,
  type ApprovalRequestRecord,
  type CommitResult,
  type ControlDecisionRecord,
  type EffectStatus,
  type EffectTransition,
  type GraphStateRecord,
  type PendingEffectRecord,
  type ReceiptRecord,
  type RunControlRecord,
  type SubmissionKey,
} from "../ledger/types.ts";
import { isArtifactId } from "./artifacts.ts";
import { GraphStoreWriteError } from "./errors.ts";
import {
  encodeAcceptedData,
  encodeJsonBody,
  encodePayload,
  encodeStateBody,
} from "./json.ts";
import type {
  AcceptedArtifact,
  AcceptedData,
  JsonValue,
} from "../domain/accepted.ts";
import { malformedRow } from "./format.ts";
import { asRow, readText, requireIdentifier } from "./row-readers.ts";
import { GRAPH_STORE_TABLES, STOPPING_CONTROL_COMMAND_SQL } from "./schema.ts";
import type { AcceptedResultRecord, GraphAcceptanceBatch } from "./records.ts";

// ── Row model ───────────────────────────────────────────────────────────────

function isNoRow(value: unknown): boolean {
  return value === undefined;
}

/** Read one INTEGER column as epoch milliseconds. */
function readEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw malformedRow(
      path,
      table,
      `${column} is ${describeValue(value)}, not epoch milliseconds (a safe integer)`,
    );
  }
  return value;
}

/** Read the `decision` column as the closed vocabulary. */
function readDecision(
  row: Record<string, unknown>,
  path: string,
): "accepted" | "rejected" {
  const value = row["decision"];
  if (value === "accepted" || value === "rejected") return value;
  throw malformedRow(
    path,
    GRAPH_STORE_TABLES.receipts,
    `decision is ${describeValue(value)}, not "accepted" or "rejected"`,
  );
}

/** Read the `status` column as the closed vocabulary. */
function readStatus(row: Record<string, unknown>, path: string): EffectStatus {
  const value = row["status"];
  if (
    value === "pending" ||
    value === "started" ||
    value === "done" ||
    value === "failed"
  ) {
    return value;
  }
  throw malformedRow(
    path,
    GRAPH_STORE_TABLES.pendingEffects,
    `status is ${describeValue(value)}, not pending, started, done or failed`,
  );
}

/** Read one JSON body column and parse its TEXT value. */
function readJsonBody(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): unknown {
  const text = readText(row, column, path, table);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw malformedRow(
      path,
      table,
      `${column} is not readable JSON (${errorText(error)})`,
    );
  }
}

/** Read the effect payload column. */
function readPayload(row: Record<string, unknown>, path: string): unknown {
  return readJsonBody(row, "payload", path, GRAPH_STORE_TABLES.pendingEffects);
}

/**
 * Read the accepted-results `payload` column as the explicit `AcceptedData`
 * envelope this format writes.
 *
 * THE ENVELOPE IS PART OF THE FORMAT, so a body that is not one of its two
 * members is a MALFORMED ROW rather than a value to guess at. A row written by
 * the previous format stores the bare payload; re-reading its `null` as
 * `{kind:"value", value:null}` would report an accepted value for a submission
 * that accepted none, which is exactly the distinction the envelope exists to
 * carry. The shape is checked EXACTLY — an unknown key is a reshape like any
 * other — and the value is a JSON value by construction, because it is what
 * `JSON.parse` produced.
 */
function readAcceptedData(
  row: Record<string, unknown>,
  path: string,
  table: string,
): AcceptedData {
  const body = readJsonBody(row, "payload", path, table);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw malformedRow(
      path,
      table,
      `payload is ${describeValue(body)}, not the accepted-data envelope this format writes ({"kind":"absent"} or {"kind":"value","value":…})`,
    );
  }
  const record = body as Record<string, unknown>;
  const kind = record["kind"];
  if (kind === "absent" && hasExactKeys(record, ["kind"])) {
    return Object.freeze({ kind: "absent" as const });
  }
  if (kind === "value" && hasExactKeys(record, ["kind", "value"])) {
    return Object.freeze({
      kind: "value" as const,
      value: record["value"] as JsonValue,
    });
  }
  throw malformedRow(
    path,
    table,
    "payload carries keys [" +
    Object.keys(record)
      .map((key) => JSON.stringify(key))
      .join(", ") +
    "] with kind " +
    describeValue(kind) +
    ", not the accepted-data envelope this format writes ({\"kind\":\"absent\"} or {\"kind\":\"value\",\"value\":…})",
  );
}

/** The fields one retained-artifact element defines, exactly. */
const RETAINED_ARTIFACT_KEYS: readonly string[] = Object.freeze([
  "ref",
  "artifactId",
  "digest",
  "size",
]);

/** The digest a content identity is built from, as this store publishes it. */
const RETAINED_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** What reading one element of the `artifacts` column produced. */
type RetainedArtifactReading =
  | { readonly kind: "read"; readonly artifact: AcceptedArtifact }
  | { readonly kind: "refused"; readonly detail: string };

/**
 * Read one element of the accepted-results `artifacts` column.
 *
 * THE ELEMENT SHAPE IS PART OF THE FORMAT. `ref` is the provenance a consumer
 * reports, `artifactId` is the content identity
 * {@link GraphStore.readAcceptedArtifact} resolves, and `digest`/`size` are the
 * bytes that identity was read as — so a value that is anything but exactly
 * those four fields, or that carries an identity this store could not have
 * published, is MALFORMED and its caller refuses it by name. The alternative
 * (asserting the declared `readonly AcceptedArtifact[]` over `JSON.parse`) hands
 * a fabricated revision to every downstream consumer and lets a bare
 * `TypeError` escape a store method whose contract is "every way this can fail
 * is a problem".
 */
function readRetainedArtifactElement(value: unknown): RetainedArtifactReading {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !hasExactKeys(value as Record<string, unknown>, RETAINED_ARTIFACT_KEYS)
  ) {
    return {
      kind: "refused",
      detail:
        `is ${describeValue(value)}, not the { ${RETAINED_ARTIFACT_KEYS.join(", ")} } ` +
        "record a retained artifact revision is",
    };
  }
  const record = value as Record<string, unknown>;
  const ref = record["ref"];
  const artifactId = record["artifactId"];
  const digest = record["digest"];
  const size = record["size"];
  if (typeof ref !== "string" || ref.length === 0) {
    return {
      kind: "refused",
      detail: "carries a ref that is not a non-empty string",
    };
  }
  if (!isArtifactId(artifactId)) {
    return {
      kind: "refused",
      detail:
        `carries artifactId ${describeValue(artifactId)}, not the sha256:<hex> ` +
        "content identity a retained revision is stored under",
    };
  }
  if (typeof digest !== "string" || !RETAINED_DIGEST_PATTERN.test(digest)) {
    return {
      kind: "refused",
      detail:
        `carries digest ${describeValue(digest)}, not 64 lowercase hex characters`,
    };
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    return {
      kind: "refused",
      detail:
        `carries size ${describeValue(size)}, not a non-negative safe integer`,
    };
  }
  return {
    kind: "read",
    artifact: Object.freeze({ ref, artifactId, digest, size }),
  };
}

/**
 * Read the accepted-results `artifacts` column as the retained revisions this
 * format writes, or `undefined` when the row retained none.
 *
 * ABSENT IS NOT AN EMPTY LIST, and both are preserved exactly as stored:
 * `undefined` is the field's documented "this acceptance retained nothing",
 * while `[]` is a list of zero revisions. The column is decoded ONCE and every
 * element is checked, mirroring {@link readAcceptedData} one function above — a
 * `payload` that is not the envelope, or an `artifacts` value that is not the
 * array of elements this format writes, is refused by name rather than handed
 * outward as a value the declared type promises.
 */
function readRetainedArtifacts(
  row: Record<string, unknown>,
  path: string,
  table: string,
): readonly AcceptedArtifact[] | undefined {
  if (row["artifacts"] === null || row["artifacts"] === undefined) {
    return undefined;
  }
  const body = readJsonBody(row, "artifacts", path, table);
  if (!Array.isArray(body)) {
    throw malformedRow(
      path,
      table,
      `artifacts is ${describeValue(body)}, not an array of retained artifact revisions`,
    );
  }
  const elements: readonly unknown[] = body;
  const artifacts: AcceptedArtifact[] = [];
  elements.forEach((element, index) => {
    const reading = readRetainedArtifactElement(element);
    if (reading.kind === "refused") {
      throw malformedRow(path, table, `artifacts[${index}] ${reading.detail}`);
    }
    artifacts.push(reading.artifact);
  });
  return Object.freeze(artifacts);
}

function toReceipt(
  row: Record<string, unknown>,
  path: string,
): ReceiptRecord {
  const table = GRAPH_STORE_TABLES.receipts;
  return {
    graphId: readText(row, "graph_id", path, table),
    attemptId: readText(row, "attempt_id", path, table),
    submissionId: readText(row, "submission_id", path, table),
    planRevision: readText(row, "plan_revision", path, table),
    proposalDigest: readText(row, "proposal_digest", path, table),
    decision: readDecision(row, path),
    committedAt: readEpoch(row, "committed_at", path, table),
  };
}

function toAcceptedEvent(
  row: Record<string, unknown>,
  path: string,
): AcceptedEventRecord {
  const table = GRAPH_STORE_TABLES.acceptedEvents;
  return {
    graphId: readText(row, "graph_id", path, table),
    attemptId: readText(row, "attempt_id", path, table),
    submissionId: readText(row, "submission_id", path, table),
    planRevision: readText(row, "plan_revision", path, table),
    outcomeId: readText(row, "outcome_id", path, table),
    acceptedAt: readEpoch(row, "accepted_at", path, table),
  };
}

function toGraphState(
  row: Record<string, unknown>,
  path: string,
): GraphStateRecord {
  const table = GRAPH_STORE_TABLES.graphState;
  const runId = readText(row, "run_id", path, table);
  return {
    graphId: readText(row, "graph_id", path, table),
    // The reserved id of a graph that never minted one is reported as ABSENT, not
    // as a run identity: the record model says "no run identity yet", and a reader
    // that received the reserved string could mistake it for a run it can address.
    ...(runId === UNMINTED_RUN_ID ? {} : { runId }),
    planRevision: readText(row, "plan_revision", path, table),
    body: readJsonBody(row, "body", path, table),
    updatedAt: readEpoch(row, "updated_at", path, table),
  };
}

function toPendingEffect(
  row: Record<string, unknown>,
  path: string,
): PendingEffectRecord {
  const table = GRAPH_STORE_TABLES.pendingEffects;
  const runId = readText(row, "run_id", path, table);
  return {
    graphId: readText(row, "graph_id", path, table),
    ...(runId === UNMINTED_RUN_ID ? {} : { runId }),
    effectId: readText(row, "effect_id", path, table),
    attemptId: readText(row, "attempt_id", path, table),
    kind: readText(row, "kind", path, table),
    payload: readPayload(row, path),
    createdAt: readEpoch(row, "created_at", path, table),
    status: readStatus(row, path),
  };
}

function toAcceptedResult(
  row: Record<string, unknown>,
  path: string,
): AcceptedResultRecord {
  const table = GRAPH_STORE_TABLES.acceptedResults;
  const artifacts = readRetainedArtifacts(row, path, table);
  return {
    graphId: readText(row, "graph_id", path, table),
    attemptId: readText(row, "attempt_id", path, table),
    planRevision: readText(row, "plan_revision", path, table),
    payload: readAcceptedData(row, path, table),
    ...(artifacts === undefined ? {} : { artifacts }),
    acceptedAt: readEpoch(row, "accepted_at", path, table),
  };
}

// ── Batch validation ────────────────────────────────────────────────────────
//
// The JSON representability and size gates this file applies live in
// `json.ts`; the batch rules below are the port's own record model.

/** Refuse a timestamp that is not epoch milliseconds. */
function requireEpoch(
  value: unknown,
  field: string,
  problem: "invalid-batch" | "invalid-graph-state" | "invalid-effect" | "invalid-record" = "invalid-batch",
  consequence = "the batch was not written",
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphStoreWriteError(
      problem,
      `acceptance-ledger: ${field} is ${describeValue(value)}, not epoch milliseconds (a safe integer) — ${consequence}`,
    );
  }
}

/**
 * Refuse a retained-artifact list this store could not read back.
 *
 * The READER's element rule is the format's, so the SAME rule runs at the write
 * boundary: a caller cannot commit a row that fails closed on the next read,
 * and the refusal names the offending element while the transaction can still
 * roll back. The list is returned unchanged — this validates, it does not
 * rebuild — so the encoder remains the only thing that turns it into text.
 */
function requireRetainedArtifacts(
  artifacts: readonly AcceptedArtifact[],
  attemptId: string,
): readonly AcceptedArtifact[] {
  artifacts.forEach((artifact, index) => {
    const reading = readRetainedArtifactElement(artifact);
    if (reading.kind === "refused") {
      throw new GraphStoreWriteError(
        "invalid-record",
        `acceptance-ledger: acceptedResult.artifacts[${index}] ${reading.detail} — the ` +
        `accepted result of attempt ${JSON.stringify(attemptId)} was not written`,
      );
    }
  });
  return artifacts;
}

/**
 * Validate one graph-state record against the record model BEFORE it is stored.
 *
 * A malformed record is refused with its own code, so it can never be confused
 * with a batch violation; the body itself is the encoder's question, not this
 * gate's.
 */
function assertGraphStateShape(record: GraphStateRecord): void {
  requireIdentifier(
    record.graphId,
    "graphState.graphId",
    "invalid-graph-state",
    "the state was not written",
  );
  requireIdentifier(
    record.planRevision,
    "graphState.planRevision",
    "invalid-graph-state",
    "the state was not written",
  );
  requireEpoch(
    record.updatedAt,
    "graphState.updatedAt",
    "invalid-graph-state",
    "the state was not written",
  );
}

/**
 * Validate one standalone effect record before it is stored as an INTENT.
 *
 * The record model is the port's, and the status rule is the batch's: an intent
 * write records work that has NOT begun, so a record that arrives `started` or
 * terminal is refused rather than stored — a caller that wants a transition
 * uses `markEffectStarted` / `markEffectDone` / `markEffectFailed`, which
 * carry the terminal guard this write deliberately does not have.
 */
function assertEffectShape(record: PendingEffectRecord): void {
  requireIdentifier(
    record.graphId,
    "effect.graphId",
    "invalid-effect",
    "the effect was not written",
  );
  requireIdentifier(
    record.effectId,
    "effect.effectId",
    "invalid-effect",
    "the effect was not written",
  );
  requireIdentifier(
    record.attemptId,
    "effect.attemptId",
    "invalid-effect",
    "the effect was not written",
  );
  requireIdentifier(
    record.kind,
    "effect.kind",
    "invalid-effect",
    "the effect was not written",
  );
  requireEpoch(
    record.createdAt,
    "effect.createdAt",
    "invalid-effect",
    "the effect was not written",
  );
  if (record.status !== "pending") {
    throw new GraphStoreWriteError(
      "invalid-effect",
      `acceptance-ledger: effect ${record.effectId} was offered as ${describeValue(record.status)} — an intent write records work that has not begun, so only a "pending" effect may be written here; a started or terminal effect is a transition, not an intent`,
    );
  }
}

/** Refuse a batch field that disagrees with the receipt it must describe. */
function requireSame(value: unknown, expected: string, field: string): void {
  if (value !== expected) {
    throw new GraphStoreWriteError(
      "invalid-batch",
      `acceptance-ledger: ${field} is ${describeValue(value)}, but the receipt names ${JSON.stringify(expected)} — a batch describes exactly ONE submission and was not written`,
    );
  }
}

/**
 * Validate the whole batch against the record model BEFORE any protocol rule
 * runs, so a malformed batch can never look like a replay, a conflict or a
 * settlement. Uniqueness is deliberately NOT checked here: the store's own
 * constraints are the authority, and a violation must fail the transaction.
 */
function assertBatchShape(batch: GraphAcceptanceBatch): void {
  const receipt = batch.receipt;
  requireIdentifier(receipt.graphId, "receipt.graphId");
  requireIdentifier(receipt.attemptId, "receipt.attemptId");
  requireIdentifier(receipt.submissionId, "receipt.submissionId");
  requireIdentifier(receipt.planRevision, "receipt.planRevision");
  requireIdentifier(receipt.proposalDigest, "receipt.proposalDigest");
  requireEpoch(receipt.committedAt, "receipt.committedAt");
  const decision =
    receipt.decision === "accepted" || receipt.decision === "rejected"
      ? receipt.decision
      : undefined;
  if (decision === undefined) {
    throw new GraphStoreWriteError(
      "invalid-batch",
      `acceptance-ledger: receipt.decision is ${describeValue(receipt.decision)}, not "accepted" or "rejected" — the batch was not written`,
    );
  }

  const event = batch.acceptedEvent;
  if (decision === "accepted" && event === undefined) {
    throw new GraphStoreWriteError(
      "invalid-batch",
      "acceptance-ledger: an accepted decision requires the accepted event it settles — a receipt without a settlement would record a decision while leaving the attempt open, so the batch was not written",
    );
  }
  if (decision === "rejected" && event !== undefined) {
    throw new GraphStoreWriteError(
      "invalid-batch",
      `acceptance-ledger: attempt ${receipt.attemptId} carries a rejected decision AND an accepted event — rejected proposals do not enter the accepted-event stream, so the batch was not written`,
    );
  }
  if (event !== undefined) {
    requireSame(event.graphId, receipt.graphId, "acceptedEvent.graphId");
    requireSame(event.attemptId, receipt.attemptId, "acceptedEvent.attemptId");
    requireSame(
      event.submissionId,
      receipt.submissionId,
      "acceptedEvent.submissionId",
    );
    requireSame(
      event.planRevision,
      receipt.planRevision,
      "acceptedEvent.planRevision",
    );
    requireIdentifier(event.outcomeId, "acceptedEvent.outcomeId");
    requireEpoch(event.acceptedAt, "acceptedEvent.acceptedAt");
  }

  // THE ACCEPTED RESULT ENTERS THE SAME BATCH under the same rule: only an
  // accepted decision has one, and it describes exactly the submission the
  // receipt names — otherwise a receipt and a result could commit for
  // different attempts in one transaction.
  const result = batch.acceptedResult;
  if (result !== undefined) {
    if (decision !== "accepted") {
      throw new GraphStoreWriteError(
        "invalid-batch",
        `acceptance-ledger: attempt ${receipt.attemptId} carries a rejected decision AND an accepted result — a rejected proposal stores no result, so the batch was not written`,
      );
    }
    requireIdentifier(result.graphId, "acceptedResult.graphId");
    requireIdentifier(result.attemptId, "acceptedResult.attemptId");
    requireIdentifier(result.planRevision, "acceptedResult.planRevision");
    requireEpoch(result.acceptedAt, "acceptedResult.acceptedAt");
    requireSame(result.graphId, receipt.graphId, "acceptedResult.graphId");
    requireSame(result.attemptId, receipt.attemptId, "acceptedResult.attemptId");
    requireSame(
      result.planRevision,
      receipt.planRevision,
      "acceptedResult.planRevision",
    );
  }

  for (const effect of batch.effects ?? []) {
    requireIdentifier(effect.effectId, "effect.effectId");
    requireIdentifier(effect.kind, `effect ${effect.effectId}.kind`);
    requireSame(effect.graphId, receipt.graphId, `effect ${effect.effectId}.graphId`);
    requireSame(
      effect.attemptId,
      receipt.attemptId,
      `effect ${effect.effectId}.attemptId`,
    );
    requireEpoch(effect.createdAt, `effect ${effect.effectId}.createdAt`);
    if (effect.status !== "pending") {
      throw new GraphStoreWriteError(
        "invalid-batch",
        `acceptance-ledger: effect ${effect.effectId} enters the batch as ${describeValue(effect.status)} — an acceptance batch writes PENDING effects only; a started or terminal effect is a transition, not part of the commit`,
      );
    }
  }
}

/**
 * The `controlled` verdict for one run-control fact.
 *
 * ONE owner of the wording, so the fast-path read and the atomic guard's
 * post-refusal classification refuse a batch in the same words and a caller
 * cannot tell which of the two answered.
 */
function controlledVerdict(control: RunControlRecord): CommitResult {
  return {
    kind: "controlled",
    control,
    reason:
      `run ${control.runId} of graph ${control.graphId} was stopped by the trusted control command ` +
      `${control.command} (${control.reason}) before this submission committed — a controlled run ` +
      "accepts nothing, so no receipt, accepted event, state advance or successor effect was written",
  };
}

/**
 * The `superseded` verdict for one attempt a trusted retry replaced.
 *
 * ONE owner of the wording, exactly like {@link controlledVerdict}, so the fast
 * path and the guarded write refuse a batch in the same words.
 */
function supersededVerdict(decision: ControlDecisionRecord): CommitResult {
  return {
    kind: "superseded",
    decision,
    reason:
      `attempt ${decision.attemptId} of node ${decision.nodeId} in graph ${decision.graphId} was ` +
      `SUPERSEDED by the trusted retry decided at ${String(decision.decidedAt)} (${decision.reason}) ` +
      "before this submission committed — a superseded attempt accepts nothing, so no receipt, " +
      "accepted event, state advance or successor effect was written; its successor carries the " +
      "node forward",
  };
}


/**
 * The `attempt-stopped` verdict for one attempt a trusted STOPPING control
 * decision ended (P3 item 1).
 *
 * ONE owner of the wording, exactly like {@link controlledVerdict} and
 * {@link supersededVerdict}, so the acceptance fast path and the guarded write
 * refuse a batch in the same words. The text is explicit that the RUN is not
 * what stopped: a node-scoped `failure`/`timeout` ends one attempt while its
 * siblings keep executing, and only a run-wide command or a successor-minting
 * `retry` moves the attempt on.
 */
function attemptStoppedVerdict(decision: ControlDecisionRecord): CommitResult {
  return {
    kind: "attempt-stopped",
    decision,
    reason:
      `attempt ${decision.attemptId} of node ${decision.nodeId} in graph ${decision.graphId} was ` +
      `STOPPED by the trusted control command ${decision.command} decided at ` +
      `${String(decision.decidedAt)} (${decision.reason}) before this submission committed — a ` +
      "stopped attempt accepts nothing, and the RUN itself is not stopped: its other attempts " +
      "keep executing and still settle, while this one is carried forward only by a `retry` of " +
      "its node or is closed by a run-wide `cancel`/`budget-stop`, so no receipt, accepted " +
      "event, state advance or successor effect was written for it",
  };
}

/**
 * The `approval-blocked` verdict for an attempt paused on a request that is not
 * `approved` (P3 item 3).
 *
 * ONE owner of the wording, exactly like {@link controlledVerdict}, so the fast
 * path and the guarded write refuse a batch in the same words. The text names
 * the request's own status and deadline and says what opens the gate, so a
 * worker reading the refusal knows the repair is a DECISION, which a submitted
 * payload can never be (§3.4).
 */
function approvalBlockedVerdict(request: ApprovalRequestRecord): CommitResult {
  const gate =
    request.status === "approved"
      ? "is approved"
      : request.status === "pending"
        ? "is still pending"
        : "was " + request.status;
  return {
    kind: "approval-blocked",
    request,
    reason:
      `attempt ${request.attemptId} of node ${request.nodeId} in graph ${request.graphId} is PAUSED on ` +
      `a trusted approval request (${request.reason}) raised at ${String(request.requestedAt)} that ${gate}` +
      " — approval is CONTROL, not an outcome, so no submitted payload can satisfy it and no receipt, " +
      "accepted event, state advance or successor effect was written; only an `approved` decision by " +
      `session ${request.approverSessionId} opens the gate`,
  };
}

/**
 * The `run-superseded` verdict for a batch whose attempt belongs to a run the
 * graph has replaced — or to the reserved PRE-RUN generation, which is closed
 * the moment the graph holds a run identity.
 *
 * ONE owner of the wording, exactly like {@link controlledVerdict} and
 * {@link supersededVerdict}, so the acceptance fast path and the caller of the
 * guarded write refuse a batch in the same words.
 */
function supersededRunVerdict(
  graphId: string,
  attemptId: string,
  runId: string,
): CommitResult {
  const belongs =
    runId === UNMINTED_RUN_ID
      ? "was filed under the reserved pre-run generation (no run identity), which the graph " +
      "has SUPERSEDED with a later run"
      : `belongs to run ${runId}, which the graph has SUPERSEDED with a later run`;
  return {
    kind: "run-superseded",
    runId,
    reason:
      `attempt ${attemptId} of graph ${graphId} ${belongs} — a closed run's attempts accept ` +
      "nothing, so no receipt, accepted event, accepted result or state advance was written; " +
      "the successor run carries the graph forward",
  };
}

/**
 * The `refused` transition of an effect row that is already terminal.
 *
 * ONE owner of the wording, so the fast-path read and the post-refusal
 * classification of {@link LedgerTables.transitionEffect} answer in the same
 * words.
 */
function terminalEffectRefusal(
  graphId: string,
  effect: PendingEffectRecord,
  next: EffectStatus,
): EffectTransition {
  return {
    kind: "refused",
    reason:
      `effect ${effect.effectId} of graph ${graphId} is ${effect.status} and terminal — a settled effect is never rewound to ${next}; ` +
      "new work gets a new effect id, and nothing was written",
    effect,
  };
}

/**
 * The `refused` transition of an effect whose run — or whose reserved PRE-RUN
 * generation — the graph has replaced.
 *
 * ONE owner of the wording, so the fast-path read and the post-refusal
 * classification of {@link LedgerTables.transitionEffect} answer in the same
 * words. The refused row is returned as it stands, so the caller can see the
 * status it kept.
 */
function closedRunEffectRefusal(
  graphId: string,
  effect: PendingEffectRecord,
  currentRunId: string,
): EffectTransition {
  const belongs =
    effect.runId === undefined
      ? "was filed under the reserved pre-run generation (no run identity), which the graph has " +
      `SUPERSEDED with run ${currentRunId}`
      : `belongs to run ${effect.runId}, which the graph has SUPERSEDED with run ${currentRunId}`;
  return {
    kind: "refused",
    reason:
      `effect ${effect.effectId} of graph ${graphId} ${belongs} — a closed run's effects are ` +
      `immutable, so nothing was written and the row stays ${effect.status}`,
    effect,
  };
}

/**
 * The run id a row is filed under when the graph holds NO run identity.
 *
 * The run surface is OPTIONAL on this port (the acceptance core is usable
 * without it), so a substrate that never minted a run — a focused test double, a
 * ledger used for acceptance alone — still writes its state and effects. The id
 * is RESERVED and can never be minted by a run: `readRun`/\`readRunOf\` are
 * keyed on the run table, so this value addresses the graph's one implicit run
 * and nothing else. A graph that DOES have a run identity never sees it: every
 * write is then resolved to the current run by {@link LedgerTables.writeRunIdOf}.
 */
const UNMINTED_RUN_ID = "run:unminted";

// ── The tables ──────────────────────────────────────────────────────────────

/**
 * The acceptance-ledger tables ON the unified store's connection.
 *
 * One instance per store. Every method is synchronous (the driver's
 * transaction commits synchronously) and every compound write goes through
 * `join`, which opens the single transaction only when the caller has none.
 */
export class LedgerTables {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly join: <R>(work: () => R) => R;
  /**
   * The graph's RUN-LEVEL control fact, read through the store that owns the
   * run tables. Injected rather than re-queried here so the SQL of
   * `graph_runs` keeps ONE owner and this class only asks the question it
   * needs answered inside the acceptance transaction (P3 item 1).
   */
  private readonly readRunControl: (graphId: string) => RunControlRecord | undefined;
  /**
   * The graph's CURRENT run id, read through the store that owns the run
   * tables. Every effect and state row is filed under it (P3 item 2), and the
   * resolution happens inside the WRITING transaction, so a row can never be
   * committed without the run it belongs to.
   */
  private readonly readCurrentRunId: (graphId: string) => string | undefined;
  /**
   * The `retry` decision that SUPERSEDED one attempt, if any (P3 item 2), read
   * through the store that owns the control table for the same reason: the
   * acceptance core needs the fact inside the transaction that refuses the
   * batch, and the SQL of `graph_control_decisions` keeps ONE owner.
   */
  private readonly readSupersedingRetry: (
    graphId: string,
    attemptId: string,
  ) => ControlDecisionRecord | undefined;
  /**
   * The STOPPING control decision that ended one attempt, if any (P3 item 1),
   * read through the store that owns the control table. Injected for the same
   * reason the fact above is: the acceptance core needs the row inside the
   * transaction that refuses the batch, and the SQL of
   * `graph_control_decisions` keeps ONE owner. Its command list is GENERATED
   * from `STOPPING_CONTROL_COMMANDS`, the one owner of the classification.
   */
  private readonly readStoppingDecision: (
    graphId: string,
    attemptId: string,
  ) => ControlDecisionRecord | undefined;
  /**
   * The approval request that BLOCKS one attempt's acceptance, if any (P3 item
   * 3), read through the store that owns the approval table. Injected for the
   * same reason the two facts above are: the acceptance core needs the row
   * inside the transaction that refuses the batch, and the SQL of
   * `graph_approval_requests` keeps ONE owner. An `approved` request is NOT a
   * block and is answered `undefined`.
   */
  private readonly readBlockingApproval: (
    graphId: string,
    attemptId: string,
  ) => ApprovalRequestRecord | undefined;

  constructor(
    db: DatabaseDriver,
    filePath: string,
    join: <R>(work: () => R) => R,
    readRunControl: (graphId: string) => RunControlRecord | undefined,
    readCurrentRunId: (graphId: string) => string | undefined,
    readSupersedingRetry: (
      graphId: string,
      attemptId: string,
    ) => ControlDecisionRecord | undefined,
    readStoppingDecision: (
      graphId: string,
      attemptId: string,
    ) => ControlDecisionRecord | undefined,
    readBlockingApproval: (
      graphId: string,
      attemptId: string,
    ) => ApprovalRequestRecord | undefined,
  ) {
    this.db = db;
    this.filePath = filePath;
    this.join = join;
    this.readRunControl = readRunControl;
    this.readCurrentRunId = readCurrentRunId;
    this.readSupersedingRetry = readSupersedingRetry;
    this.readStoppingDecision = readStoppingDecision;
    this.readBlockingApproval = readBlockingApproval;
  }

  /**
   * The run one effect or state row is filed under: the record's own `runId`
   * when it carries one, otherwise the graph's CURRENT run — and a graph with no
   * run identity, or a record aimed at a run that is no longer current, is
   * REFUSED by name.
   *
   * WHY REFUSING IS THE ONLY HONEST ANSWER. A run-scoped store exists so a
   * superseded run's rows stay exactly as they were: writing a state or an
   * effect against a run the graph no longer addresses would either create a row
   * under an id nobody can reach, or overwrite the position of a run whose
   * receipts are still the authority for what it accepted. A row with no run at
   * all is not "unscoped", it is unaddressable — and the run identity is minted
   * inside the same transaction that writes the first of these rows, so a
   * legitimate writer always has one.
   */
  private writeRunIdOf(graphId: string, explicit: string | undefined): string {
    const current = this.readCurrentRunId(graphId);
    if (current === undefined) {
      // NO RUN IDENTITY YET. The run surface is OPTIONAL on this port — the
      // acceptance core is usable without it — so a substrate that never minted a
      // run still writes its rows, under the record's own run when it names one
      // and under the reserved {@link UNMINTED_RUN_ID} otherwise. No reader ever
      // treats the reserved value as a run: `readRunOf` answers `undefined` for it,
      // and the graph-only reads answer the graph's only (implicit) run.
      return explicit ?? UNMINTED_RUN_ID;
    }
    if (explicit !== undefined && explicit !== current) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "acceptance-ledger: run " +
        JSON.stringify(explicit) +
        " of graph " +
        JSON.stringify(graphId) +
        " is not the graph's CURRENT run (" +
        JSON.stringify(current) +
        ") — a superseded run's state and effects are immutable, so the write was refused " +
        "and nothing was written",
      );
    }
    return current;
  }

  // ── Commit ────────────────────────────────────────────────────────────────

  /**
   * Classify a batch refused because ONE attempt carries a STOPPING control
   * decision: `controlled` when the RUN stands stopped, `attempt-stopped` when
   * only the ATTEMPT is.
   *
   * WHY THE RUN FACT IS RE-READ AFTER THE DECISION. `commitAccepted` reads the
   * two facts as two statements, never in one snapshot, and a run-wide
   * `cancel`/`budget-stop` commits the decision AND the run fact it claims in
   * ONE transaction (`writeControlDecision`): the attempt's decision can
   * therefore be visible in the very next statement after a run-control read
   * that answered "none". Classifying from that stale read would answer
   * `attempt-stopped` for a stopped RUN — a verdict whose reason says the run's
   * other attempts keep executing, which is false from the moment the command
   * committed. Reading the run fact AFTER the decision makes both classification
   * sites (the fast path and the re-read that classifies a guarded write) agree
   * with the fact that stands: the fact read second decides the code.
   *
   * A NODE-SCOPED `failure`/`timeout` STILL ANSWERS `attempt-stopped`: it claims
   * no run fact, so the re-read finds none and the attempt keeps the
   * attempt-level verdict — including for an attempt of a SUPERSEDED run, whose
   * own stop is reported as the attempt's fact because `readRunControl` answers
   * the graph's CURRENT run.
   *
   * `undefined` means the attempt carries no stopping decision at all, so the
   * caller falls through to the checks that follow exactly as before.
   */
  private stoppingVerdict(graphId: string, attemptId: string): CommitResult | undefined {
    const stopped = this.readStoppingDecision(graphId, attemptId);
    if (stopped === undefined) return undefined;
    const control = this.readRunControl(graphId);
    if (control !== undefined) return controlledVerdict(control);
    return attemptStoppedVerdict(stopped);
  }

  /**
   * Commit one acceptance batch atomically.
   *
   * The protocol rules are evaluated in this order — replay, conflict,
   * settled, controlled — and only a batch that clears all four reaches the
   * write. The write itself runs inside ONE transaction and the verdict is
   * returned only after that transaction committed; a refusal inside it
   * propagates as a {@link GraphStoreWriteError} with nothing persisted.
   */
  commitAccepted(batch: GraphAcceptanceBatch): CommitResult {
    assertBatchShape(batch);
    const receipt = batch.receipt;

    const existing = this.lookupReceipt(receipt);
    // A REJECTION IS OPEN UNTIL AN ACCEPTED EVENT EXISTS (GE-04). A rejected
    // decision wrote a receipt — the durable record of that decision — but it
    // settled nothing, and the repair for a failing artifact, command or schema
    // gate often changes facts OUTSIDE the proposal. Replaying the stale
    // rejection forever would block that repair for the same proposal content.
    // Therefore an ACCEPTED conclusion for the same submission key/digest may
    // supersede a prior rejection while no accepted event exists for the
    // attempt; once accepted, the receipt stays idempotent (replayed), and a
    // fresh rejection after acceptance still replays the accepted receipt.
    if (existing !== undefined) {
      if (existing.proposalDigest !== receipt.proposalDigest) {
        return {
          kind: "conflict",
          reason:
            `submission (graph ${receipt.graphId}, attempt ${receipt.attemptId}, submission ${receipt.submissionId}) ` +
            `is already committed with proposal digest ${existing.proposalDigest}, and this batch carries ${receipt.proposalDigest} — ` +
            "a submission key is bound to the proposal committed under it, and nothing was written",
        };
      }
      if (existing.decision === "accepted" || receipt.decision === "rejected") {
        return { kind: "replayed", receipt: existing };
      }
    }
    const replacingRejected =
      existing !== undefined &&
      existing.decision === "rejected" &&
      receipt.decision === "accepted";

    const settlement = this.selectAcceptedEvent(
      receipt.graphId,
      receipt.attemptId,
    );
    if (settlement !== undefined) {
      return {
        kind: "settled",
        reason:
          `attempt ${receipt.attemptId} of graph ${receipt.graphId} already settled on submission ${settlement.submissionId} ` +
          `with outcome ${settlement.outcomeId} — a distinct terminal submission is refused and nothing was written`,
      };
    }

    // CONTROL IS NOT OUTCOME (P3 item 1, plan §3.4). An acceptance for a run a
    // trusted command STOPPED commits nothing. This read is the FAST PATH: a
    // run already known to carry a control fact refuses the batch without
    // opening a write transaction, and a control fact is never cleared, so its
    // verdict cannot go stale. It is NOT the guarantee — the authoritative
    // check is the FIRST STATEMENT of the batch write below, inside the same
    // atomic boundary as the rows it guards (see {@link writeBatch}).
    const control = this.readRunControl(receipt.graphId);
    if (control !== undefined) return controlledVerdict(control);
    // A SUPERSEDED ATTEMPT ACCEPTS NOTHING (P3 item 2). Same shape as the
    // control fast path: the fact is never cleared, so a decision read here
    // cannot go stale, and the authoritative check is the second `WHERE NOT
    // EXISTS` of the batch write below.
    const superseded = this.readSupersedingRetry(receipt.graphId, receipt.attemptId);
    if (superseded !== undefined) return supersededVerdict(superseded);
    // A STOPPED ATTEMPT ACCEPTS NOTHING (P3 item 1). A node-scoped `failure`
    // or `timeout` ends ONE attempt and a run-wide `cancel`/`budget-stop` ends
    // the run while recording a decision on each in-flight attempt: in every
    // case the named attempt accepts nothing afterwards. Same shape as the
    // checks around it — a stopping decision is never cleared, so a fact read
    // here cannot go stale, and the authoritative check is the fifth `WHERE NOT
    // EXISTS` of the batch write below. The run-control check above stays FIRST
    // on purpose: a run-wide stop answers `controlled`, so `cancel` and
    // `budget-stop` keep their own named verdict. THE CLASSIFICATION IS
    // {@link stoppingVerdict}, which reads the run fact again AFTER the
    // decision: the two reads are not one snapshot, so a run-wide command that
    // claimed the run between the check above and this line would otherwise be
    // answered `attempt-stopped` — a verdict whose reason says the run keeps
    // executing, which stops being true the instant that command commits.
    const stopped = this.stoppingVerdict(receipt.graphId, receipt.attemptId);
    if (stopped !== undefined) return stopped;
    // A CLOSED RUN ACCEPTS NOTHING (P3 item 2, the re-execution). An attempt
    // that belongs to a run the graph has SUPERSEDED can never settle: its
    // result would be a new terminal fact about a run whose receipts are already
    // the record of what that run accepted. Same shape as the two checks above —
    // a run never becomes current again, so a fact read here cannot go stale, and
    // the authoritative check is the third `WHERE NOT EXISTS` of the batch write
    // below.
    const closedRun = this.supersededRunOf(receipt.graphId, receipt.attemptId);
    if (closedRun !== undefined) {
      return supersededRunVerdict(receipt.graphId, receipt.attemptId, closedRun);
    }
    // AN ATTEMPT PAUSED ON A TRUSTED APPROVAL ACCEPTS NOTHING (P3 item 3). Same
    // shape as the five checks above: the row's status never becomes MORE
    // permissive on its own (only a recorded decision moves it, and a decision is
    // terminal once taken), so a block read here cannot go stale into an
    // acceptance, and the authoritative check is the fourth `WHERE NOT EXISTS` of
    // the batch write below.
    const blocked = this.readBlockingApproval(receipt.graphId, receipt.attemptId);
    if (blocked !== undefined) return approvalBlockedVerdict(blocked);

    const write = (): CommitResult => {
      if (!this.writeBatch(batch, replacingRejected)) {
        const racedReceipt = this.lookupReceipt(receipt);
        if (racedReceipt !== undefined) {
          if (racedReceipt.proposalDigest !== receipt.proposalDigest) {
            return {
              kind: "conflict",
              reason:
                `submission (graph ${receipt.graphId}, attempt ${receipt.attemptId}, submission ${receipt.submissionId}) ` +
                `is already committed with proposal digest ${racedReceipt.proposalDigest}, and this batch carries ${receipt.proposalDigest} — ` +
                "a submission key is bound to the proposal committed under it, and nothing was written",
            };
          }
          if (racedReceipt.decision === "accepted" || receipt.decision === "rejected") {
            return { kind: "replayed", receipt: racedReceipt };
          }
        }
        // THE GUARD REFUSED THE BATCH: the run carried no control fact, the
        // attempt carried no superseding retry and no stopping decision when the
        // fast path read them, and the guarded write found one — a command
        // committed in that window. The verdict is classified from the COMMITTED
        // store (the facts this transaction can see), never assumed from the
        // refusal, and NOTHING of the batch was written.
        const raced = this.readRunControl(receipt.graphId);
        if (raced !== undefined) return controlledVerdict(raced);
        const retried = this.readSupersedingRetry(receipt.graphId, receipt.attemptId);
        if (retried !== undefined) return supersededVerdict(retried);
        // The same classification the fast path uses, so the two sites cannot
        // disagree about the two facts they read: the run fact is read AFTER
        // the decision, and a run-wide stop that claimed the run in between is
        // answered `controlled` here too.
        const racedStop = this.stoppingVerdict(receipt.graphId, receipt.attemptId);
        if (racedStop !== undefined) return racedStop;
        const racedRun = this.supersededRunOf(receipt.graphId, receipt.attemptId);
        if (racedRun !== undefined) {
          return supersededRunVerdict(receipt.graphId, receipt.attemptId, racedRun);
        }
        const racedApproval = this.readBlockingApproval(receipt.graphId, receipt.attemptId);
        if (racedApproval !== undefined) return approvalBlockedVerdict(racedApproval);
        throw new GraphStoreWriteError(
          "invalid-record",
          "acceptance-ledger: the batch write for graph " +
          JSON.stringify(receipt.graphId) +
          " was refused by the run-control, supersession, attempt-stop, closed-run or approval " +
          "guard, but the store holds none of those facts for that graph and attempt — the " +
          "guarded write and the store disagree, so the batch was rolled back and no verdict is " +
          "reported",
        );
      }
      return { kind: "committed", receipt };
    };
    // A commit issued inside a caller's transaction joins it: opening a second
    // transaction here would either be refused by the driver or, worse, commit
    // the batch before the caller's other writes did.
    return this.join(write);
  }

  /**
   * Write the receipt, the accepted event, the accepted result and every
   * pending effect — and answer whether the batch actually landed.
 */
  private writeBatch(batch: GraphAcceptanceBatch, replacingRejected = false): boolean {
    try {
      const receipt = batch.receipt;
      if (replacingRejected) {
        // Supersede a prior rejection in place, guarded by the SAME run,
        // supersession, closed-run, approval and stopping conditions as the
        // insert below, plus: the row must still be the rejected receipt with
        // this exact digest and no accepted event for the attempt may exist.
        // The guarded UPDATE changes no row when any condition fails, so
        // nothing of the replacement (or of the batch) is written.
        this.db.run(
          `UPDATE ${GRAPH_STORE_TABLES.receipts}
             SET plan_revision = ?, proposal_digest = ?, decision = ?, committed_at = ?
           WHERE graph_id = ? AND attempt_id = ? AND submission_id = ?
             AND decision = 'rejected' AND proposal_digest = ?
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.acceptedEvents}
               WHERE graph_id = ? AND attempt_id = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.runs}
               WHERE graph_id = ? AND control_command IS NOT NULL
                 AND run_id = (
                   SELECT run_id FROM ${GRAPH_STORE_TABLES.runs}
                   WHERE graph_id = ? ORDER BY run_seq DESC LIMIT 1
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? AND attempt_id = ? AND command = 'retry'
             )
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.pendingEffects}
               WHERE graph_id = ? AND attempt_id = ?
                 AND run_id <> (
                   SELECT run_id FROM ${GRAPH_STORE_TABLES.runs}
                   WHERE graph_id = ? ORDER BY run_seq DESC LIMIT 1
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND attempt_id = ? AND status <> 'approved'
             )
             AND NOT EXISTS (
               SELECT 1 FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? AND attempt_id = ?
                 AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
             )`,
          receipt.planRevision,
          receipt.proposalDigest,
          receipt.decision,
          receipt.committedAt,
          receipt.graphId,
          receipt.attemptId,
          receipt.submissionId,
          receipt.proposalDigest,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          receipt.graphId,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          receipt.attemptId,
        );
      } else {
        this.db.run(
          `INSERT INTO ${GRAPH_STORE_TABLES.receipts}
             (graph_id, attempt_id, submission_id, plan_revision, proposal_digest, decision, committed_at)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.runs}
             WHERE graph_id = ? AND control_command IS NOT NULL
               AND run_id = (
                 SELECT run_id FROM ${GRAPH_STORE_TABLES.runs}
                 WHERE graph_id = ? ORDER BY run_seq DESC LIMIT 1
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.controlDecisions}
             WHERE graph_id = ? AND attempt_id = ? AND command = 'retry'
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.pendingEffects}
             WHERE graph_id = ? AND attempt_id = ?
               AND run_id <> (
                 SELECT run_id FROM ${GRAPH_STORE_TABLES.runs}
                 WHERE graph_id = ? ORDER BY run_seq DESC LIMIT 1
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.approvalRequests}
             WHERE graph_id = ? AND attempt_id = ? AND status <> 'approved'
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${GRAPH_STORE_TABLES.controlDecisions}
             WHERE graph_id = ? AND attempt_id = ?
               AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
           )`,
          receipt.graphId,
          receipt.attemptId,
          receipt.submissionId,
          receipt.planRevision,
          receipt.proposalDigest,
          receipt.decision,
          receipt.committedAt,
          receipt.graphId,
          receipt.graphId,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          receipt.attemptId,
          receipt.graphId,
          // The approval guard: the attempt's request, if any.
          receipt.graphId,
          receipt.attemptId,
          // The stopping guard: the attempt's own stopping decision, if any. Its
          // command list is generated from `STOPPING_CONTROL_COMMANDS`, the one
          // owner of the classification.
          receipt.graphId,
          receipt.attemptId,
        );
      }
      // A conditional write that matched nothing changed no row. A PRIMARY KEY
      // violation is NOT this case: the guard passing means the row was
      // selected, and a duplicate key throws and rolls the batch back instead.
      if (this.changes() === 0) return false;
      const event = batch.acceptedEvent;
      if (event !== undefined) {
        this.db.run(
          `INSERT INTO ${GRAPH_STORE_TABLES.acceptedEvents}
             (graph_id, attempt_id, submission_id, plan_revision, outcome_id, accepted_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          event.graphId,
          event.attemptId,
          event.submissionId,
          event.planRevision,
          event.outcomeId,
          event.acceptedAt,
        );
      }
      const result = batch.acceptedResult;
      if (result !== undefined) {
        this.writeAcceptedResult(result);
      }
      for (const effect of batch.effects ?? []) {
        const effectRunId = this.writeRunIdOf(effect.graphId, effect.runId);
        this.db.run(
          `INSERT INTO ${GRAPH_STORE_TABLES.pendingEffects}
             (graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          effect.graphId,
          effectRunId,
          effect.effectId,
          effect.attemptId,
          effect.kind,
          encodePayload(effect.payload, effect.effectId),
          effect.createdAt,
          effect.status,
        );
      }
      return true;
    } catch (error) {
      if (error instanceof GraphStoreWriteError) throw error;
      throw new GraphStoreWriteError(
        "write-rejected",
        `acceptance-ledger: the store rejected a row of the batch for graph ${batch.receipt.graphId} (${errorText(error)}) — the transaction rolled back, so nothing from this batch was committed`,
      );
    }
  }

  /**
   * How many rows the statement just executed on this connection changed.
   *
   * Read from the connection itself (`SELECT changes()`), exactly as the store's
   * own conditional writes do, so a guarded INSERT that matched no row is
   * distinguishable from one that landed. An answer that is not a number is
   * REFUSED rather than defaulted to 0: 0 means "the guard refused the batch",
   * and inventing that verdict from an unreadable counter would report a
   * controlled run where the batch simply did not commit.
   */
  private changes(): number {
    const row = this.db.query("SELECT changes() AS changed").get();
    const value =
      typeof row === "object" && row !== null && !Array.isArray(row)
        ? (row as Record<string, unknown>)["changed"]
        : undefined;
    if (typeof value !== "number") {
      throw new GraphStoreWriteError(
        "invalid-record",
        "acceptance-ledger: the store did not answer how many rows the guarded batch write changed, so whether the batch landed cannot be established and no verdict is reported",
      );
    }
    return value;
  }

  // ── Graph state ───────────────────────────────────────────────────────────

  /**
   * The persisted state snapshot of one graph, or `undefined`.
   *
   * Inside a caller's transaction this reads the transaction's own uncommitted
   * snapshot, which is what lets a reducer derive the next state from the state
   * the acceptance is actually committing against.
   */
  readGraphState(graphId: string): GraphStateRecord | undefined {
    const runId = this.readCurrentRunId(graphId);
    if (runId !== undefined) return this.readGraphStateOf(graphId, runId);
    // NO RUN IDENTITY: the graph has exactly one implicit run (the run surface is
    // optional, and a substrate that never minted an identity has not re-executed
    // anything), so its ONE snapshot is the answer. The row is read by position
    // rather than by picking whichever run id happens to sort first.
    const row = this.db
      .query(
        `SELECT graph_id, run_id, plan_revision, body, updated_at
         FROM ${GRAPH_STORE_TABLES.graphState}
         WHERE graph_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(graphId);
    if (isNoRow(row)) return undefined;
    return toGraphState(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.graphState),
      this.filePath,
    );
  }

  /**
   * ONE RUN'S state snapshot, by its own id (P3 item 2).
   *
   * This is the read that makes a superseded run's last position stay readable
   * after a re-execution: `readGraphState` answers the CURRENT run, this answers
   * the run a receipt, an effect or a control decision names.
   */
  readGraphStateOf(graphId: string, runId: string): GraphStateRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, run_id, plan_revision, body, updated_at
         FROM ${GRAPH_STORE_TABLES.graphState}
         WHERE graph_id = ? AND run_id = ?`,
      )
      .get(graphId, runId);
    if (isNoRow(row)) return undefined;
    return toGraphState(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.graphState),
      this.filePath,
    );
  }

  /**
   * Write (or replace) one graph's state snapshot.
   *
   * The record is validated, the body is encoded, its encoded size is checked
   * against {@link GRAPH_STATE_MAX_BYTES}, and only then is the row written —
   * all inside whatever transaction the caller has open, so a body that cannot
   * be stored rolls back the receipt, the accepted event and the pending effects
   * that were written before it. A store-level rejection becomes the typed
   * error the caller sees and, because the throw crosses the driver's
   * transaction boundary, the rollback that makes "never a half-committed
   * batch" true rather than intended.
   */
  writeGraphState(record: GraphStateRecord): void {
    assertGraphStateShape(record);
    const runId = this.writeRunIdOf(record.graphId, record.runId);
    try {
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.graphState}
           (graph_id, run_id, plan_revision, body, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(graph_id, run_id) DO UPDATE SET
           plan_revision = excluded.plan_revision,
           body = excluded.body,
           updated_at = excluded.updated_at`,
        record.graphId,
        runId,
        record.planRevision,
        encodeStateBody(record.body, record.graphId),
        record.updatedAt,
      );
    } catch (error) {
      if (error instanceof GraphStoreWriteError) throw error;
      throw new GraphStoreWriteError(
        "write-rejected",
        `acceptance-ledger: the store rejected the state snapshot of graph ${record.graphId} (${errorText(error)}) — the transaction rolled back, so nothing from it was committed`,
      );
    }
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, attempt_id, submission_id, plan_revision, proposal_digest, decision, committed_at
         FROM ${GRAPH_STORE_TABLES.receipts}
         WHERE graph_id = ? AND attempt_id = ? AND submission_id = ?`,
      )
      .get(key.graphId, key.attemptId, key.submissionId);
    if (isNoRow(row)) return undefined;
    return toReceipt(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.receipts),
      this.filePath,
    );
  }

  acceptedEvents(graphId: string): readonly AcceptedEventRecord[] {
    const rows = this.db
      .query(
        `SELECT graph_id, attempt_id, submission_id, plan_revision, outcome_id, accepted_at
         FROM ${GRAPH_STORE_TABLES.acceptedEvents}
         WHERE graph_id = ?
         ORDER BY accepted_at, attempt_id`,
      )
      .all(graphId);
    return rows.map((row) =>
      toAcceptedEvent(
        asRow(row, this.filePath, GRAPH_STORE_TABLES.acceptedEvents),
        this.filePath,
      ),
    );
  }

  /**
   * The UNSETTLED effects of one graph: rows still `pending` or `started`.
   *
   * Terminal effects are not listed — a settled effect must never be resumed —
   * and the listing survives a restart because it is a read, which IS the
   * resume path for a process that died between the commit and the work.
   */
  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[] {
    // RUN-SCOPED (G3). The explicit run wins; otherwise the graph's CURRENT run
    // — and a graph with no run identity has no addressable effect, because an
    // effect is written under a run (see `writeRunIdOf`).
    const scope = runId ?? this.readCurrentRunId(graphId);
    const rows =
      scope === undefined
        ? // NO RUN IDENTITY: one implicit run, so every unsettled effect of the
        // graph belongs to it.
        this.db
          .query(
            `SELECT graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status
               FROM ${GRAPH_STORE_TABLES.pendingEffects}
               WHERE graph_id = ? AND status IN ('pending', 'started')
               ORDER BY created_at, effect_id`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status
               FROM ${GRAPH_STORE_TABLES.pendingEffects}
               WHERE graph_id = ? AND run_id = ? AND status IN ('pending', 'started')
               ORDER BY created_at, effect_id`,
          )
          .all(graphId, scope);
    return rows.map((row) =>
      toPendingEffect(
        asRow(row, this.filePath, GRAPH_STORE_TABLES.pendingEffects),
        this.filePath,
      ),
    );
  }

  /**
   * The attempts of one run whose cancellation the platform CONFIRMED (`done`
   * cancel effects), as a set-shaped list.
   *
   * A TERMINAL read, deliberately: these rows are exactly the ones the
   * unsettled listing cannot answer, and a re-execution needs them to tell an
   * abandoned execution whose fate is known from one that may still be live.
   */
  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[] {
    const scope = runId ?? this.readCurrentRunId(graphId);
    const rows =
      scope === undefined
        ? this.db
          .query(
            `SELECT DISTINCT attempt_id FROM ${GRAPH_STORE_TABLES.pendingEffects}
               WHERE graph_id = ? AND kind = 'cancel' AND status = 'done'`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT DISTINCT attempt_id FROM ${GRAPH_STORE_TABLES.pendingEffects}
               WHERE graph_id = ? AND run_id = ? AND kind = 'cancel' AND status = 'done'`,
          )
          .all(graphId, scope);
    const attempts: string[] = [];
    for (const row of rows) {
      const entry = asRow(row, this.filePath, GRAPH_STORE_TABLES.pendingEffects);
      attempts.push(readText(entry, "attempt_id", this.filePath, GRAPH_STORE_TABLES.pendingEffects));
    }
    return Object.freeze(attempts.sort());
  }

  /**
   * Write one new effect as the durable intent of work this transaction is
   * about to do.
   *
   * `ON CONFLICT DO NOTHING` is the rule, not an optimization: an effect row is
   * a record of intent that a later transition ADVANCES, so a racing or
   * repeated writer must never move a `started` or terminal row back to
   * `pending`. The insert is validated and encoded exactly like the effects a
   * batch carries, so an unrepresentable payload fails the caller's whole
   * transaction instead of landing a half-written intent.
   */
  writeEffect(record: PendingEffectRecord): void {
    assertEffectShape(record);
    const runId = this.writeRunIdOf(record.graphId, record.runId);
    try {
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.pendingEffects}
           (graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(graph_id, effect_id) DO NOTHING`,
        record.graphId,
        runId,
        record.effectId,
        record.attemptId,
        record.kind,
        encodePayload(record.payload, record.effectId),
        record.createdAt,
        record.status,
      );
    } catch (error) {
      if (error instanceof GraphStoreWriteError) throw error;
      throw new GraphStoreWriteError(
        "write-rejected",
        `acceptance-ledger: the store rejected effect ${record.effectId} of graph ${record.graphId} (${errorText(error)}) — the transaction rolled back, so nothing from it was committed`,
      );
    }
  }

  // ── Accepted results ──────────────────────────────────────────────────────

  /**
   * Write one accepted result.
   *
   * `ON CONFLICT DO NOTHING` mirrors {@link writeEffect}: an accepted result is
   * written ONCE per attempt, and a racing writer must never overwrite the
   * payload an attempt already settled with. A write that lands nothing is not
   * an error — the settled result is immutable.
   */
  writeAcceptedResult(record: AcceptedResultRecord): void {
    requireIdentifier(
      record.graphId,
      "acceptedResult.graphId",
      "invalid-record",
      "the result was not written",
    );
    requireIdentifier(
      record.attemptId,
      "acceptedResult.attemptId",
      "invalid-record",
      "the result was not written",
    );
    requireIdentifier(
      record.planRevision,
      "acceptedResult.planRevision",
      "invalid-record",
      "the result was not written",
    );
    requireEpoch(
      record.acceptedAt,
      "acceptedResult.acceptedAt",
      "invalid-record",
      "the result was not written",
    );
    try {
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.acceptedResults}
           (graph_id, attempt_id, plan_revision, payload, artifacts, accepted_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(graph_id, attempt_id) DO NOTHING`,
        record.graphId,
        record.attemptId,
        record.planRevision,
        encodeAcceptedData(record.payload, record.attemptId),
        record.artifacts === undefined
          ? null
          : encodeJsonBody(
            requireRetainedArtifacts(record.artifacts, record.attemptId),
            `the retained artifacts of attempt ${record.attemptId}`,
            "unrepresentable-record",
          ),
        record.acceptedAt,
      );
    } catch (error) {
      if (error instanceof GraphStoreWriteError) throw error;
      throw new GraphStoreWriteError(
        "write-rejected",
        `acceptance-ledger: the store rejected the accepted result of attempt ${record.attemptId} (${errorText(error)}) — the transaction rolled back, so nothing from it was committed`,
      );
    }
  }

  /** The accepted result of one settled attempt, or `undefined`. */
  readAcceptedResult(
    graphId: string,
    attemptId: string,
  ): AcceptedResultRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, attempt_id, plan_revision, payload, artifacts, accepted_at
         FROM ${GRAPH_STORE_TABLES.acceptedResults}
         WHERE graph_id = ? AND attempt_id = ?`,
      )
      .get(graphId, attemptId);
    if (isNoRow(row)) return undefined;
    return toAcceptedResult(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.acceptedResults),
      this.filePath,
    );
  }

  // ── Effect lifecycle ──────────────────────────────────────────────────────

  markEffectStarted(graphId: string, effectId: string): EffectTransition {
    return this.transitionEffect(graphId, effectId, "started");
  }

  markEffectDone(graphId: string, effectId: string): EffectTransition {
    return this.transitionEffect(graphId, effectId, "done");
  }

  markEffectFailed(graphId: string, effectId: string): EffectTransition {
    return this.transitionEffect(graphId, effectId, "failed");
  }

  /**
   * Move one effect to `next`.
   *
   * THE RUN FENCE IS PART OF THE CONDITIONAL UPDATE. The statement repeats the
   * terminal guard read above AND carries the run condition itself, so the write
   * that would rewrite the row is the write that decides whether the row's run
   * is still the graph's current one: a re-execution committing between the read
   * below and this statement cannot be overtaken, because the decision and the
   * write are the same statement and there is no interval between them to race
   * in. The reads above are the FAST PATH — a row that already NAMES a
   * superseded run is refused without opening a write, and a run never becomes
   * current again, so that fact cannot go stale. A row filed under the reserved
   * pre-run id names no run and is deliberately left to the statement, which is
   * what keeps the fence structural rather than read-then-write.
   *
   * Nothing is reported as `transitioned` until `changes()` says a row moved. A
   * refusal — or a row that settled between the read and the statement — is
   * CLASSIFIED from the committed store by re-reading, exactly as the batch
   * write's caller classifies its own refusal; it is never assumed.
   */
  private transitionEffect(
    graphId: string,
    effectId: string,
    next: EffectStatus,
  ): EffectTransition {
    const current = this.selectEffect(graphId, effectId);
    if (current === undefined) {
      return {
        kind: "missing",
        reason: `graph ${graphId} holds no effect ${effectId} — nothing was written`,
      };
    }
    if (current.status === next) {
      return { kind: "unchanged", effect: current };
    }
    if (current.status === "done" || current.status === "failed") {
      return terminalEffectRefusal(graphId, current, next);
    }
    // A SUPERSEDED RUN'S EFFECTS ARE IMMUTABLE, exactly like its state (G3,
    // P3 item 2). The row records work ONE run authorized; a re-executed graph's
    // successor run never reads it, and a transition would rewrite a closed
    // run's record of what it launched — the same write {@link writeRunIdOf}
    // refuses for a state or an effect INSERT. The refusal NAMES the run, so a
    // late platform confirmation is told why it did not land instead of being
    // silently dropped, and the row stays visible with the status it had.
    const currentRunId = this.readCurrentRunId(graphId);
    if (
      currentRunId !== undefined &&
      current.runId !== undefined &&
      current.runId !== currentRunId
    ) {
      return closedRunEffectRefusal(graphId, current, currentRunId);
    }
    this.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.pendingEffects}
       SET status = ?
       WHERE graph_id = ? AND effect_id = ?
         AND status NOT IN ('done', 'failed') AND status <> ?
         AND (
           run_id = (
             SELECT run_id FROM ${GRAPH_STORE_TABLES.runs}
             WHERE graph_id = ? ORDER BY run_seq DESC LIMIT 1
           )
           OR NOT EXISTS (SELECT 1 FROM ${GRAPH_STORE_TABLES.runs} WHERE graph_id = ?)
         )`,
      next,
      graphId,
      effectId,
      next,
      graphId,
      graphId,
    );
    if (this.changes() === 1) {
      return { kind: "transitioned", effect: { ...current, status: next } };
    }
    // THE STATEMENT MOVED NO ROW. The row settled in the window, or its run (or
    // the reserved pre-run generation) is no longer the graph's current one, or
    // the store contradicts itself — classify from the committed store, and
    // refuse to invent a verdict when none of the facts explains the refusal.
    const settled = this.selectEffect(graphId, effectId);
    if (settled === undefined) {
      return {
        kind: "missing",
        reason: `graph ${graphId} holds no effect ${effectId} — nothing was written`,
      };
    }
    if (settled.status === next) {
      return { kind: "unchanged", effect: settled };
    }
    if (settled.status === "done" || settled.status === "failed") {
      return terminalEffectRefusal(graphId, settled, next);
    }
    const runNow = this.readCurrentRunId(graphId);
    if (runNow !== undefined && settled.runId !== runNow) {
      return closedRunEffectRefusal(graphId, settled, runNow);
    }
    throw new GraphStoreWriteError(
      "invalid-record",
      `acceptance-ledger: the conditional transition of effect ${effectId} in graph ${graphId} ` +
      "changed no row although the row is open and its run is the graph's current one — the " +
      "guarded write and the store disagree, so nothing was written and no verdict is reported",
    );
  }

  // ── Selection helpers ─────────────────────────────────────────────────────

  private selectAcceptedEvent(
    graphId: string,
    attemptId: string,
  ): AcceptedEventRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, attempt_id, submission_id, plan_revision, outcome_id, accepted_at
         FROM ${GRAPH_STORE_TABLES.acceptedEvents}
         WHERE graph_id = ? AND attempt_id = ?`,
      )
      .get(graphId, attemptId);
    if (isNoRow(row)) return undefined;
    return toAcceptedEvent(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.acceptedEvents),
      this.filePath,
    );
  }

  /**
   * The run id of an effect of one attempt whose run is NO LONGER the graph's
   * current run — the `run-superseded` classification of a refused batch, or
   * `undefined` when every effect row of the attempt is current, the attempt
   * has no effect row here, or the graph holds no run identity at all.
   *
   * THE COUNTERPART OF THE THIRD GUARD CLAUSE of {@link writeBatch}, evaluated
   * against the same committed store after that guard refused the batch: the
   * clause refuses when ANY effect row of the attempt is filed under a run other
   * than the current one, and this read answers the first such row in creation
   * order. It is deliberately not part of the acceptance preconditions: the
   * guard decides, this names the fact that decided it.
   *
   * The reserved pre-run id is a real answer here, not a missing one. A row
   * filed under it names no run, but it IS filed under a run the graph has
   * replaced the moment the graph holds a run identity — exactly what the
   * guard's inequality compares — so the classifier NAMES the pre-run generation
   * instead of leaving the guard's refusal unexplained. An attempt with no
   * effect row anywhere is not attributable to a closed run (there is nothing
   * to compare) and the guard does not refuse it either.
   */
  private supersededRunOf(graphId: string, attemptId: string): string | undefined {
    const current = this.readCurrentRunId(graphId);
    if (current === undefined) return undefined;
    const table = GRAPH_STORE_TABLES.pendingEffects;
    const row = this.db
      .query(
        `SELECT run_id FROM ${table}
         WHERE graph_id = ? AND attempt_id = ? AND run_id <> ?
         ORDER BY created_at LIMIT 1`,
      )
      .get(graphId, attemptId, current);
    if (isNoRow(row)) return undefined;
    return readText(asRow(row, this.filePath, table), "run_id", this.filePath, table);
  }

  private selectEffect(
    graphId: string,
    effectId: string,
  ): PendingEffectRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status
         FROM ${GRAPH_STORE_TABLES.pendingEffects}
         WHERE graph_id = ? AND effect_id = ?`,
      )
      .get(graphId, effectId);
    if (isNoRow(row)) return undefined;
    return toPendingEffect(
      asRow(row, this.filePath, GRAPH_STORE_TABLES.pendingEffects),
      this.filePath,
    );
  }
}
