/**
 * RESUME / RESTART RECOVERY entry point of the outcome-protocol runtime.
 *
 * Reads the persisted state (or first-starts a graph with none), honors the
 * run-wide control and stopped-run reports, checks the effect inventory before
 * any side effect, and delegates crash-window reconciliation to the dispatch
 * recovery collaborator.
 */
import type { GraphStateRecord } from "../ledger/types.ts";
import type { OutcomeResumeResult } from "./runtime-contract.ts";
import {
  readRuntimeClock,
  refused,
  runControl,
} from "./runtime-refusals.ts";
import { armedReading } from "./runtime-readings.ts";
import {
  controlledResumeReport,
  graphMismatchRefusal,
  missingStateAfterStartRefusal,
  reconciledResumeReport,
  startedResumeReport,
  stoppedResumeReport,
} from "./runtime-resume.ts";
import type { OutcomeStartGuardOptions } from "./runtime-internals.ts";
import { startOutcomeGraph } from "./runtime-startup.ts";
import type { OutcomeRuntimeCoordination } from "./runtime-coordination.ts";

/**
 * Continue this graph from its PERSISTED state — the restart-recovery entry
 * point.
 */
export function resumeOutcomeGraph(
  coordination: OutcomeRuntimeCoordination,
  now?: number,
  options?: OutcomeStartGuardOptions,
): OutcomeResumeResult {
  const at = readRuntimeClock(coordination.clock, now);
  if (typeof at !== "number") return refused([at]);
  const unavailable = coordination.executionCapabilityRefusal();
  if (unavailable !== undefined) return refused([unavailable]);
  const undispatchable = coordination.dispatchPreconditionRefusal();
  if (undispatchable !== undefined) return refused([undispatchable]);

  const initial = coordination.readStateRecord();
  if ("refusal" in initial) return refused([initial.refusal]);
  let record: GraphStateRecord | undefined = initial.record;

  if (record === undefined) {
    // FIRST EXECUTION. No state has ever been written for this graph, so the
    // run begins from the SAVED plan — the same plan a later recovery reads
    // back and continues, not a second interpretation of
    // it. A concurrent process that started the graph between the read above
    // and this write makes start() answer `already-started`; that state is
    // then resumed below instead of being reported as a fresh start.
    //
    // THE EFFECT INVENTORY IS CHECKED BEFORE THE START: a ledger that
    // cannot answer pendingEffects refuses while nothing has been committed
    // or dispatched, instead of returning `refused` after start() already
    // advanced the state and launched the entry dispatches.
    const effectsPreflight = coordination.unsettledEffectsReading();
    if (effectsPreflight.kind === "refused") return refused([effectsPreflight.refusal]);
    const started = startOutcomeGraph(coordination, at, options);
    if (started.kind === "refused") return started;
    if (started.kind === "started") {
      const effects = coordination.unsettledEffectsAfterCommit();
      return startedResumeReport({
        state: started.state,
        dispatched: started.dispatched,
        effects,
        armed: armedReading(started.state),
        refusals: Object.freeze([]),
      });
    }
    const reread = coordination.readStateRecord();
    if ("refusal" in reread) return refused([reread.refusal]);
    record = reread.record;
    if (record === undefined) {
      return refused([missingStateAfterStartRefusal(coordination.graphId)]);
    }
  }

  // The state belongs to THIS graph before it is read as this plan's state:
  // a record for another graph is a different, nameable disagreement than a
  // record bound to another revision of this one.
  if (record.graphId !== coordination.graphId) {
    return refused([graphMismatchRefusal(coordination.graphId, record.graphId)]);
  }

  const stateReading = coordination.readPlanState(record);
  if (stateReading.kind === "refused") return refused([stateReading.refusal]);
  const state = stateReading.value;

  // A RUN A RUN-WIDE TRUSTED CONTROL COMMAND STOPPED IS REPORTED, NOT
  // CONTINUED. It is the same rule as the declared stop below,
  // one level up: a cancelled or budget-stopped RUN launches nothing, arms
  // nothing and reconciles nothing, so a second resume (and every boot sweep
  // after it) reports the SAME control fact and clears nothing. A node-scoped
  // `failure`/`timeout` is NOT this case — it stopped one attempt, so the run
  // continues and the reconciliation below runs, refusing to (re-)launch the
  // stopped attempt's effect.
  //
  // The attempts a RUN-WIDE stop left in flight are NOT armed — no submission
  // can settle them — and they are named in `refusals`, with their effects
  // still in `unsettledEffects`: an external execution whose fate this process
  // cannot confirm stays VISIBLE instead of being hidden to make the stop look
  // converged.
  const control = runControl(coordination.ledger, coordination.graphId);
  if (control !== undefined) {
    const stopped = coordination.unsettledEffectsReading();
    if (stopped.kind === "refused") return refused([stopped.refusal]);
    return controlledResumeReport({
      state,
      control,
      effects: stopped.value,
    });
  }

  // A STOPPED RUN IS REPORTED, NOT CONTINUED. Nothing is launched — not even a
  // `pending` effect the crash window left behind — and nothing is offered as
  // armed, because no submission can settle anything once the run has stopped.
  // Reading and reporting are the only things this call does, so a second
  // resume reports the same stop and dispatches nothing (the `started` effect
  // bookkeeping below is what would otherwise move a row).
  if (state.stop !== undefined) {
    const effects = coordination.unsettledEffectsReading();
    if (effects.kind === "refused") return refused([effects.refusal]);
    return stoppedResumeReport({
      state,
      effects: effects.value,
    });
  }

  // THE EFFECT INVENTORY IS CHECKED BEFORE RECONCILE: reconcile can
  // re-issue a credential, rewrite state or launch a create, so a ledger that
  // cannot answer the inventory must refuse before those side effects, never
  // after them as a misleading "nothing happened" refusal.
  const effectsPreflight = coordination.unsettledEffectsReading();
  if (effectsPreflight.kind === "refused") return refused([effectsPreflight.refusal]);
  const resolved = coordination.recovery.reconcile(state, at);
  if ("refusal" in resolved) return refused([resolved.refusal]);
  const effects = coordination.unsettledEffectsAfterCommit();
  // A RE-ISSUE REWROTE THE STATE, so the report carries the state that is
  // actually stored now: the pre-reconcile read differs from it in the
  // re-issued attempt's credential digest and in the record's timestamp, and
  // reporting the stale read would describe a state no reader can find. The
  // re-read cannot fail the resume — a failed read keeps the state this call
  // already reconciled and reported.
  let reported = state;
  if (resolved.reissued) {
    try {
      reported = coordination.state() ?? state;
    } catch {
      reported = state;
    }
  }
  // The armed report is credential-free by construction: a dispatched entry
  // always carries the credential digest its state requires, so every
  // in-flight attempt is reported as armed.
  return reconciledResumeReport({
    state: reported,
    launched: resolved.launched,
    reconciled: resolved.reconciled,
    divergences: resolved.divergences,
    effects,
    armed: armedReading(reported),
    refusals: resolved.refusals,
  });
}
