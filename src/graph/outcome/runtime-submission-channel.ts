/**
 * WORKER SUBMISSION settlement channel of the outcome-protocol runtime.
 *
 * Holds the ONE settlement path every channel reaches the acceptance core
 * through — attempt resolution, run preconditions, declared gates, progress
 * projection outside the transaction, the join into the one acceptance
 * transaction, verdict classification and the post-commit successor launch —
 * and exposes the worker-claimed `submit` entry point over it.
 */
import {
  bindingOf,
  commitSubmission,
  validateSubmission,
  type AcceptanceJoin,
  type SubmissionResult,
} from "./acceptance.ts";
import {
  loopGroupsTraversedBy,
  type OutcomeAdvance,
  type OutcomeGraphState,
} from "./graph-state.ts";
import {
  projectProgress,
  type ProgressProjection,
} from "./progress.ts";
import type { HostIdentityReading } from "./host-identity.ts";
import type {
  HostCompletionExecution,
  OutcomeRuntimeRefusal,
  OutcomeSubmissionResult,
} from "./runtime-contract.ts";
import { proposalDigest, readOutcomeProposal } from "./proposal.ts";
import type { SettlementSource } from "./runtime-readings.ts";
import {
  toRuntimeRefusal,
  refused,
  runControl,
} from "./runtime-refusals.ts";
import type { ExecutionIdentity } from "./validators.ts";
import {
  ControlStoppedError,
} from "./runtime-internals.ts";
import {
  acceptedSubmissionResult,
  classifySubmissionVerdict,
  justAcceptedResultOf,
  resolveSettlementPreconditions,
  settlementFailureRefusals,
} from "./runtime-settlement.ts";
import { reduceInTransaction } from "./runtime-reduce.ts";
import type { OutcomeRuntimeCoordination } from "./runtime-coordination.ts";

export class OutcomeSubmissionChannel {
  constructor(private readonly coordination: OutcomeRuntimeCoordination) {}

  /**
   * Submit one worker proposal and advance the graph on an accepted outcome.
   *
   * This is the WORKER-CLAIMED channel: the proposal is untrusted input and its
   * submission key is `submission:<digest>`. The completion channels are the
   * attempt-completion channels and share every line below through
   * {@link settleSubmission} — there is deliberately no second settlement
   * implementation to drift from this one.
   *
   * `invocation` IS THE CALL'S OWN IDENTITY when the caller captured it. The
   * host capability it comes from is a mutable holder a host moves per tool
   * call, so a caller that awaits before settling must read it in its own
   * synchronous prologue and hand the reading here; the runtime then checks the
   * attempt's recorded identity against THAT reading instead of re-reading the
   * holder, which a concurrent call may have moved. Omitting it keeps the
   * ambient read for callers whose settlement runs inside their own capture
   * window (the host completion authority re-enters the delivery's identity for
   * exactly that reason).
   */
  submit(
    proposal: unknown,
    now?: number,
    invocation?: HostIdentityReading,
  ): OutcomeSubmissionResult {
    return this.settleSubmission(proposal, now, "submission", undefined, undefined, invocation);
  }

  /**
   * THE ONE SETTLEMENT PATH. Both entry points — a worker's claimed outcome
   * (`submit`) and an attempt's completion fact (`settleNatural`) — reach the
   * acceptance core here, so the attempt resolution, the run preconditions, the
   * declared acceptance gates, the join into the ONE acceptance transaction and
   * the ledger's replay rules are literally the same code.
   *
   * `source` labels the settlement for the SUBMISSION KEY only: the natural
   * channel derives `natural-completion:<digest>` where the ordinary ingress
   * derives `submission:<digest>`, which is how the persisted receipt and
   * accepted event say which channel committed (see
   * `natural-completion.ts`). It is runtime-owned, never proposal content.
   *
   * `expectedAttemptId` is the natural channel's additional cross-check: a
   * delivery NAMES the attempt it is about, and that name must agree with the
   * attempt the credential resolves to. The check runs HERE, against the same
   * state read that settles, so a delivery cannot be resolved against one state
   * and committed against another.
   */
  settleSubmission(
    proposal: unknown,
    now: number | undefined,
    source: SettlementSource,
    expectedAttemptId?: string,
    hostCompletion?: HostCompletionExecution,
    invocation?: HostIdentityReading,
  ): OutcomeSubmissionResult {
    const coordination = this.coordination;
    const preconditions = resolveSettlementPreconditions({
      graphId: coordination.graphId,
      plan: coordination.plan,
      planRevision: coordination.planRevision,
      ledger: coordination.ledger,
      now,
      invocation,
      proposal,
      source,
      expectedAttemptId,
      hostCompletion,
      runPreflight: (at, identity) => coordination.runPreflight(at, identity),
      readStateRecord: () => coordination.readStateRecord(),
      readPlanState: (record) => coordination.readPlanState(record),
    });
    if (preconditions.kind === "refusal") return refused([preconditions.refusal]);
    const { at, hostIdentity, state, identity } = preconditions;

    const submission = {
      plan: coordination.plan,
      ledger: coordination.ledger,
      submittedPlanRevision: coordination.planRevision,
      identity,
      proposal,
      validators: coordination.validators,
      artifactRoot: coordination.artifactRoot,
      effects: [],
      now: at,
    };

    // VALIDATION RUNS OUTSIDE THE TRANSACTION, and so does the progress
    // PROJECTION. The gates and the payload read happen here, before the
    // serialized commit opens; what the transaction does is recheck the binding,
    // compare the projection against the baseline it can see, and write the
    // counters with the acceptance. A rejected decision is reported as the
    // gate's own rejection: the projection gate applies to an accepted outcome,
    // so a worker repairs the failing gate first and is told about the declared
    // comparison object on the submission that would otherwise settle.
    const validation = validateSubmission(submission);
    let projections: readonly ProgressProjection[] = Object.freeze([]);
    if (validation.kind === "validated" && validation.decision.kind === "accepted") {
      const projected = this.progressProjections(proposal, identity, state);
      if ("refusal" in projected) return refused([projected.refusal]);
      projections = projected;
    }

    // THE JUST-ACCEPTED RESULT IS AN INPUT OF THE SUCCESSOR'S BINDING. It
    // is the validation's own retained payload and revisions — the values the
    // acceptance batch is about to write — so the successor's assembly sees
    // exactly what this commit makes durable, IN this commit, instead of a later
    // write filling the gap.
    const justAccepted = justAcceptedResultOf(validation);

    let planned: OutcomeAdvance | undefined;
    const join: AcceptanceJoin = (tx, decision) => {
      // THE INVERSE RACE IS CLOSED HERE. The check above
      // ran before validation, and validation — the declared gates, the
      // artifact reads, a principal approval — happens OUTSIDE this transaction, so
      // a `cancel` or a `budget-stop` that commits during that window
      // would otherwise be followed by an accepted event, a receipt, a state
      // advance and the successor's dispatch effect: a business success forged
      // on top of a run a trusted command stopped. (A node-scoped `failure` or
      // `timeout` needs no re-read here: `commitAccepted`'s own receipt INSERT
      // carries the attempt-stop guard, so the batch is refused inside the very
      // statement that would write it.) Re-reading the run's control
      // fact HERE — on the transaction's own view, through the same ledger port
      // — refuses it before `tx.commitAccepted` and before any successor can be
      // launched. The throw rolls the transaction back, so acceptance and
      // control can never both commit, and the caller is answered with the
      // named `control-stopped` refusal. This is the same rule the store
      // enforces structurally for every caller (`commitAccepted` answers
      // `controlled`); the join applies it where the run path can still name
      // the refusal and undo the reducer's own writes.
      const stopped = tx.runs?.readRunControl(coordination.graphId);
      if (stopped !== undefined) throw new ControlStoppedError(stopped);
      const joined = reduceInTransaction(coordination.reduceContext(), tx, {
        decision,
        now: at,
        progress: projections,
        dispatchIdentity: hostIdentity.kind === "identified" ? hostIdentity.identity : undefined,
        justAccepted,
      });
      planned = joined.advance;
      return joined.result;
    };

    let result: SubmissionResult;
    try {
      result = commitSubmission({ ...submission, validation }, join);
    } catch (error) {
      // A reducer rule violation rolls the transaction back and is reported as
      // the structured refusal it is. A storage failure is NOT swallowed: the
      // transaction has already rolled back, and the caller must see that the
      // state could not be stored rather than a benign-looking refusal.
      const refusals = settlementFailureRefusals(error, coordination.graphId);
      if (refusals !== undefined) return refused(refusals);
      throw error;
    }

    if (result.kind === "refused") {
      return {
        kind: "refused",
        refusals: result.refusals.map(toRuntimeRefusal),
      };
    }
    const classification = classifySubmissionVerdict({
      graphId: coordination.graphId,
      evaluated: result.decision,
      verdict: result.verdict,
      readRunControl: () => runControl(coordination.ledger, coordination.graphId),
    });
    if (classification.kind === "result") return classification.result;
    return acceptedSubmissionResult({
      decision: classification.decision,
      receipt: classification.receipt,
      planned,
      state,
      committed: classification.committed,
      requestOf: (intent) => coordination.recovery.requestOf(intent),
      readState: () => coordination.state(),
      launch: (requests) => coordination.recovery.launch(requests),
    });
  }

  /**
   * Measure one submission against every declared progress policy that governs
   * it — OUTSIDE the acceptance transaction.
   *
   * The projection reads the worker payload exactly ONCE and reduces the declared
   * comparison object to a bounded token (or to a bounded marker saying why it
   * cannot be compared), bound to this proposal digest, attempt, plan revision and
   * the validation the submission is about to be judged by. The raw payload never
   * travels further: the transaction compares a token, and what it persists is the
   * baseline and the counters.
   *
   * A group is projected only when the DECLARED POLICY governs this submission —
   * the group declares this outcome as its continuation and this node as a member.
   * An outcome that exits the loop, or terminates its node, is never measured and
   * never refused for a missing subject. A projection refusal is returned as the
   * runtime refusal it is (nothing is written), and an unreadable or
   * unrepresentable proposal yields no projections because the acceptance core
   * refuses those by name.
   */
  private progressProjections(
    proposal: unknown,
    identity: ExecutionIdentity,
    state: OutcomeGraphState,
  ): readonly ProgressProjection[] | { readonly refusal: OutcomeRuntimeRefusal } {
    const reading = readOutcomeProposal(proposal);
    if (reading.kind !== "ok") return Object.freeze([]);
    const { nodeId, outcomeId, data } = reading.proposal;
    const groups = loopGroupsTraversedBy(
      this.coordination.plan,
      state.nodes,
      nodeId,
      outcomeId,
    ).filter(
      (group) => group.progress !== undefined,
    );
    if (groups.length === 0) return Object.freeze([]);
    let digest: string;
    try {
      digest = proposalDigest(reading.proposal);
    } catch {
      // Unrepresentable payloads have no content address, so there is no binding
      // to measure against; the acceptance core refuses that submission by name.
      return Object.freeze([]);
    }
    const binding = bindingOf(identity, this.coordination.planRevision, digest);
    const projections: ProgressProjection[] = [];
    for (const group of groups) {
      const policy = group.progress;
      if (policy === undefined) continue;
      const projected = projectProgress({
        binding,
        loopGroupId: group.id,
        nodeId,
        outcomeId,
        policy,
        data,
      });
      if (projected.kind === "refused") {
        const first = projected.refusals[0];
        return {
          refusal: {
            code: first.code,
            message: first.message,
            ...(first.path === undefined ? {} : { path: first.path }),
          },
        };
      }
      projections.push(projected.projection);
    }
    return Object.freeze(projections);
  }
}
