/**
 * STARTUP AND RE-EXECUTION flows of the outcome-protocol runtime.
 *
 * `start` mints the run identity and starting snapshot in one transaction and
 * launches the entry dispatches after the commit; `reexecute` mints a successor
 * run for a terminal graph under the same transaction and launch rules. Both
 * share the runtime's preflight/state coordination and differ only in what they
 * prepare and commit.
 */
import type {
  AcceptanceLedgerTx,
  RunControlRecord,
} from "../ledger/types.ts";
import { OutcomeStateError, entryNodesOf, readOutcomeGraphState, type OutcomeGraphState } from "./graph-state.ts";
import type {
  OutcomeRuntimeRefusal,
  OutcomeStartResult,
  OutcomeReexecutionResult,
} from "./runtime-contract.ts";
import {
  controlStopRefusal,
  inputRefusalOf,
  refused,
  runControl,
  stateRefusal,
} from "./runtime-refusals.ts";
import {
  ReexecutionRacedError,
  armedReading,
  runIdentityOf,
} from "./runtime-readings.ts";
import {
  DispatchBudgetExhaustedError,
  DispatchInputBlockedError,
  StartGuardRefusedError,
  type OutcomeStartGuardOptions,
} from "./runtime-internals.ts";
import { mintRunInTransaction } from "./runtime-run-mint.ts";
import {
  mintSuccessorRunInTransaction,
  prepareReexecution,
} from "./runtime-reexecution.ts";
import type { OutcomeDispatchRequest } from "./dispatch-effects.ts";
import type { OutcomeRuntimeCoordination } from "./runtime-coordination.ts";

/**
 * Dispatch the plan's entry nodes and persist the starting state.
 *
 * IDEMPOTENT: a graph that already has a state snapshot is reported as
 * `already-started` and NOT re-dispatched — re-running an entry node would
 * overwrite the attempt a settled node's replay identity depends on.
 */
export function startOutcomeGraph(
  coordination: OutcomeRuntimeCoordination,
  now?: number,
  options?: OutcomeStartGuardOptions,
): OutcomeStartResult {
  // THE RUN PREFLIGHT, in its one order (see OutcomeRuntimeCoordination.runPreflight).
  const preflight = coordination.runPreflight(now);
  if ("refusal" in preflight) return refused([preflight.refusal]);
  const { at, dispatchIdentity } = preflight;

  // A RUN-WIDE TRUSTED CONTROL COMMAND OUTRANKS STARTING. A run
  // that was cancelled or budget-stopped is never begun again — not by a re-declare
  // whose id resolves to a stopped run, and not by a recovery window that
  // found the run row without a snapshot. The check runs before anything is
  // read as this plan's state and before anything is written, so the stop is
  // preserved exactly as it was recorded. It is repeated inside the start
  // transaction below, so a command that commits in this window still wins.
  const control = runControl(coordination.ledger, coordination.graphId);
  if (control !== undefined) {
    return refused([controlStopRefusal(coordination.graphId, control)]);
  }

  const entries = entryNodesOf(coordination.plan);
  const noEntryRefusal: OutcomeRuntimeRefusal | undefined =
    entries.length === 0
      ? {
        code: "no-entry-node",
        message:
          "outcome-runtime: plan revision " +
          coordination.planRevision +
          " declares no entry node — every node is the target of a non-loop edge, so " +
          "there is no node a run could start from",
      }
      : undefined;

  // THE RUN IDENTITY the whole run is addressed by. It is minted
  // HERE, inside the transaction that commits the first snapshot, so a run id
  // without the state it names is unrepresentable; `mintRun` keeps the
  // identity an earlier writer recorded, so two processes that raced this
  // graph's first execution agree on ONE run instead of each minting its own.
  // A graph that was RE-EXECUTED already holds runs, and `mintRun` then answers
  // the CURRENT one — the successor of a terminal run is minted exclusively by
  // `reexecute`, never by a repeated start.
  const runId = runIdentityOf(coordination.graphId, at);

  type StartTransactionOutcome =
    | {
      readonly kind: "started";
      readonly state: OutcomeGraphState;
      readonly dispatched: readonly OutcomeDispatchRequest[];
    }
    | { readonly kind: "already-started"; readonly state: OutcomeGraphState }
    | { readonly kind: "control-stopped"; readonly control: RunControlRecord }
    | { readonly kind: "no-entry"; readonly refusal: OutcomeRuntimeRefusal }
    | { readonly kind: "state-unreadable"; readonly error: unknown };

  // ONE transaction for the idempotence check, the run identity, the starting
  // snapshot, its dispatch intents AND the credential record every armed
  // attempt is settled with. The snapshot-exists check is INSIDE this
  // transaction (and the transaction takes the write lock up front with
  // `IMMEDIATE`), so two concurrent starts serialize: the loser reads the
  // winner's committed snapshot and answers `already-started` without writing
  // a row, overwriting a snapshot or launching a second dispatch. There is no
  // acceptance to join yet; what must not come apart is the run identity, the
  // state that records the attempt, the effect that says the attempt is to be
  // started, and the credential the host store must hold for it. The mint is
  // synchronous and its store write joins this open boundary, so a start that
  // rolls back leaves no credential row for an attempt that does not exist.
  // The dispatch seam runs only after the commit, and what it cannot deliver
  // stays a durable, reconcilable row.
  const beforeStart = options?.beforeStartInTransaction;
  let outcome: StartTransactionOutcome;
  try {
    outcome = coordination.ledger.runInTransaction(
      (tx: AcceptanceLedgerTx): StartTransactionOutcome => {
        const stopped = tx.runs?.readRunControl(coordination.graphId);
        if (stopped !== undefined) return { kind: "control-stopped", control: stopped };
        let existing: OutcomeGraphState | undefined;
        try {
          const record = tx.readGraphState(coordination.graphId);
          if (record !== undefined) {
            existing = readOutcomeGraphState(record, coordination.plan);
          }
        } catch (error) {
          return { kind: "state-unreadable", error };
        }
        if (existing !== undefined) return { kind: "already-started", state: existing };
        if (noEntryRefusal !== undefined) {
          return { kind: "no-entry", refusal: noEntryRefusal };
        }
        if (beforeStart !== undefined) {
          const blocked = beforeStart(tx);
          if (blocked !== undefined) throw new StartGuardRefusedError(blocked);
        }
        const run = mintRunInTransaction(coordination.runMintContext(), tx, at, {
          runId,
          // The identity the run's attempts are armed under. Absent when the
          // host declared none: the absence IS the record, and no later process
          // back-fills one.
          dispatchIdentity,
          // A first run starts its graph-wide attempt counter at zero; a
          // re-execution continues it, so attempt ids are unique for
          // the whole graph and a later run can never address an earlier run's
          // attempt.
          fromAttemptSeq: 0,
        });
        return { kind: "started", state: run.state, dispatched: run.dispatched };
      },
      "immediate",
    );
  } catch (error) {
    if (error instanceof StartGuardRefusedError) return refused([error.refusal]);
    // A dispatch the declared budget did not authorize rolls the WHOLE start
    // back — no run identity, no state, no effect, no credential — and is
    // answered the named refusal the store's claim produced.
    if (error instanceof DispatchBudgetExhaustedError) return refused([error.refusal]);
    // An ENTRY dispatch whose declared inputs cannot be resolved rolls the
    // whole start back the same way: nothing is written, and the caller
    // is answered one named refusal per input that could not be resolved.
    if (error instanceof DispatchInputBlockedError) {
      return refused(error.refusals.map(inputRefusalOf));
    }
    throw error;
  }
  if (outcome.kind === "state-unreadable") {
    return refused([stateRefusal(coordination.graphId, outcome.error)]);
  }
  if (outcome.kind === "control-stopped") {
    return refused([controlStopRefusal(coordination.graphId, outcome.control)]);
  }
  if (outcome.kind === "no-entry") return refused([outcome.refusal]);
  if (outcome.kind === "already-started") {
    return { kind: "already-started", state: outcome.state };
  }
  coordination.recovery.launch(outcome.dispatched);
  return { kind: "started", state: outcome.state, dispatched: outcome.dispatched };
}

/**
 * RE-EXECUTE one terminal run as a NEW RUN ("终态图重新执行：
 * 创建新 run，保留旧 run 和回执").
 *
 * The successor repeats the plan revision its predecessor executed. A runtime
 * carrying a DIFFERENT plan revision refuses with `plan-revision-mismatch`:
 * the durable store does not keep a plan body per historical run, so minting a
 * changed-revision run would produce state no definition-driven reader could
 * decode. Changing a graph's plan requires a new graph id rather than a
 * silent in-place replan.
 */
export function reexecuteOutcomeGraph(
  coordination: OutcomeRuntimeCoordination,
  now?: number,
  options?: OutcomeStartGuardOptions,
): OutcomeReexecutionResult {
  // THE RUN PREFLIGHT, in its one order (see OutcomeRuntimeCoordination.runPreflight).
  const preflight = coordination.runPreflight(now);
  if ("refusal" in preflight) return refused([preflight.refusal]);
  const { at, dispatchIdentity } = preflight;

  const prepared = prepareReexecution({
    graphId: coordination.graphId,
    plan: coordination.plan,
    planRevision: coordination.planRevision,
    at,
    ledger: coordination.ledger,
    readStateRecord: () => coordination.readStateRecord(),
  });
  if (prepared.kind === "refusal") return prepared.result;
  const { run, position, successorRunId } = prepared;

  // THE INVENTORY READ IS A PRECONDITION OF THE COMMIT. Reading it
  // before the transaction means a ledger that cannot answer refuses while
  // nothing has been minted; a read that fails AFTER the commit is thrown
  // rather than silently reported as an empty inventory.
  const effectsPreflight = coordination.unsettledEffectsReading();
  if (effectsPreflight.kind === "refused") return refused([effectsPreflight.refusal]);

  let started: { state: OutcomeGraphState; dispatched: readonly OutcomeDispatchRequest[] };
  try {
    const beforeStart = options?.beforeStartInTransaction;
    started = coordination.ledger.runInTransaction(
      (tx) =>
        mintSuccessorRunInTransaction(coordination.runMintContext(), tx, {
          at,
          successorRunId,
          run,
          dispatchIdentity,
          position,
          beforeStart,
        }),
      beforeStart !== undefined ? "immediate" : undefined,
    );
  } catch (error) {
    if (error instanceof StartGuardRefusedError) return refused([error.refusal]);
    if (error instanceof ReexecutionRacedError) {
      return refused([
        {
          code: "reexecution-raced",
          path: "$.runId",
          message:
            "outcome-runtime: the re-execution of run " +
            JSON.stringify(run.runId) +
            " lost the race for the current run (" +
            error.message +
            ") — nothing was written and no run was minted; re-read the graph to address " +
            "the run that stands",
        },
      ]);
    }
    if (error instanceof OutcomeStateError) {
      return refused([stateRefusal(coordination.graphId, error)]);
    }
    // A successor run whose entry dispatch the declared budget did not
    // authorize rolls the whole mint back — run row, order link, state, effect
    // and credential — and is answered the named refusal.
    if (error instanceof DispatchBudgetExhaustedError) return refused([error.refusal]);
    // The same rule for an entry dispatch whose declared inputs cannot be
    // resolved: the whole mint rolls back and the refusals are named, so
    // a re-executed run never begins on a hole.
    if (error instanceof DispatchInputBlockedError) {
      return refused(error.refusals.map(inputRefusalOf));
    }
    throw error;
  }
  coordination.recovery.launch(started.dispatched);
  const armed = armedReading(started.state);
  const unsettled = coordination.unsettledEffectsAfterCommit();
  return {
    kind: "reexecuted",
    runId: successorRunId,
    runSeq: run.runSeq + 1,
    planRevision: coordination.planRevision,
    fromRunId: run.runId,
    state: started.state,
    dispatched: started.dispatched,
    // The inventory is read AFTER the launch, from the state the transaction
    // committed: a failed launch leaves its effect unsettled and still listed,
    // so nothing this report omits was silently dropped. A read failure here
    // is thrown (see unsettledEffectsAfterCommit), never reported as "none".
    armed,
    unsettledEffects: unsettled,
  };
}
