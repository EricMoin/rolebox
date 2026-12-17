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

/**
 * Every report array is a FROZEN COPY: report values are immutable to their
 * consumer and a builder never freezes or mutates a caller-owned array.
 */
function frozenCopy<T>(items: readonly T[]): readonly T[] {
  const copy: T[] = [...items];
  // Preserve any non-index own properties of the source array (e.g. an
  // inventory value that also carries a discriminant field) without freezing
  // the caller-owned array itself.
  for (const key of Object.keys(items)) {
    if (/^(?:0|[1-9]\d*)$/.test(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(items, key);
    if (descriptor !== undefined) Object.defineProperty(copy, key, descriptor);
  }
  return Object.freeze(copy);
}

function frozenEmpty<T>(): readonly T[] {
  return Object.freeze([]);
}

export interface StartedResumeReportInput {
  readonly state: OutcomeGraphState;
  readonly dispatched: readonly OutcomeDispatchRequest[];
  readonly effects: readonly PendingEffectRecord[];
  readonly armed: readonly OutcomeArmedNode[];
  readonly refusals: readonly OutcomeRuntimeRefusal[];
}

export function startedResumeReport(
  input: StartedResumeReportInput,
): OutcomeResumeResult {
  return {
    kind: "started",
    state: input.state,
    dispatched: frozenCopy(input.dispatched),
    // A first execution resolved no crash window: every launch it made is
    // reported in `dispatched`, and the effects it just wrote are the same
    // launches.
    reconciled: frozenEmpty(),
    // Nothing to diverge from either: a first execution has no earlier
    // local record and no host fact about one.
    divergences: frozenEmpty(),
    armed: frozenCopy(input.armed),
    unsettledEffects: frozenCopy(input.effects),
    refusals: frozenCopy(input.refusals),
  };
}

export interface ControlledResumeReportInput {
  readonly state: OutcomeGraphState;
  readonly control: RunControlRecord;
  readonly effects: readonly PendingEffectRecord[];
}

export function controlledResumeReport(
  input: ControlledResumeReportInput,
): OutcomeResumeResult {
  const { state, control } = input;
  return {
    kind: "resumed",
    state,
    dispatched: frozenEmpty(),
    reconciled: frozenEmpty(),
    divergences: frozenEmpty(),
    armed: frozenEmpty(),
    unsettledEffects: frozenCopy(input.effects),
    refusals: Object.freeze([
      ...controlledInFlightRefusals(state, control),
      // A `control-stopped` stop record is the state's own projection of the
      // SAME control fact: reporting it again would double-name every
      // abandoned node under two codes (`control-stopped` and `graph-stopped`).
      ...(state.stop === undefined || state.stop.reason === "control-stopped"
        ? []
        : stoppedInFlightRefusals(state)),
    ]),
    ...(state.stop === undefined ? {} : { stop: state.stop }),
    control,
  };
}

export interface StoppedResumeReportInput {
  readonly state: OutcomeGraphState;
  readonly effects: readonly PendingEffectRecord[];
}

export function stoppedResumeReport(
  input: StoppedResumeReportInput,
): OutcomeResumeResult {
  const { state } = input;
  return {
    kind: "resumed",
    state,
    dispatched: frozenEmpty(),
    // A stopped run reconciles nothing: resolving an effect could only
    // report a launch or a question, and no launch is permitted here — so
    // it asks the host nothing and reports no divergence either.
    reconciled: frozenEmpty(),
    divergences: frozenEmpty(),
    armed: frozenEmpty(),
    unsettledEffects: frozenCopy(input.effects),
    refusals: frozenCopy(stoppedInFlightRefusals(state)),
    stop: state.stop,
  };
}

export interface ReconciledResumeReportInput {
  readonly state: OutcomeGraphState;
  readonly launched: readonly OutcomeDispatchRequest[];
  readonly reconciled: readonly OutcomeReconciledEffect[];
  readonly divergences: readonly OutcomeEffectDivergence[];
  readonly effects: readonly PendingEffectRecord[];
  readonly armed: readonly OutcomeArmedNode[];
  readonly refusals: readonly OutcomeRuntimeRefusal[];
}

export function reconciledResumeReport(
  input: ReconciledResumeReportInput,
): OutcomeResumeResult {
  return {
    kind: "resumed",
    state: input.state,
    dispatched: frozenCopy(input.launched),
    reconciled: frozenCopy(input.reconciled),
    divergences: frozenCopy(input.divergences),
    armed: frozenCopy(input.armed),
    unsettledEffects: frozenCopy(input.effects),
    refusals: frozenCopy(input.refusals),
  };
}
