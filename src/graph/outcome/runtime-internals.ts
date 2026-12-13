import type { CompiledPlan } from "../compiler/plan.ts";
import { declaredNodeToolPresentation, declaredNodeTools } from "../compiler/plan.ts";
import type { AcceptanceLedgerTx, PendingEffectRecord, RunControlRecord } from "../ledger/types.ts";
import type { AcceptanceDecision, AcceptanceJoinResult } from "./acceptance.ts";
import type { NormalizedOutcomeDispatch, OutcomeDispatchEffectKey, OutcomeDispatchRequest } from "./dispatch-effects.ts";
import type { OutcomeAdvance } from "./graph-state.ts";
import type { DownstreamInputRefusal } from "./inputs.ts";
import type { OutcomeRuntimeRefusal } from "./runtime-contract.ts";

/**
 * The run was refused because a dispatch could not be CLAIMED.
 *
 * WHY A THROW AND NOT A VERDICT. It is raised from INSIDE the transaction that
 * arms an attempt — `start`'s first snapshot, `reexecute`'s successor run and
 * the acceptance that arms a successor node — so the whole transaction rolls
 * back: no attempt, no state change, no dispatch effect and no credential record
 * survives for a dispatch the budget did not authorize. The caller catches it
 * and answers with the SAME named refusal the store's verdict carries
 * (`budget-exhausted`), so a refusal at the claim and a refusal reported by the
 * store are indistinguishable to the caller.
 */
export class DispatchBudgetExhaustedError extends Error {
  readonly refusal: OutcomeRuntimeRefusal;

  constructor(refusal: OutcomeRuntimeRefusal) {
    super(refusal.message);
    this.name = "DispatchBudgetExhaustedError";
    this.refusal = refusal;
  }
}

/**
 * A dispatch this transaction would have armed has an UNRESOLVABLE input, so the
 * transaction writes nothing at all.
 *
 * WHY A THROW AND NOT A BLOCKED NODE. This is the FIRST-dispatch path: a run
 * whose entry node cannot be given what it declared has nothing to start from,
 * and committing a state that records an attempt nobody may run would be worse
 * than refusing the start. The caller catches it and answers with the named
 * refusals the assembly produced — one per offending input.
 *
 * On the SUCCESSOR path the same refusal does NOT throw: the acceptance is a
 * decision about the producing node and stands, while the successor is left
 * un-armed with its refusals recorded on its own state entry.
 */
export class DispatchInputBlockedError extends Error {
  readonly refusals: readonly DownstreamInputRefusal[];

  constructor(refusals: readonly DownstreamInputRefusal[]) {
    super(
      "outcome-runtime: a dispatch was not armed because its declared inputs could " +
      "not be resolved (" +
      refusals.map((refusal) => refusal.code).join(", ") +
      ")",
    );
    this.name = "DispatchInputBlockedError";
    this.refusals = refusals;
  }
}

/** What the join reduced inside the acceptance transaction. */
export interface JoinedReduction {
  readonly result: AcceptanceJoinResult;
  readonly advance?: OutcomeAdvance;
}

/**
 * The run was STOPPED BY A TRUSTED CONTROL COMMAND while this submission was
 * between its two control checks.
 *
 * WHY A THROW AND NOT A VERDICT. It is raised from INSIDE the acceptance
 * transaction, so it rolls the whole transaction back — the acceptance, the
 * graph state the join reduced and every host record the reducer's credential
 * mint wrote in the same boundary — leaving nothing that could be read as a
 * settlement of a controlled run. The caller catches it below and answers with
 * the SAME named refusal the pre-transaction check produces
 * ({@link OutcomeGraphRuntime.controlStopRefusal}: `control-stopped`), so a
 * command that commits before the gates and one that commits during them are
 * indistinguishable to the caller.
 */
export class ControlStoppedError extends Error {
  readonly control: RunControlRecord;

  constructor(control: RunControlRecord) {
    super(
      "outcome-runtime: graph " +
      JSON.stringify(control.graphId) +
      " was stopped by the trusted control command " +
      JSON.stringify(control.command) +
      " while this settlement was in flight",
    );
    this.name = "ControlStoppedError";
    this.control = control;
  }
}

/**
 * A start/re-execution was refused by the transaction's synchronous guard
 * before any run was minted.
 *
 * WHY A THROW AND NOT A VERDICT. Like {@link DispatchBudgetExhaustedError}, it
 * is raised from inside `runInTransaction` so a refused start rolls the whole
 * transaction back, and the caller answers with the same named refusal the
 * guard returned.
 */
export class StartGuardRefusedError extends Error {
  readonly refusal: OutcomeRuntimeRefusal;

  constructor(refusal: OutcomeRuntimeRefusal) {
    super(refusal.message);
    this.name = "StartGuardRefusedError";
    this.refusal = refusal;
  }
}

export interface OutcomeStartGuardOptions {
  /**
   * Synchronous invariant evaluated inside the write transaction (`BEGIN IMMEDIATE`)
   * immediately before minting a first run or re-execution successor run.
   * Returning a refusal rolls the transaction back without mutating the ledger.
   */
  readonly beforeStartInTransaction?: (tx: AcceptanceLedgerTx) => OutcomeRuntimeRefusal | undefined;
}

/** Resolve the node restriction on every dispatch path, including recovery, from the executing plan. */
export function withDeclaredNodeTools(
  dispatch: NormalizedOutcomeDispatch | undefined,
  plan: CompiledPlan,
): NormalizedOutcomeDispatch | undefined {
  if (dispatch === undefined) return undefined;
  return Object.freeze({
    create: (request: OutcomeDispatchRequest, effect: OutcomeDispatchEffectKey) => {
      const declaredTools = declaredNodeTools(plan, request.nodeId);
      const toolPresentation = declaredNodeToolPresentation(plan, request.nodeId);
      dispatch.create(
        declaredTools === undefined && toolPresentation === undefined ? request : Object.freeze({
          ...request,
          ...(declaredTools === undefined ? {} : { declaredTools }),
          ...(toolPresentation === undefined ? {} : { toolPresentation }),
        }),
        effect,
      );
    },
    lookup: (effect: OutcomeDispatchEffectKey) => dispatch.lookup(effect),
  });
}

/**
 * The decision a REPLAYED receipt answers with.
 *
 * A repeated submission's gates are re-evaluated, but a replay writes nothing:
 * the PERSISTED receipt is the decision, so it selects the ARM while this
 * call's evidence fields stay attached (`requirements` records what this
 * delivery's gates answered, which nothing persisted). The arm is CONSTRUCTED,
 * one literal `kind` per branch — never spread from a computed kind — so the
 * arm each answer carries is the one its own `kind` names.
 */
export function replayedDecision(
  evaluated: AcceptanceDecision,
  recorded: AcceptanceDecision["kind"],
): AcceptanceDecision {
  const fields = {
    identity: evaluated.identity,
    planRevision: evaluated.planRevision,
    proposalDigest: evaluated.proposalDigest,
    nodeId: evaluated.nodeId,
    outcomeId: evaluated.outcomeId,
    requirements: evaluated.requirements,
  };
  return recorded === "accepted"
    ? Object.freeze({ kind: "accepted" as const, ...fields })
    : Object.freeze({ kind: "rejected" as const, ...fields });
}

/**
 * Whether one effect reading answered the inventory rather than a refusal.
 *
 * `OutcomeDispatchRecovery.unsettledEffectReading` still answers the legacy
 * `records | refusal` union, whose type belongs to the recovery owner, so the
 * runtime reads it through this ONE declared guard: a record list IS an array,
 * which no refusal this build produces ever is. That is the value's own nature
 * rather than a field the refusal happens to declare, and the predicate makes
 * both arms explicit — every caller then narrows the {@link OutcomeReading} it
 * produces on `.kind`.
 */
export function isEffectInventory(
  reading: readonly PendingEffectRecord[] | OutcomeRuntimeRefusal,
): reading is readonly PendingEffectRecord[] {
  return Array.isArray(reading);
}

