import type { PendingEffectRecord, RunControlRecord } from "../ledger/types.ts";
import type { OutcomeGraphState } from "./graph-state.ts";
import type {
  OutcomeArmedNode,
  OutcomeEffectDivergence,
  OutcomeReconciledEffect,
  OutcomeResumeResult,
  OutcomeRuntimeRefusal,
} from "./runtime-contract.ts";
import type { OutcomeDispatchRequest } from "./dispatch-effects.ts";
import {
  controlledInFlightRefusals,
  stoppedInFlightRefusals,
} from "./runtime-refusals.ts";

export function graphMismatchRefusal(
  graphId: string,
  recordedGraphId: string,
): OutcomeRuntimeRefusal {
  return {
    code: "graph-mismatch",
    path: "$.graphId",
    message:
      "outcome-runtime: the persisted state of " +
      JSON.stringify(recordedGraphId) +
      " was read for graph " +
      JSON.stringify(graphId) +
      " — the state names a different graph, so nothing was resumed",
  };
}

export function missingStateAfterStartRefusal(graphId: string): OutcomeRuntimeRefusal {
  return {
    code: "unreadable-state",
    message:
      "outcome-runtime: graph " +
      JSON.stringify(graphId) +
      " was reported already started, but the ledger holds no state snapshot for it — " +
      "refusing to guess which state to continue",
  };
}

export function startedResumeReport(input: {
  state: OutcomeGraphState;
  dispatched: readonly OutcomeDispatchRequest[];
  effects: readonly PendingEffectRecord[];
  armed: readonly OutcomeArmedNode[];
  refusals: readonly OutcomeRuntimeRefusal[];
}): OutcomeResumeResult {
  return {
    kind: "started",
    state: input.state,
    dispatched: input.dispatched,
    // A first execution resolved no crash window: every launch it made is
    // reported in `dispatched`, and the effects it just wrote are the same
    // launches.
    reconciled: Object.freeze([]),
    // Nothing to diverge from either: a first execution has no earlier
    // local record and no host fact about one.
    divergences: Object.freeze([]),
    armed: input.armed,
    unsettledEffects: input.effects,
    refusals: input.refusals,
  };
}

export function controlledResumeReport(
  state: OutcomeGraphState,
  control: RunControlRecord,
  effects: readonly PendingEffectRecord[],
): OutcomeResumeResult {
  return {
    kind: "resumed",
    state,
    dispatched: Object.freeze([]),
    reconciled: Object.freeze([]),
    divergences: Object.freeze([]),
    armed: Object.freeze([]),
    unsettledEffects: effects,
    refusals: Object.freeze([
      ...controlledInFlightRefusals(state, control),
      ...(state.stop === undefined ? [] : stoppedInFlightRefusals(state)),
    ]),
    ...(state.stop === undefined ? {} : { stop: state.stop }),
    control,
  };
}

export function stoppedResumeReport(
  state: OutcomeGraphState,
  effects: readonly PendingEffectRecord[],
): OutcomeResumeResult {
  return {
    kind: "resumed",
    state,
    dispatched: Object.freeze([]),
    // A stopped run reconciles nothing: resolving an effect could only
    // report a launch or a question, and no launch is permitted here — so
    // it asks the host nothing and reports no divergence either.
    reconciled: Object.freeze([]),
    divergences: Object.freeze([]),
    armed: Object.freeze([]),
    unsettledEffects: effects,
    refusals: stoppedInFlightRefusals(state),
    stop: state.stop,
  };
}

export function reconciledResumeReport(input: {
  state: OutcomeGraphState;
  launched: readonly OutcomeDispatchRequest[];
  reconciled: readonly OutcomeReconciledEffect[];
  divergences: readonly OutcomeEffectDivergence[];
  effects: readonly PendingEffectRecord[];
  armed: readonly OutcomeArmedNode[];
  refusals: readonly OutcomeRuntimeRefusal[];
}): OutcomeResumeResult {
  return {
    kind: "resumed",
    state: input.state,
    dispatched: Object.freeze(input.launched),
    reconciled: input.reconciled,
    divergences: input.divergences,
    armed: input.armed,
    unsettledEffects: input.effects,
    refusals: Object.freeze([...input.refusals]),
  };
}
