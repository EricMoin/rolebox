import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptanceLedger,
  CommitResult,
  GraphStateRecord,
  ReceiptRecord,
} from "../ledger/types.ts";
import {
  isAcceptedValidation,
  type AcceptedDecision,
  type AcceptanceDecision,
  type SubmissionValidation,
} from "./acceptance.ts";
import {
  OutcomeAdvanceRefusedError,
  OutcomeStateError,
  type OutcomeAdvance,
  type OutcomeGraphState,
} from "./graph-state.ts";
import type { HostCompletionExecution } from "./runtime-contract.ts";
import type {
  OutcomeRuntimeRefusal,
  OutcomeSubmissionResult,
} from "./runtime-contract.ts";
import type { OutcomeReading, SettlementSource } from "./runtime-readings.ts";
import type { HostIdentityReading, HostInvocationIdentity } from "./host-identity.ts";
import type { ExecutionIdentity } from "./validators.ts";
import {
  approvalBlockRefusal,
  controlStopRefusal,
  quoteText,
  refusalForStoppingDecision,
  refused,
  stateRefusal,
  stoppingDecisionOf,
  runControl,
} from "./runtime-refusals.ts";
import {
  ControlStoppedError,
  DispatchBudgetExhaustedError,
  replayedDecision,
} from "./runtime-internals.ts";
import { resolveSettlementIdentity } from "./settlement-identity.ts";
import type { ProgressReport } from "./progress.ts";
import type { OutcomeDispatchRequest } from "./dispatch-effects.ts";
import type { OutcomeDispatchIntent } from "./graph-state.ts";
import type { JustAcceptedResult } from "./inputs.ts";

export type PreflightReading =
  | {
    readonly at: number;
    readonly hostIdentity: HostIdentityReading;
    readonly dispatchIdentity: HostInvocationIdentity | undefined;
  }
  | { readonly refusal: OutcomeRuntimeRefusal };

export type StateRecordReading =
  | { readonly record: GraphStateRecord | undefined }
  | { readonly refusal: OutcomeRuntimeRefusal };

export type SettlementPreconditionsReading =
  | {
    kind: "ok";
    at: number;
    hostIdentity: HostIdentityReading;
    state: OutcomeGraphState;
    identity: ExecutionIdentity;
  }
  | { kind: "refusal"; refusal: OutcomeRuntimeRefusal };

export function justAcceptedResultOf(
  validation: SubmissionValidation,
): JustAcceptedResult | undefined {
  return isAcceptedValidation(validation)
    ? {
      attemptId: validation.decision.identity.attemptId,
      facts: Object.freeze({
        outcomeId: validation.decision.outcomeId,
        payload: validation.retained.payload,
        artifacts: validation.retained.artifacts,
      }),
    }
    : undefined;
}

export function resolveSettlementPreconditions(input: {
  graphId: string;
  plan: CompiledPlan;
  planRevision: string;
  ledger: AcceptanceLedger;
  now: number | undefined;
  invocation: HostIdentityReading | undefined;
  proposal: unknown;
  source: SettlementSource;
  expectedAttemptId?: string;
  hostCompletion?: HostCompletionExecution;
  runPreflight: (now: number | undefined, invocation?: HostIdentityReading) => PreflightReading;
  readStateRecord: () => StateRecordReading;
  readPlanState: (record: GraphStateRecord) => OutcomeReading<OutcomeGraphState>;
}): SettlementPreconditionsReading {
  const preflight = input.runPreflight(input.now, input.invocation);
  if ("refusal" in preflight) return { kind: "refusal", refusal: preflight.refusal };
  const { at, hostIdentity } = preflight;
  // A RUN-WIDE TRUSTED CONTROL COMMAND ENDS THE RUN: only a
  // `cancel` or a `budget-stop` records the run's control fact, and no
  // submission — the worker's or the host's — advances a run it stopped. A
  // NODE-SCOPED `failure`/`timeout` does NOT stop the run: it ends one
  // attempt, so it is checked against the attempt below, after the identity is
  // resolved. This check runs BEFORE the state is read and before anything is
  // written, so a late settlement cannot resurrect a run control already
  // ended, and the refusal names the command, its reason and who decided it.
  const control = runControl(input.ledger, input.graphId);
  if (control !== undefined) {
    return { kind: "refusal", refusal: controlStopRefusal(input.graphId, control) };
  }

  const read = input.readStateRecord();
  if ("refusal" in read) return { kind: "refusal", refusal: read.refusal };
  const record = read.record;
  if (record === undefined) {
    return { kind: "refusal", refusal: {
      code: "graph-not-started",
      path: "$.graphId",
      message:
        "outcome-runtime: graph " +
        JSON.stringify(input.graphId) +
        " has written no state snapshot, so it has no attempt for this submission to " +
        "belong to — call start() first",
    } };
  }
  const stateReading = input.readPlanState(record);
  if (stateReading.kind === "refused") {
    return { kind: "refusal", refusal: stateReading.refusal };
  }
  const state = stateReading.value;

  const identity = resolveSettlementIdentity({
    context: {
      graphId: input.graphId,
      plan: input.plan,
      planRevision: input.planRevision,
    },
    proposal: input.proposal,
    state,
    hostIdentity,
    source: input.source,
    ...(input.expectedAttemptId === undefined
      ? {}
      : { expectedAttemptId: input.expectedAttemptId }),
    ...(input.hostCompletion === undefined
      ? {}
      : { hostCompletion: input.hostCompletion }),
  });
  if (identity.kind === "refused") return { kind: "refusal", refusal: identity.refusal };
  // A STOPPED ATTEMPT ACCEPTS NOTHING. A trusted `failure`,
  // `timeout`, `cancel` or `budget-stop` that names THIS attempt ended it, so
  // nothing this submission carries can settle it — the attempt's result would
  // be a second, contradictory terminal fact about an execution a trusted
  // principal already declared over. The check runs AFTER the attempt is
  // resolved (the decision is keyed by attempt) and BEFORE the declared gates
  // are evaluated, so a stopped attempt costs no validation work.
  const stoppedAttempt = stoppingDecisionOf(input.ledger, input.graphId, identity.value.attemptId);
  if (stoppedAttempt !== undefined) {
    return { kind: "refusal", refusal: refusalForStoppingDecision(
      input.graphId,
      stoppedAttempt,
      runControl(input.ledger, input.graphId),
    ) };
  }
  // AN ATTEMPT PAUSED ON A TRUSTED APPROVAL CANNOT SETTLE. The
  // durable request row is the ONLY source of this fact — no field of the
  // submission is read, so an `approved` flag inside the payload reaches
  // nothing. The check runs AFTER the attempt is resolved (the request is
  // keyed by attempt) and BEFORE the declared gates are evaluated, so a paused
  // attempt costs no validation work. It is NOT the guarantee: validation and
  // the progress projection run outside the acceptance transaction, so the
  // ledger's own guarded INSERT re-reads the same row inside it (verdict
  // `approval-blocked`) and whichever of a raising command and an acceptance
  // commits first is the fact that stands.
  const paused = input.ledger.approvals?.blockingApproval(input.graphId, identity.value.attemptId);
  if (paused !== undefined) return { kind: "refusal", refusal: approvalBlockRefusal(paused) };

  return { kind: "ok", at, hostIdentity, state, identity: identity.value };
}

export function settlementFailureRefusals(
  error: unknown,
  graphId: string,
): readonly OutcomeRuntimeRefusal[] | undefined {
  if (error instanceof ControlStoppedError) {
    return [controlStopRefusal(graphId, error.control)];
  }
  if (error instanceof OutcomeAdvanceRefusedError) {
    return [{ code: error.code, message: error.message }];
  }
  if (error instanceof OutcomeStateError) {
    return [stateRefusal(graphId, error)];
  }
  if (error instanceof DispatchBudgetExhaustedError) return [error.refusal];
  return undefined;
}

export type VerdictClassification =
  | { kind: "result"; result: Exclude<OutcomeSubmissionResult, { readonly kind: "accepted" }> }
  | { kind: "accepted"; decision: AcceptedDecision; receipt: ReceiptRecord; committed: boolean };

export function classifySubmissionVerdict(input: {
  graphId: string;
  evaluated: AcceptanceDecision;
  verdict: CommitResult;
  readRunControl: () => ReturnType<typeof runControl>;
}): VerdictClassification {
  const { graphId, evaluated, verdict } = input;
  // The STORE refused the batch because the run is controlled (see
  // `LedgerTables.commitAccepted`). Reachable from here for a REJECTED
  // decision — the join runs only for an accepted one — and for any
  // substrate that enforces the rule at the acceptance write itself. It is
  // answered exactly like the two checks that read the same fact first:
  // `control-stopped`, never a settlement.
  if (verdict.kind === "controlled") {
    return { kind: "result", result: refused([controlStopRefusal(graphId, verdict.control)]) };
  }
  // AN ATTEMPT PAUSED ON A TRUSTED APPROVAL ACCEPTS NOTHING. The
  // ledger's own guard refused the batch because the attempt carries an
  // approval request whose status is not `approved` — or because a raising
  // command committed while this submission was being validated — so nothing
  // was accepted and the request is answered by name. This is the INVERSE half
  // of the rule the fast path applies before validation: whichever of the
  // raising command and the acceptance COMMITS first is the fact that stands,
  // and no field of the submission is consulted either way.
  // A STOPPED ATTEMPT ACCEPTS NOTHING. The ledger's own guard
  // refused the batch because a stopping decision for this attempt committed
  // while the submission was being decided — after the fast path above read
  // the attempt's decisions — so nothing was written and the attempt is
  // answered by name. The RUN itself is not stopped: this is deliberately not
  // `control-stopped`, and the siblings of this attempt keep executing. The
  // ledger classified those two facts inside the transaction it rolled back,
  // so the answer is classified again on the facts that stand NOW (see
  // `refusalForStoppingDecision`): a run-wide command that claimed the run
  // since then is answered `control-stopped`, never with a message about a
  // run that is in fact stopped.
  if (verdict.kind === "attempt-stopped") {
    return { kind: "result", result: refused([
      refusalForStoppingDecision(
        graphId,
        verdict.decision,
        input.readRunControl(),
      ),
    ]) };
  }
  if (verdict.kind === "approval-blocked") {
    return { kind: "result", result: refused([approvalBlockRefusal(verdict.request)]) };
  }
  // A SUPERSEDED ATTEMPT ACCEPTS NOTHING (the retry). The ledger's own guard
  // refused the batch because a trusted retry replaced this attempt
  // while the submission was being decided, so the attempt's result would
  // belong to an execution the node no longer holds. It is answered by name,
  // exactly like a control stop, and NEVER as a settlement: the successor
  // attempt carries the node forward, and the superseded attempt's receipt,
  // accepted event and decisions (if it had any) stay exactly as they were.
  if (verdict.kind === "superseded") {
    return { kind: "result", result: refused([
      {
        code: "attempt-superseded",
        path: "$.attemptId",
        message:
          "outcome-runtime: attempt " +
          JSON.stringify(verdict.decision.attemptId) +
          " of node " +
          JSON.stringify(verdict.decision.nodeId) +
          " in graph " +
          JSON.stringify(graphId) +
          " was SUPERSEDED by the trusted retry decided at " +
          String(verdict.decision.decidedAt) +
          " (" +
          quoteText(verdict.decision.reason) +
          ") while this submission was being decided, so nothing was accepted: no " +
          "receipt, no accepted event, no state advance and no successor effect was " +
          "written for it — the successor attempt " +
          JSON.stringify(verdict.decision.successorAttemptId ?? "") +
          " carries the node forward",
      },
    ]) };
  }
  // A CLOSED RUN ACCEPTS NOTHING (the re-execution). The ledger's own guard
  // refused the batch because the attempt belongs to a run a
  // run-scoped retry already superseded: accepting it would write a new
  // terminal fact about a run whose receipts are the record of what it
  // accepted. Answered by name, exactly like a control stop, and NEVER as a
  // settlement.
  if (verdict.kind === "run-superseded") {
    return { kind: "result", result: refused([
      {
        code: "run-superseded",
        path: "$.attemptId",
        message:
          "outcome-runtime: attempt " +
          JSON.stringify(evaluated.identity.attemptId) +
          " of graph " +
          JSON.stringify(graphId) +
          " belongs to run " +
          JSON.stringify(verdict.runId) +
          ", which the graph has SUPERSEDED with a later run, so nothing was accepted: no " +
          "receipt, no accepted event, no accepted result and no state advance was written " +
          "for it — re-read the graph to address the run that stands",
      },
    ]) };
  }
  if (verdict.kind === "conflict" || verdict.kind === "settled") {
    return { kind: "result", result: { kind: "not-committed", decision: evaluated, verdict } };
  }
  // A REPLAY ANSWERS WITH THE PERSISTED DECISION, NEVER THIS CALL'S
  // EVALUATION. Validation runs outside the transaction, so a repeated
  // submission's gates are evaluated again; but a replay writes nothing, and
  // the receipt is the durable decision. Reporting the fresh evaluation would
  // claim something the ledger does not hold — e.g. a rejection for a
  // settlement that did happen (or a fresh evaluation whose status disagrees
  // with the durable receipt in a race). A previously REJECTED receipt with no
  // accepted event is not final: a passing re-evaluation commits through the
  // ledger as a new decision (verdict `committed`, never `replayed`), so the
  // replay arm only ever returns the durable decision that won. The receipt's
  // decision therefore selects the result variant and `decision.kind`;
  // `requirements` stays this delivery's re-evaluation evidence, which nothing
  // persisted. The ARM is constructed, never spread from a computed kind: each
  // branch names its own literal `kind`, so a replayed answer is the type it
  // says it is.
  const decision: AcceptanceDecision =
    verdict.kind === "replayed" && verdict.receipt.decision !== evaluated.kind
      ? replayedDecision(evaluated, verdict.receipt.decision)
      : evaluated;
  if (decision.kind === "rejected") {
    return {
      kind: "result",
      result: {
        kind: "rejected",
        decision,
        receipt: verdict.receipt,
        replayed: verdict.kind === "replayed",
      },
    };
  }

  return {
    kind: "accepted",
    decision,
    receipt: verdict.receipt,
    committed: verdict.kind === "committed",
  };
}

export function acceptedSubmissionResult(input: {
  decision: AcceptedDecision;
  receipt: ReceiptRecord;
  planned: OutcomeAdvance | undefined;
  state: OutcomeGraphState;
  committed: boolean;
  requestOf: (intent: OutcomeDispatchIntent) => OutcomeDispatchRequest;
  readState: () => OutcomeGraphState | undefined;
  launch: (requests: readonly OutcomeDispatchRequest[]) => void;
}): Extract<OutcomeSubmissionResult, { readonly kind: "accepted" }> {
  const dispatched =
    input.committed && input.planned !== undefined
      ? input.planned.dispatches.map((intent) => input.requestOf(intent))
      : [];
  // The PERSISTED state is what this answer carries. After a commit that is
  // the state the transaction just wrote, re-read below (a read failure must
  // not turn a committed acceptance into a thrown error, so the advance the
  // join computed is the fallback); after a replay it is the state the
  // settlement actually left behind — NEVER the advance the join computed,
  // which the transaction did not write.
  let persisted = input.committed && input.planned !== undefined ? input.planned.state : input.state;
  try {
    persisted = input.readState() ?? persisted;
  } catch {
    // Keep the state the transaction wrote (a commit) or the state this call
    // read (a replay).
  }
  input.launch(dispatched);
  // The comparisons THIS call made. A replay re-runs none (the join is skipped
  // for an already-settled node) and writes nothing, so it reports none: the
  // persisted state is the authority, and a replay has already been reported.
  const progress: readonly ProgressReport[] =
    input.committed && input.planned !== undefined ? input.planned.progress : [];
  return {
    kind: "accepted",
    decision: input.decision,
    receipt: input.receipt,
    state: persisted,
    dispatched: Object.freeze(dispatched),
    replayed: !input.committed,
    // The stop is reported from the state the transaction just committed (or,
    // for a replay, from the state it replayed against), never from a second
    // derivation: `state.stop` IS the durable stop.
    ...(persisted.stop === undefined ? {} : { stop: persisted.stop }),
    ...(progress.length === 0 ? {} : { progress }),
  };
}
