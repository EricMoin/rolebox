import type { CompiledPlan } from "../compiler/plan.ts";
import type { AcceptanceLedgerTx } from "../ledger/types.ts";
import {
  OutcomeAdvanceRefusedError,
  advanceOutcomeGraph,
  readOutcomeGraphState,
  stateRecordOf,
  type OutcomeAdvance,
} from "./graph-state.ts";
import type { ProgressProjection } from "./progress.ts";
import type { AcceptedDecision } from "./acceptance.ts";
import type { HostInvocationIdentity } from "./host-identity.ts";
import {
  dispatchEffectIdOf,
} from "./dispatch-effects.ts";
import {
  acceptedResultReaderOf,
  type JustAcceptedResult,
} from "./inputs.ts";
import type { OutcomeRuntimeBudget } from "./runtime-budget.ts";
import type { OutcomeDispatchRecovery } from "./runtime-recovery.ts";
import type { AttemptCredentialSource } from "./attempt-credential.ts";
import { DispatchBudgetExhaustedError } from "./runtime-internals.ts";
import type { JoinedReduction } from "./runtime-internals.ts";

export interface ReduceContext {
  readonly graphId: string;
  readonly plan: CompiledPlan;
  readonly planRevision: string;
  readonly budget: OutcomeRuntimeBudget;
  readonly recovery: OutcomeDispatchRecovery;
  readonly credentialSource: AttemptCredentialSource;
}

export interface ReduceInput {
  readonly decision: AcceptedDecision;
  readonly now: number;
  readonly progress: readonly ProgressProjection[];
  readonly dispatchIdentity: HostInvocationIdentity | undefined;
  readonly justAccepted: JustAcceptedResult | undefined;
}

function claimSuccessorDispatches(
  context: ReduceContext,
  tx: AcceptanceLedgerTx,
  runId: string,
  intents: OutcomeAdvance["dispatches"],
  at: number,
): void {
  for (const intent of intents) {
    const refusal = context.budget.reserveDispatchIn(tx, runId, intent.nodeId, intent.attemptId, at);
    if (refusal !== undefined) throw new DispatchBudgetExhaustedError(refusal);
  }
}

export function reduceInTransaction(
  context: ReduceContext,
  tx: AcceptanceLedgerTx,
  input: ReduceInput,
): JoinedReduction {
  const { decision, now, progress, dispatchIdentity, justAccepted } = input;
  const record = tx.readGraphState(context.graphId);
  if (record === undefined) {
    throw new OutcomeAdvanceRefusedError(
      "state-ledger-disagreement",
      "outcome-runtime: the acceptance transaction sees no state snapshot for graph " +
      JSON.stringify(context.graphId) +
      " — nothing was applied",
    );
  }
  const current = readOutcomeGraphState(record, context.plan);
  const index = context.plan.nodes.findIndex(
    (node) => node.id === decision.nodeId,
  );
  const nodeState = index < 0 ? undefined : current.nodes[index];
  if (nodeState === undefined) {
    throw new OutcomeAdvanceRefusedError(
      "unknown-node",
      "outcome-runtime: the accepted decision names node " +
      JSON.stringify(decision.nodeId) +
      ", which the state does not carry — nothing was applied",
    );
  }
  if (nodeState.status === "settled") {
    const settled = tx
      .acceptedEvents(context.graphId)
      .some((event) => event.attemptId === decision.identity.attemptId);
    if (!settled) {
      throw new OutcomeAdvanceRefusedError(
        "state-ledger-disagreement",
        "outcome-runtime: node " +
        JSON.stringify(decision.nodeId) +
        " is settled in the state, but the ledger holds no accepted event for attempt " +
        JSON.stringify(decision.identity.attemptId) +
        " — refusing to advance on a state the ledger does not corroborate",
      );
    }
    return { result: {} };
  }
  const advance = advanceOutcomeGraph({
    plan: context.plan,
    state: current,
    decision,
    now,
    mintCredential: context.credentialSource,
    progress,
    // The invocation identity in effect for THIS submission (D9), written
    // onto every attempt this advance arms. Absent records nothing, which is
    // the honest statement for a host that declared no identity.
    ...(dispatchIdentity === undefined ? {} : { dispatchIdentity }),
    // THE DURABLE FACTS THE INPUT BINDING IS ASSEMBLED FROM (D6), read
    // through THIS transaction, with the result this very acceptance commits
    // overlaid because no read can see it yet.
    readAcceptedResult: acceptedResultReaderOf(context.graphId, tx, justAccepted),
  });
  const effects = advance.dispatches.map((intent) => ({
    effectId: dispatchEffectIdOf(intent.attemptId),
    // THE EFFECT IS THE ARMED ATTEMPT'S OWN (P3 item 2). `intent.attemptId` is
    // the attempt this dispatch is FOR, and it is not the submitting attempt:
    // accepting `work#1` in a `work -> review` chain arms `review#2`, so the
    // row must carry `review#2` — the attempt its effect id already names —
    // or every attempt-scoped fence (the run's unsettled-effect block, a
    // superseded run's acceptance guard) would join it to the settled feeder
    // whose acceptance decided to arm it, and the live successor execution
    // would be exempt from all of them.
    attemptId: intent.attemptId,
    kind: "dispatch",
    // CREDENTIAL-FREE payload: the durable effect names the dispatch target
    // and nothing else. Neither the effect nor the state carries the
    // credential itself — the state records its digest and the HOST's store
    // holds the value the launch is delivered with.
    payload: context.recovery.dispatchPayloadOf(intent),
  }));
  return {
    result: {
      effects: Object.freeze(effects),
      settle: (writeTx) => {
        // ── The budget moves WITH the settlement (P3 item 3) ─────────────
        //
        // THE SETTLED ATTEMPT'S CLAIM IS WITHDRAWN FIRST, in this same
        // transaction, so a node a loop re-arms is not refused headroom by the
        // very attempt whose acceptance freed it. It is released, not zeroed:
        // no usage was reported HERE, so its consumption stays UNKNOWN (a
        // platform report that arrives later still reconciles it).
        //
        // THE RUN COMES FROM THE STATE ROW THIS TRANSACTION READ, not from a
        // second read: the acceptance is committing against exactly that run,
        // and a substrate that mints no run identity has no budget rows to
        // move (its attempts were never claimed).
        const settledRunId = record.runId;
        if (settledRunId !== undefined) {
          context.budget.releaseDispatchClaim(
            writeTx,
            settledRunId,
            decision.nodeId,
            decision.identity.attemptId,
            now,
          );
          // EVERY SUCCESSOR THIS ACCEPTANCE ARMS IS CLAIMED BEFORE IT IS
          // WRITTEN. A node with no headroom throws, which rolls the entire
          // acceptance back: the graph never commits a state whose successor
          // cannot be dispatched.
          claimSuccessorDispatches(context, writeTx, settledRunId, advance.dispatches, now);
        }
        writeTx.writeGraphState(stateRecordOf(advance.state, now));
        // THE ATTEMPT'S DISPATCH IS COMPLETE ONCE ITS OUTCOME IS ACCEPTED
        // (D8). The transition rides the SAME transaction as the settlement,
        // so an effect can never be left unsettled by an attempt the state
        // already records as settled. A missing or already-terminal row is
        // not an error here: a body that predates the effect (or a row a
        // fixture stripped) must not fail an acceptance, and a terminal row
        // is exactly what this transition wants it to be.
        writeTx.markEffectDone(
          context.graphId,
          dispatchEffectIdOf(decision.identity.attemptId),
        );
      },
    },
    advance,
  };
}
