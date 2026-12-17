import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptanceLedger,
  AcceptanceLedgerTx,
  PendingEffectRecord,
  StoredRunIdentity,
} from "../ledger/types.ts";
import type { OutcomeGraphState } from "./graph-state.ts";
import {
  OutcomeStateError,
  readOutcomeGraphState,
} from "./graph-state.ts";
import {
  blockingReexecutionEffectsOf,
  type OutcomeDispatchRequest,
} from "./dispatch-effects.ts";
import {
  ReexecutionRacedError,
  rawRunPositionOf,
  reexecutionRunIdentityOf,
  type RunPositionReading,
} from "./runtime-readings.ts";
import { ledgerReadRefusal, refused } from "./runtime-refusals.ts";
import type { OutcomeReexecutionResult } from "./runtime-contract.ts";
import type { StateRecordReading } from "./runtime-settlement.ts";
import { StartGuardRefusedError } from "./runtime-internals.ts";
import {
  mintRunInTransaction,
  type RunMintContext,
} from "./runtime-run-mint.ts";
import type { HostInvocationIdentity } from "./host-identity.ts";
import type { OutcomeRuntimeRefusal } from "./refusal.ts";

export type { RunPositionReading } from "./runtime-readings.ts";

export interface ReexecutionPreparationInput {
  graphId: string;
  plan: CompiledPlan;
  planRevision: string;
  at: number;
  ledger: AcceptanceLedger;
  readStateRecord: () => StateRecordReading;
}

export type ReexecutionPreparation =
  | { kind: "refusal"; result: OutcomeReexecutionResult }
  | { kind: "prepared"; run: StoredRunIdentity; position: RunPositionReading; successorRunId: string };

export function prepareReexecution(input: ReexecutionPreparationInput): ReexecutionPreparation {
  const graphId = input.graphId;
  const runs = input.ledger.runs;
  if (runs === undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "reexecution-not-authorized",
        path: "$.graphId",
        message:
          "outcome-runtime: this substrate holds no run/control surface, so it can hold " +
          "neither a run identity nor the trusted order a re-execution requires — nothing " +
          "was re-executed",
      },
    ]) };
  }
  const run = runs.readRun(graphId);
  if (run === undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "graph-not-started",
        path: "$.graphId",
        message:
          "outcome-runtime: graph " +
          JSON.stringify(graphId) +
          " holds no run identity, so there is no terminal run to re-execute",
      },
    ]) };
  }
  if (run.planRevision !== input.planRevision) {
    return { kind: "refusal", result: refused([
      {
        code: "plan-revision-mismatch",
        path: "$.planRevision",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " of graph " +
          JSON.stringify(graphId) +
          " was recorded under plan revision " +
          JSON.stringify(run.planRevision) +
          ", but this runtime carries plan revision " +
          JSON.stringify(input.planRevision) +
          " — a re-executed run may only repeat the plan revision its predecessor " +
          "executed, because the durable store keeps no plan body per historical run; " +
          "a changed plan is refused rather than minting a run no reader could decode, " +
          "and nothing was re-executed",
      },
    ]) };
  }
  const order = runs.readReexecution(graphId, run.runId);
  if (order === undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "reexecution-not-authorized",
        path: "$.runId",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " of graph " +
          JSON.stringify(graphId) +
          " carries no trusted order to be re-executed, and a new run is a trusted " +
          "decision rather than a side effect of reading — apply the run-scoped " +
          "\"retry\" control command first, and nothing was re-executed",
      },
    ]) };
  }
  if (order.successorRunId !== undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "reexecution-raced",
        path: "$.runId",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " was already re-executed as run " +
          JSON.stringify(order.successorRunId) +
          " while this call saw it as current — nothing was written; re-read the graph to " +
          "address the run that stands",
      },
    ]) };
  }

  const read = input.readStateRecord();
  if ("refusal" in read) return { kind: "refusal", result: refused([read.refusal]) };
  const record = read.record;
  if (record === undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "unreadable-state",
        path: "$.graphId",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " of graph " +
          JSON.stringify(graphId) +
          " holds no state snapshot, so neither its terminal position nor its attempt " +
          "counter can be established — nothing was re-executed",
      },
    ]) };
  }
  const position = rawRunPositionOf(record.body);
  if (position === undefined) {
    return { kind: "refusal", result: refused([
      {
        code: "unreadable-state",
        path: "$.body",
        message:
          "outcome-runtime: the state snapshot of run " +
          JSON.stringify(run.runId) +
          " does not carry a readable phase and attempt counter, so a successor run " +
          "cannot continue its attempt sequence without risking an attempt id collision " +
          "— nothing was re-executed",
      },
    ]) };
  }
  // A snapshot THIS plan can verify is read fully, so the terminal check and
  // the blocking-effect check below use the state's own node entries. A snapshot
  // whose revision disagrees with this plan is read defensively instead: the
  // run row above must match (a changed-revision re-execution is refused), but
  // a legacy or manually written state/revision disagreement must not crash the
  // terminal-position check.
  let state: OutcomeGraphState | undefined;
  try {
    state = readOutcomeGraphState(record, input.plan);
  } catch (error) {
    // ONLY a structured state-reading refusal (a legacy/manual snapshot whose
    // revision disagrees with this plan) takes the defensive branch. Any other
    // error is a real failure and must not be hidden as a conservative read.
    if (!(error instanceof OutcomeStateError)) throw error;
    state = undefined;
  }
  const control = runs.readRunControlOf(graphId, run.runId);
  const terminal =
    control !== undefined || position.phase === "complete" || position.phase === "stopped";
  if (!terminal) {
    return { kind: "refusal", result: refused([
      {
        code: "reexecution-not-terminal",
        path: "$.runId",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " of graph " +
          JSON.stringify(graphId) +
          " is " +
          position.phase +
          " and carries no control fact, so it is still executing — re-executing the " +
          "graph would run nodes this run has not finished; a node-scoped \"retry\" is " +
          "the command for a live run, and nothing was re-executed",
      },
    ]) };
  }

  let effects: readonly PendingEffectRecord[];
  try {
    effects = input.ledger.pendingEffects(graphId, run.runId);
  } catch (error) {
    return { kind: "refusal", result: refused([ledgerReadRefusal(graphId, error)]) };
  }
  let confirmedCancellations: readonly string[];
  try {
    confirmedCancellations = input.ledger.confirmedCancelAttempts(graphId, run.runId);
  } catch (error) {
    return { kind: "refusal", result: refused([ledgerReadRefusal(graphId, error)]) };
  }
  const blocking = blockingReexecutionEffectsOf(effects, {
    cancelled: new Set(confirmedCancellations),
    ...(state === undefined
      ? {}
      : {
        inFlight: new Set(
          state.nodes.flatMap((node) =>
            (node.status === "dispatched" || node.status === "cancelled") &&
            node.attemptId !== undefined
              ? [node.attemptId]
              : [],
          ),
        ),
        settled: new Set(
          state.nodes.flatMap((node) =>
            node.status === "settled" && node.attemptId !== undefined
              ? [node.attemptId]
              : [],
          ),
        ),
      }),
  });
  if (blocking.length > 0) {
    return { kind: "refusal", result: refused([
      {
        code: "reexecution-unsettled-effects",
        path: "$.runId",
        message:
          "outcome-runtime: run " +
          JSON.stringify(run.runId) +
          " of graph " +
          JSON.stringify(graphId) +
          " still owes external work whose fate is unknown — " +
          blocking
            .map(
              (effect) =>
                effect.effectId +
                " (attempt " +
                effect.attemptId +
                ", " +
                effect.status +
                ")",
            )
            .join(", ") +
          " — so re-executing the graph could run a side effect that is still live; a " +
          "platform-confirmed cancellation of those attempts clears them, and nothing " +
          "was re-executed",
      },
    ]) };
  }

  return {
    kind: "prepared",
    run,
    position,
    successorRunId: reexecutionRunIdentityOf(graphId, input.at, run.runSeq + 1),
  };
}

export function mintSuccessorRunInTransaction(
  context: RunMintContext,
  tx: AcceptanceLedgerTx,
  input: {
    at: number;
    successorRunId: string;
    run: StoredRunIdentity;
    dispatchIdentity: HostInvocationIdentity | undefined;
    position: { attemptSeq: number };
    beforeStart?: (tx: AcceptanceLedgerTx) => OutcomeRuntimeRefusal | undefined;
  },
): { state: OutcomeGraphState; dispatched: readonly OutcomeDispatchRequest[] } {
  if (input.beforeStart !== undefined) {
    const blocked = input.beforeStart(tx);
    if (blocked !== undefined) throw new StartGuardRefusedError(blocked);
  }
  const runs = tx.runs;
  if (runs === undefined) {
    // A missing run port inside the transaction is a substrate/contract
    // failure, not a race: report it as such instead of misclassifying it as
    // "current-run-moved".
    throw new Error(
      "outcome-runtime: the re-execution transaction holds no run surface, so the " +
        "successor run cannot be minted — nothing was re-executed",
    );
  }
  const successor = runs.mintNextRun(
    {
      graphId: context.graphId,
      runId: input.successorRunId,
      startedAt: input.at,
      planRevision: context.planRevision,
    },
    input.run.runId,
  );
  if (successor === undefined) throw new ReexecutionRacedError("current-run-moved");
  const marked = runs.markReexecutionExecuted(
    context.graphId,
    input.run.runId,
    input.successorRunId,
    input.at,
  );
  if (marked !== true) throw new ReexecutionRacedError("order-already-consumed");
  return mintRunInTransaction(context, tx, input.at, {
    runId: input.successorRunId,
    dispatchIdentity: input.dispatchIdentity,
    // THE ATTEMPT COUNTER CONTINUES (see the method doc): a successor run
    // can never mint an attempt id an earlier run already used, so the old
    // attempt's receipts and accepted events stay addressable and a stale
    // credential can never resolve to the successor's attempt.
    fromAttemptSeq: input.position.attemptSeq,
  });
}
