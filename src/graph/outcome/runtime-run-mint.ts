import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptanceLedgerTx,
  PendingEffectRecord,
  StoredRunIdentity,
} from "../ledger/types.ts";
import {
  CURRENT_OUTCOME_STATE_BODY,
  stateRecordOf,
  type OutcomeGraphState,
  type OutcomeNodeState,
} from "./graph-state.ts";
import type { OutcomeLoopProgress } from "./progress.ts";
import {
  attemptCredentialBinding,
  attemptCredentialDigest,
  mintAttemptCredential,
  type AttemptCredentialSource,
} from "./attempt-credential.ts";
import type { HostInvocationIdentity } from "./host-identity.ts";
import {
  dispatchEffectIdOf,
  type OutcomeDispatchRequest,
} from "./dispatch-effects.ts";
import {
  acceptedResultReaderOf,
  assembleDownstreamInput,
} from "./inputs.ts";
import { entryNodesOf } from "./graph-state.ts";
import type { OutcomeRuntimeBudget } from "./runtime-budget.ts";
import type { OutcomeDispatchRecovery } from "./runtime-recovery.ts";
import {
  DispatchBudgetExhaustedError,
  DispatchInputBlockedError,
} from "./runtime-internals.ts";

export interface RunMintContext {
  readonly graphId: string;
  readonly planRevision: string;
  readonly plan: CompiledPlan;
  readonly budget: OutcomeRuntimeBudget;
  readonly credentialSource: AttemptCredentialSource;
  readonly recovery: OutcomeDispatchRecovery;
}

export interface RunMintInput {
  readonly runId: string;
  readonly dispatchIdentity: HostInvocationIdentity | undefined;
  readonly fromAttemptSeq: number;
}

export function initialLoopProgressOf(plan: CompiledPlan): Record<string, OutcomeLoopProgress> {
  const entries: [string, OutcomeLoopProgress][] = [];
  for (const group of plan.loopGroups) {
    const policy = group.progress;
    if (policy === undefined) continue;
    entries.push([
      group.id,
      Object.freeze({
        loopGroupId: group.id,
        evaluator: policy.evaluator,
        version: policy.version,
        subject: policy.subject,
        unchanged: 0,
      }),
    ]);
  }
  return Object.fromEntries(entries);
}

/**
 * The run identity the ledger vouched for: the minted/current run id when the
 * substrate holds runs, otherwise the caller's derived candidate.
 *
 * `mintRun` is a first-wins conditional insert that answers the run the store
 * actually holds, so a pre-existing run identity wins over the candidate here
 * just as it does in the store's `runs` row. Every budget reservation in this
 * transaction must address THAT run: the budget ledger refuses a claim addressed
 * to a run other than the graph's current one, and the state/effect rows written
 * without an explicit `runId` resolve to that same current run.
 */
function mintedRunIdOf(
  context: RunMintContext,
  requestedRunId: string,
  minted: StoredRunIdentity | undefined,
): string {
  if (minted === undefined) return requestedRunId;
  if (
    minted.graphId !== context.graphId ||
    typeof minted.runId !== "string" ||
    minted.runId.length === 0
  ) {
    throw new Error(
      "outcome-runtime: the ledger's mintRun answered run identity " +
      JSON.stringify({ graphId: minted.graphId, runId: minted.runId }) +
      " for graph " +
      JSON.stringify(context.graphId) +
      " — refusing to claim a dispatch under a run the ledger did not record",
    );
  }
  return minted.runId;
}

export function mintRunInTransaction(
  context: RunMintContext,
  tx: AcceptanceLedgerTx,
  at: number,
  input: RunMintInput,
): { readonly state: OutcomeGraphState; readonly dispatched: readonly OutcomeDispatchRequest[] } {
  const entries = entryNodesOf(context.plan);
  // One progress entry per loop group whose plan declares a policy, so the
  // state's own record is complete from the first snapshot: a body that
  // carried entries only after the first continuation could not be told from
  // one whose baseline was lost. A group without a policy gets no entry.
  const loopProgress = initialLoopProgressOf(context.plan);
  // The run identity commits WITH the snapshot it names. A substrate with no
  // run/control surface holds no runs, and therefore no control records
  // either — nothing minted here, and the control entry refuses by name. For
  // a RE-EXECUTION the successor was already minted by `mintNextRun`, so this
  // call is the idempotent no-op that answers the run that is current.
  const mintedRun = tx.runs?.mintRun({
    graphId: context.graphId,
    runId: input.runId,
    startedAt: at,
    planRevision: context.planRevision,
  });
  const runId = mintedRunIdOf(context, input.runId, mintedRun);
  const entryIds = new Set(entries.map((node) => node.id));
  const nodes: OutcomeNodeState[] = [];
  const dispatched: OutcomeDispatchRequest[] = [];
  const effects: PendingEffectRecord[] = [];
  let attemptSeq = input.fromAttemptSeq;
  for (const node of context.plan.nodes) {
    if (!entryIds.has(node.id)) {
      // No node has settled yet, so every arrival list is empty — which is
      // exactly the canonical materialization of a state where nothing has
      // arrived, and what the reader verifies against.
      nodes.push(
        Object.freeze({
          nodeId: node.id,
          status: "pending" as const,
          arrivals: Object.freeze([]),
        }),
      );
      continue;
    }
    attemptSeq += 1;
    const attemptId = node.id + "#" + attemptSeq;
    // THE ENTRY DISPATCH IS BOUND BEFORE ANYTHING IS RECORDED. An entry
    // node normally declares no inputs — but a plan may declare one whose
    // producer is reachable only through a loop's back edge, and at a start
    // NOTHING has settled, so such an input cannot resolve. The refusal aborts
    // the WHOLE start: a run whose entry node nobody may start has nothing to
    // begin from, and a state recording an attempt that was never bound would
    // be worse than no state at all.
    const entryInputs = assembleDownstreamInput(
      node.inputs ?? [],
      () => undefined,
      acceptedResultReaderOf(context.graphId, tx),
    );
    if (entryInputs.kind === "blocked") {
      throw new DispatchInputBlockedError(entryInputs.refusals);
    }
    // THE DISPATCH IS CLAIMED AGAINST THE DECLARED BUDGET BEFORE IT IS ARMED.
    // The claim is a conditional row write inside THIS
    // transaction, so a node whose ceiling has no headroom aborts the whole
    // start: no attempt, no state, no effect and no credential is left behind
    // for a dispatch nothing authorized. An entry node with no declared
    // ceiling claims only the dispatch itself, which is the execution-count
    // usage fact.
    const unbudgetedDispatch = context.budget.reserveDispatchIn(
      tx,
      runId,
      node.id,
      attemptId,
      at,
    );
    if (unbudgetedDispatch !== undefined) {
      throw new DispatchBudgetExhaustedError(unbudgetedDispatch);
    }
    // The credential is minted WITH the attempt INSIDE this transaction:
    // the source adopts it in the host's store, whose write joins the
    // boundary this snapshot commits in. The binding a later submission is
    // checked against is therefore the state's — never a credential from
    // an attempt whose start rolled back.
    const credential = mintAttemptCredential(
      context.credentialSource,
      attemptCredentialBinding({
        graphId: context.graphId,
        nodeId: node.id,
        attemptId,
        planRevision: context.planRevision,
      }),
    );
    nodes.push(
      Object.freeze({
        nodeId: node.id,
        status: "dispatched" as const,
        attemptId,
        attemptSeq,
        attemptCredentialDigest: attemptCredentialDigest(credential),
        // The host attribution this attempt is bound to. Absent when the
        // host declared no identity for this invocation — the absence IS the
        // record, and no later process back-fills one.
        ...(input.dispatchIdentity === undefined
          ? {}
          : { dispatchIdentity: input.dispatchIdentity }),
        dispatchedAt: at,
        arrivals: Object.freeze([]),
        // The input view this attempt was armed with — empty for the
        // ordinary entry node, and written down where it was decided.
        inputs: entryInputs.entries,
      }),
    );
    dispatched.push(
      context.recovery.dispatchRequestOf(
        node.id,
        attemptId,
        node.agent,
        node.prompt,
        entryInputs.entries,
        credential,
      ),
    );
    // THE INTENT IS PART OF THE SAME SNAPSHOT. The effect names this
    // attempt under the stable id its host dedupes and looks up by, so a
    // process that dies between this commit and the create leaves a row a
    // recovery can reconcile instead of a state that merely looks armed.
    effects.push(
      Object.freeze({
        graphId: context.graphId,
        effectId: dispatchEffectIdOf(attemptId),
        attemptId,
        kind: "dispatch",
        payload: context.recovery.dispatchTargetOf(
          node.id,
          attemptId,
          node.agent,
          node.prompt,
          entryInputs.entries,
        ),
        createdAt: at,
        status: "pending" as const,
      }),
    );
  }
  const state: OutcomeGraphState = Object.freeze({
    bodyVersion: CURRENT_OUTCOME_STATE_BODY,
    graphId: context.graphId,
    planRevision: context.planRevision,
    phase: "executing" as const,
    nodes: Object.freeze(nodes),
    loopTraversals: Object.freeze({}),
    attemptSeq,
    loopProgress: Object.freeze(loopProgress),
  });
  // The store files the row under the graph's CURRENT run, resolved inside
  // this transaction: the run minted above for a first execution, or the
  // successor `mintNextRun` already recorded for a re-execution.
  tx.writeGraphState(stateRecordOf(state, at));
  for (const effect of effects) tx.writeEffect(effect);
  return Object.freeze({ state, dispatched: Object.freeze(dispatched) });
}
