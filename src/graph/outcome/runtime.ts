import { errorText } from "../../utils/error-text.ts";
import { OutcomeRuntimeBudget } from "./runtime-budget.ts";
import { completionCapabilityRefusal, protocolCapabilityRefusal } from "./runtime-capabilities.ts";
import {
  controlStopRefusal,
  inputRefusalOf,
  ledgerReadRefusal,
  readRuntimeClock,
  refused,
  runControl,
  stateRefusal,
  toRuntimeRefusal,
} from "./runtime-refusals.ts";
import { OutcomeDispatchRecovery } from "./runtime-recovery.ts";
import {
  ReexecutionRacedError,
  armedReading,
  readHostCompletionFact,
  runIdentityOf,
  type OutcomeReading,
  type SettlementSource,
} from "./runtime-readings.ts";
import type {
  AttemptCredentialReissueFence,
  OutcomeRuntimeRefusal,
  OutcomeStartResult,
  OutcomeReexecutionResult,
  OutcomeSubmissionResult,
  OutcomeNaturalSettlementResult,
  OutcomeHostDerivedSettlementResult,
  OutcomeResumeResult,
  OutcomeBudgetReading,
  OutcomeBudgetUsageOutcome,
  OutcomeGraphRuntimeOptions,
  HostCompletionExecution,
  HostCompletionAuthority,
} from "./runtime-contract.ts";
export type {
  AttemptReissueClaim,
  AttemptCredentialReissueFence,
  OutcomeRuntimeRefusalCode,
  OutcomeRuntimeRefusal,
  OutcomeStartResult,
  OutcomeReexecutionResult,
  OutcomeSubmissionResult,
  OutcomeNaturalSettlementResult,
  OutcomeHostDerivedSettlementResult,
  OutcomeArmedNode,
  OutcomeReconciledReason,
  OutcomeReconciledEffect,
  OutcomeEffectDivergence,
  OutcomeResumeResult,
  OutcomeAttemptUsage,
  OutcomeBudgetUsageReport,
  OutcomeBudgetUsageEntry,
  OutcomeBudgetNodeReport,
  OutcomeBudgetReport,
  OutcomeBudgetReading,
  OutcomeBudgetUsageOutcome,
  OutcomeGraphRuntimeOptions,
  HostCompletionExecution,
  HostCompletionAttemptRef,
  HostCompletionAuthority,
  HostCompletionFact,
} from "./runtime-contract.ts";

import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptanceLedger,
  GraphStateRecord,
  PendingEffectRecord
} from "../ledger/types.ts";
import type { ExecutionProtocolRegistry } from "../protocol/execution-protocol.ts";
import {
  bindingOf,
  commitSubmission,
  validateSubmission,
  type AcceptanceJoin,
  type SubmissionResult
} from "./acceptance.ts";
import {
  OutcomeStateError,
  entryNodesOf,
  loopGroupsTraversedBy,
  readOutcomeGraphState,
  type OutcomeAdvance,
  type OutcomeGraphState
} from "./graph-state.ts";
import {
  projectProgress,
  type ProgressProjection
} from "./progress.ts";
import {
  RUNTIME_ATTEMPT_CREDENTIAL_SOURCE,
  mintAttemptCredential,
  type AttemptCredentialSource,
} from "./attempt-credential.ts";
import {
  credentialIsolationRefusal,
  readCredentialIsolationStore,
  type CredentialIsolationCapability,
  type CredentialIsolationStore,
} from "./credential-isolation.ts";
import {
  hostIdentityRefusal,
  readCurrentHostIdentity,
  type HostIdentityCapability,
  type HostIdentityReading,
} from "./host-identity.ts";
import {
  normalizeOutcomeDispatch,
  type NormalizedOutcomeDispatch,
  type OutcomeDispatchRequest,
} from "./dispatch-effects.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";
import { proposalDigest, readOutcomeProposal } from "./proposal.ts";
import {
  naturalCompletionAuthorityOf,
  naturalCompletionProposalOf,
  naturalCompletionSettlementOf,
  readNaturalCompletionDelivery,
  type NaturalCompletionSettlement
} from "./natural-completion.ts";
import {
  hostDerivedProposalOf,
  hostDerivedSettlementOf,
  readHostDerivedCompletionFact
} from "./host-derived.ts";
import type { HostDerivedSettlement } from "./host-derived.ts";
import type { ExecutionIdentity, ValidatorRegistry } from "./validators.ts";

// ── The dispatch seam ───────────────────────────────────────────────────────

/**
 * The dispatch-effect contract lives in `dispatch-effects.ts` (D8) and is
 * re-exported here so every existing import site keeps working: the target, the
 * request, the plain seam, and the host adapter that adds the one fact only the
 * host has — whether an execution for a stable effect id was already created.
 */
export type {
  OutcomeDispatchAdapter,
  OutcomeDispatchHost,
  OutcomeDispatchRequest,
  OutcomeDispatchSeam,
  OutcomeDispatchTarget,
  OutcomeExecutionLookup,
} from "./dispatch-effects.ts";

import {
  DispatchBudgetExhaustedError,
  DispatchInputBlockedError,
  ControlStoppedError,
  StartGuardRefusedError,
  withDeclaredNodeTools,
  isEffectInventory,
  OutcomeStartGuardOptions,
} from "./runtime-internals.ts";
export type { OutcomeStartGuardOptions };
import {
  mintRunInTransaction,
  type RunMintContext,
} from "./runtime-run-mint.ts";
import { reduceInTransaction, type ReduceContext } from "./runtime-reduce.ts";
import {
  acceptedSubmissionResult,
  classifySubmissionVerdict,
  justAcceptedResultOf,
  resolveSettlementPreconditions,
  settlementFailureRefusals,
} from "./runtime-settlement.ts";
import type {
  PreflightReading,
  StateRecordReading,
} from "./runtime-settlement.ts";
import {
  controlledResumeReport,
  graphMismatchRefusal,
  missingStateAfterStartRefusal,
  reconciledResumeReport,
  stoppedResumeReport,
  startedResumeReport,
} from "./runtime-resume.ts";
import {
  mintSuccessorRunInTransaction,
  prepareReexecution,
} from "./runtime-reexecution.ts";

/**
 * The run path of one outcome-protocol graph.
 *
 * Construct it with the committed plan and the ledger, call {@link start} to
 * dispatch the plan's entry nodes, and hand each worker's outcome to
 * {@link submit}. The runtime is SYNCHRONOUS on purpose: the acceptance
 * transaction is a synchronous boundary, so the whole state transition happens
 * before the call returns, and the dispatch seam runs only after the commit.
 */
export class OutcomeGraphRuntime {
  /** The graph identity — the compiled plan's own `graphId`. */
  readonly graphId: string;
  /** The plan revision every receipt and state snapshot is bound to. */
  readonly planRevision: string;

  private readonly plan: CompiledPlan;
  private readonly ledger: AcceptanceLedger;
  private readonly dispatch: NormalizedOutcomeDispatch | undefined;
  /**
   * The host's create-right fence (plan §3.3). Absent means the mechanism is
   * not installed, and a re-issue refuses rather than running without it.
   */
  private readonly reissueFence: AttemptCredentialReissueFence | undefined;
  private readonly validators: ValidatorRegistry;
  private readonly artifactRoot: string;
  private readonly clock: () => number;
  private readonly protocols: ExecutionProtocolRegistry | undefined;
  private readonly mintCredential: AttemptCredentialSource;
  private readonly completionPolicies: CompletionPolicyRegistry | undefined;
  private readonly credentialIsolation: CredentialIsolationCapability | undefined;
  private readonly credentialStore: CredentialIsolationStore | undefined;
  private readonly hostIdentity: HostIdentityCapability | undefined;
  /**
   * The host's completion authority (P2 item 7): what substantiates a
   * completion fact that no worker bearer vouches for. Absent means the
   * host-completion channel is not enabled for this runtime, and it says so by
   * name instead of settling on the caller's word.
   */
  private readonly hostCompletions: HostCompletionAuthority | undefined;
  /**
   * The credential source the run path uses: the injected generator, wrapped so
   * that every credential it mints is ADOPTED BY THE HOST'S STORE before the
   * state recording its digest can be committed.
   *
   * WHY THE STORE SEES IT FIRST. The durable state keeps only the digest, so the
   * store is the only place the credential itself exists once this process is
   * gone. A credential the store never received would make its attempt
   * permanently un-deliverable — including in the commit-then-crash window D8
   * reconciles, where no create call ever ran. A store that throws therefore
   * fails the mint, and the transaction that would have recorded the attempt
   * writes nothing.
   *
   * BOTH CALLERS MINT INSIDE THEIR TRANSACTION. The start snapshot and the
   * acceptance advance reach this source from inside the store's single
   * boundary, and the host store's write joins the open transaction, so an
   * attempt the state records and the credential record a later submission is
   * checked against are one commit — a rolled-back start leaves neither.
   */
  private readonly credentialSource: AttemptCredentialSource;
  private readonly budget: OutcomeRuntimeBudget;
  /**
   * THE DISPATCH AND CREDENTIAL-RECOVERY COLLABORATOR (D8, plan §3.3): the
   * launch seam, the restart reconciliation, the credential-store reads and the
   * conditional re-issue. It is built from THIS runtime's own seam and
   * identities and holds no fact the runtime does not already own.
   */
  private readonly recovery: OutcomeDispatchRecovery;

  constructor(options: OutcomeGraphRuntimeOptions) {
    this.plan = options.plan;
    this.graphId = options.plan.graphId;
    this.planRevision = options.plan.planRevision;
    this.ledger = options.ledger;
    this.dispatch = withDeclaredNodeTools(normalizeOutcomeDispatch(options.dispatch), this.plan);
    this.reissueFence = options.reissueFence;
    this.validators = options.validators;
    this.artifactRoot = options.artifactRoot;
    this.clock = options.clock ?? (() => Date.now());
    this.protocols = options.protocols;
    this.mintCredential =
      options.mintCredential ?? RUNTIME_ATTEMPT_CREDENTIAL_SOURCE;
    this.completionPolicies = options.completionPolicies;
    this.credentialIsolation = options.credentialIsolation;
    this.credentialStore = readCredentialIsolationStore(options.credentialIsolation);
    this.credentialSource = (binding) => {
      const credential = mintAttemptCredential(this.mintCredential, binding);
      const store = this.credentialStore;
      if (store !== undefined) {
        // THE ANSWER IS CHECKED, NOT DROPPED. `remember` is declared to answer
        // `undefined` (see CredentialIsolationStore) and the reader refuses an
        // `async` callable — but a PLAIN function that returns a promise is
        // indistinguishable without calling it, and a JavaScript host satisfies
        // no type at all. The call is therefore the last place the answer is
        // observable: an answer that is not `undefined` means the write was only
        // STARTED, and committing the digest now would name an attempt whose
        // credential the store may never receive — the permanently
        // un-deliverable attempt this source exists to prevent. The mint fails,
        // so the enclosing transaction (state, effect and credential record)
        // writes nothing. The answer is not quoted: this is the component that
        // legitimately holds credentials.
        const answer: unknown = store.remember(
          Object.freeze({
            graphId: binding.graphId,
            nodeId: binding.nodeId,
            attemptId: binding.attemptId,
          }),
          credential,
        );
        if (answer !== undefined) {
          throw new Error(
            "outcome-runtime: the host credential store's remember() answered a " +
              typeof answer +
              " instead of undefined — its write is not synchronous, so the state " +
              "recording the credential's digest would commit before the credential " +
              "exists. Refusing the mint; nothing was written",
          );
        }
      }
      return credential;
    };
    this.hostIdentity = options.hostIdentity;
    this.hostCompletions = options.hostCompletions;
    this.budget = new OutcomeRuntimeBudget(this.plan, this.ledger, this.clock);
    this.recovery = new OutcomeDispatchRecovery({
      graphId: this.graphId,
      planRevision: this.planRevision,
      plan: this.plan,
      ledger: this.ledger,
      dispatch: this.dispatch,
      reissueFence: this.reissueFence,
      credentialStore: this.credentialStore,
      credentialSource: this.credentialSource,
    });
  }

  /**
   * Dispatch the plan's entry nodes and persist the starting state.
   *
   * IDEMPOTENT: a graph that already has a state snapshot is reported as
   * `already-started` and NOT re-dispatched — re-running an entry node would
   * overwrite the attempt a settled node's replay identity depends on.
   */
  start(now?: number, options?: OutcomeStartGuardOptions): OutcomeStartResult {
    // THE RUN PREFLIGHT, in its one order (see {@link runPreflight}).
    const preflight = this.runPreflight(now);
    if ("refusal" in preflight) return refused([preflight.refusal]);
    const { at, dispatchIdentity } = preflight;

    // A RUN-WIDE TRUSTED CONTROL COMMAND OUTRANKS STARTING (P3 item 1). A run
    // that was cancelled or budget-stopped is never begun again — not by a re-declare
    // whose id resolves to a stopped run, and not by a recovery window that
    // found the run row without a snapshot. The check runs before anything is
    // read as this plan's state and before anything is written, so the stop is
    // preserved exactly as it was recorded.
    const control = runControl(this.ledger, this.graphId);
    if (control !== undefined) return refused([controlStopRefusal(this.graphId, control)]);

    let existing: OutcomeGraphState | undefined;
    try {
      existing = this.state();
    } catch (error) {
      return refused([stateRefusal(this.graphId, error)]);
    }
    if (existing !== undefined) return { kind: "already-started", state: existing };

    const entries = entryNodesOf(this.plan);
    if (entries.length === 0) {
      return refused([
        {
          code: "no-entry-node",
          message:
            "outcome-runtime: plan revision " +
            this.planRevision +
            " declares no entry node — every node is the target of a non-loop edge, so " +
            "there is no node a run could start from",
        },
      ]);
    }

    // THE RUN IDENTITY the whole run is addressed by (P3 item 1). It is minted
    // HERE, inside the transaction that commits the first snapshot, so a run id
    // without the state it names is unrepresentable; `mintRun` keeps the
    // identity an earlier writer recorded, so two processes that raced this
    // graph's first execution agree on ONE run instead of each minting its own.
    // A graph that was RE-EXECUTED already holds runs, and `mintRun` then answers
    // the CURRENT one — the successor of a terminal run is minted exclusively by
    // `reexecute` (P3 item 2), never by a repeated start.
    const runId = runIdentityOf(this.graphId, at);
    // ONE transaction for the run identity, the starting snapshot, its dispatch
    // intents AND the credential record every armed attempt is settled with.
    // There is no acceptance to join yet; what must not come apart is the run
    // identity, the state that records the attempt, the effect that says the
    // attempt is to be started, and the credential the host store must hold for
    // it. The mint is synchronous and its store write joins this open boundary,
    // so a start that rolls back leaves no credential row for an attempt that
    // does not exist. The dispatch seam runs only after the commit, and what it
    // cannot deliver stays a durable, reconcilable row.
    let run: {
      readonly state: OutcomeGraphState;
      readonly dispatched: readonly OutcomeDispatchRequest[];
    };
    try {
      const beforeStart = options?.beforeStartInTransaction;
      run = this.ledger.runInTransaction((tx) => {
        if (beforeStart !== undefined) {
          const blocked = beforeStart(tx);
          if (blocked !== undefined) throw new StartGuardRefusedError(blocked);
        }
        return mintRunInTransaction(this.runMintContext(), tx, at, {
          runId,
          // The identity the run's attempts are armed under (D9). Absent when the
          // host declared none: the absence IS the record, and no later process
          // back-fills one.
          dispatchIdentity,
          // A first run starts its graph-wide attempt counter at zero; a
          // re-execution continues it (P3 item 2), so attempt ids are unique for
          // the whole graph and a later run can never address an earlier run's
          // attempt.
          fromAttemptSeq: 0,
        });
      }, beforeStart !== undefined ? "immediate" : undefined);
    } catch (error) {
      if (error instanceof StartGuardRefusedError) return refused([error.refusal]);
      // A dispatch the declared budget did not authorize rolls the WHOLE start
      // back — no run identity, no state, no effect, no credential — and is
      // answered the named refusal the store's claim produced.
      if (error instanceof DispatchBudgetExhaustedError) return refused([error.refusal]);
      // An ENTRY dispatch whose declared inputs cannot be resolved rolls the
      // whole start back the same way (D6): nothing is written, and the caller
      // is answered one named refusal per input that could not be resolved.
      if (error instanceof DispatchInputBlockedError) {
        return refused(error.refusals.map(inputRefusalOf));
      }
      throw error;
    }
    this.recovery.launch(run.dispatched);
    return { kind: "started", state: run.state, dispatched: run.dispatched };
  }

  /**
   * RE-EXECUTE one terminal run as a NEW RUN (P3 item 2; plan §4 "终态图重新执行：
   * 创建新 run，保留旧 run 和回执").
   *
   * The successor repeats the plan revision its predecessor executed. A runtime
   * carrying a DIFFERENT plan revision refuses with `plan-revision-mismatch`:
   * the durable store does not keep a plan body per historical run, so minting a
   * changed-revision run would produce state no definition-driven reader could
   * decode. Changing a graph's plan requires a new graph id rather than a
   * silent in-place replan.
 */
  reexecute(now?: number, options?: OutcomeStartGuardOptions): OutcomeReexecutionResult {
    // THE RUN PREFLIGHT, in its one order (see {@link runPreflight}).
    const preflight = this.runPreflight(now);
    if ("refusal" in preflight) return refused([preflight.refusal]);
    const { at, dispatchIdentity } = preflight;

    const prepared = prepareReexecution({
      graphId: this.graphId,
      plan: this.plan,
      planRevision: this.planRevision,
      at,
      ledger: this.ledger,
      readStateRecord: () => this.readStateRecord(),
    });
    if (prepared.kind === "refusal") return prepared.result;
    const { run, position, successorRunId } = prepared;

    let started: { state: OutcomeGraphState; dispatched: readonly OutcomeDispatchRequest[] };
    try {
      const beforeStart = options?.beforeStartInTransaction;
      started = this.ledger.runInTransaction((tx) =>
        mintSuccessorRunInTransaction(this.runMintContext(), tx, {
          at,
          successorRunId,
          run,
          dispatchIdentity,
          position,
          beforeStart,
        }), beforeStart !== undefined ? "immediate" : undefined);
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
        return refused([stateRefusal(this.graphId, error)]);
      }
      // A successor run whose entry dispatch the declared budget did not
      // authorize rolls the whole mint back — run row, order link, state, effect
      // and credential — and is answered the named refusal.
      if (error instanceof DispatchBudgetExhaustedError) return refused([error.refusal]);
      // The same rule for an entry dispatch whose declared inputs cannot be
      // resolved (D6): the whole mint rolls back and the refusals are named, so
      // a re-executed run never begins on a hole.
      if (error instanceof DispatchInputBlockedError) {
        return refused(error.refusals.map(inputRefusalOf));
      }
      throw error;
    }
    this.recovery.launch(started.dispatched);
    const armed = armedReading(started.state);
    const unsettled = this.unsettledEffectsReading();
    return {
      kind: "reexecuted",
      runId: successorRunId,
      runSeq: run.runSeq + 1,
      planRevision: this.planRevision,
      fromRunId: run.runId,
      state: started.state,
      dispatched: started.dispatched,
      // The inventory is read AFTER the launch, from the state the transaction
      // committed: a failed launch leaves its effect unsettled and still listed,
      // so nothing this report omits was silently dropped.
      armed: armed.armed,
      ...(unsettled.kind === "refused"
        ? { unsettledEffects: Object.freeze([]) }
        : { unsettledEffects: unsettled.value }),
    };
  }

  /**
   * Submit one worker proposal and advance the graph on an accepted outcome.
   *
   * The execution identity is derived from the runtime's own context: the plan
   * names the graph, the state names the attempt, and the proposal's canonical
   * digest names the submission. A refusal or a rejected gate writes no state
   * change; an accepted outcome's state write, receipt, accepted event and
   * pending effects share ONE transaction.
   *
   * This is the WORKER-CLAIMED channel: the proposal is untrusted input and its
   * submission key is `submission:<digest>`. {@link settleNatural} is the
   * attempt-completion channel and shares every line below through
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
  private settleSubmission(
    proposal: unknown,
    now: number | undefined,
    source: SettlementSource,
    expectedAttemptId?: string,
    hostCompletion?: HostCompletionExecution,
    invocation?: HostIdentityReading,
  ): OutcomeSubmissionResult {
    const preconditions = resolveSettlementPreconditions({
      graphId: this.graphId,
      plan: this.plan,
      planRevision: this.planRevision,
      ledger: this.ledger,
      now,
      invocation,
      proposal,
      source,
      expectedAttemptId,
      hostCompletion,
      runPreflight: (at, identity) => this.runPreflight(at, identity),
      readStateRecord: () => this.readStateRecord(),
      readPlanState: (record) => this.readPlanState(record),
    });
    if (preconditions.kind === "refusal") return refused([preconditions.refusal]);
    const { at, hostIdentity, state, identity } = preconditions;

    const submission = {
      plan: this.plan,
      ledger: this.ledger,
      submittedPlanRevision: this.planRevision,
      identity,
      proposal,
      validators: this.validators,
      artifactRoot: this.artifactRoot,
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

    // THE JUST-ACCEPTED RESULT IS AN INPUT OF THE SUCCESSOR'S BINDING (D6). It
    // is the validation's own retained payload and revisions — the values the
    // acceptance batch is about to write — so the successor's assembly sees
    // exactly what this commit makes durable, IN this commit, instead of a later
    // write filling the gap.
    const justAccepted = justAcceptedResultOf(validation);

    let planned: OutcomeAdvance | undefined;
    const join: AcceptanceJoin = (tx, decision) => {
      // THE INVERSE RACE IS CLOSED HERE (P3 item 1, plan §3.4). The check above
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
      const stopped = tx.runs?.readRunControl(this.graphId);
      if (stopped !== undefined) throw new ControlStoppedError(stopped);
      const joined = reduceInTransaction(this.reduceContext(), tx, {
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
      const refusals = settlementFailureRefusals(error, this.graphId);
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
      graphId: this.graphId,
      evaluated: result.decision,
      verdict: result.verdict,
      readRunControl: () => runControl(this.ledger, this.graphId),
    });
    if (classification.kind === "result") return classification.result;
    return acceptedSubmissionResult({
      decision: classification.decision,
      receipt: classification.receipt,
      planned,
      state,
      committed: classification.committed,
      requestOf: (intent) => this.recovery.requestOf(intent),
      readState: () => this.state(),
      launch: (requests) => this.recovery.launch(requests),
    });
  }

  /**
   * Settle one attempt from its COMPLETION FACT — the natural-completion entry
   * point the host's dispatch completion bridge calls.
 */
  settleNatural(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    // The envelope is read FIRST because a malformed delivery is not a delivery:
    // an unknown key is refused by name before the plan, the capability or the
    // ledger is consulted.
    const reading = readNaturalCompletionDelivery(delivery);
    if (reading.kind === "malformed") {
      return refused(
        reading.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      );
    }
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return refused([at]);
    // The authorization is a PLAN-LEVEL fact, so the mapping is resolved before
    // any state is touched. An unauthorized node is refused here and can never
    // reach the settlement path at all.
    const authorization = naturalCompletionAuthorityOf(this.plan, this.planRevision, reading.delivery.nodeId);
    if ("refusal" in authorization) return refused([authorization.refusal]);
    const result = this.settleSubmission(
      naturalCompletionProposalOf({
        nodeId: reading.delivery.nodeId,
        outcomeId: authorization.outcome,
        credential: reading.delivery.credential,
      }),
      at,
      "natural-completion",
      reading.delivery.attemptId,
    );
    if (result.kind === "refused") return result;
    // The provenance record is derived from the canonical proposal digest the
    // decision was content-addressed by, so it names the very submission key the
    // receipt persists.
    const completion = naturalCompletionSettlementOf({
      nodeId: reading.delivery.nodeId,
      attemptId: reading.delivery.attemptId,
      outcomeId: authorization.outcome,
      proposalDigest: result.decision.proposalDigest,
      policy: authorization.policy,
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Settle one attempt from a HOST-AUTHENTICATED completion fact (P2 items 6/7).
 */
  settleHostCompletion(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    // The envelope is read first, exactly as the bearer channel reads its own:
    // a malformed completion fact is not a completion.
    const reading = readHostCompletionFact(delivery);
    if (reading.kind === "malformed") return refused(reading.issues);
    const fact = reading.fact;
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return refused([at]);
    const authentication = this.authenticatedHostExecution(fact, {
      unavailable:
        "outcome-runtime: a host completion fact for attempt " +
        JSON.stringify(fact.attemptId) +
        " of graph " +
        JSON.stringify(this.graphId) +
        " arrived through the host-completion channel, but this runtime holds no " +
        "host-completion authority: no durable execution record can corroborate the fact, " +
        "and a completion is never settled on the caller's word (plan §3.3). Nothing was " +
        "written; the host must inject the authority it can substantiate",
      threw: "nothing was written",
      missing:
        "this completion has no host fact to authenticate against — a delivery " +
        "observation alone is not a completion and nothing was written",
      delivery: "the delivery",
    });
    if ("refusal" in authentication) return refused([authentication.refusal]);
    const execution = authentication.execution;
    // The authorization is a PLAN-LEVEL fact, resolved before the state is
    // touched, exactly as it is on the bearer channel: the host-completion
    // channel settles the same pinned mapping and never an outcome of its own.
    const authorization = naturalCompletionAuthorityOf(this.plan, this.planRevision, fact.nodeId);
    if ("refusal" in authorization) return refused([authorization.refusal]);
    const result = this.settleSubmission(
      naturalCompletionProposalOf({
        nodeId: fact.nodeId,
        outcomeId: authorization.outcome,
        credential: undefined,
      }),
      at,
      "natural-completion",
      fact.attemptId,
      execution,
    );
    if (result.kind === "refused") return result;
    // The provenance record names the very submission key the receipt persists,
    // derived from the canonical proposal digest the decision was addressed by.
    const completion = naturalCompletionSettlementOf({
      nodeId: fact.nodeId,
      attemptId: fact.attemptId,
      outcomeId: authorization.outcome,
      proposalDigest: result.decision.proposalDigest,
      policy: authorization.policy,
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Settle one attempt from the outcome the WORKER'S OWN LAST TURN declared —
   * the HOST-DERIVED completion channel (defect 2).
   *
   * WHY IT EXISTS. An execution can end without ever presenting an outcome: a
   * worker that timed out, a process killed mid-turn, a provider that returned
   * no final submission. The outcome is NOT invented to fill that gap — the
   * worker's own final turn declared it and the HOST reads the declaration from
   * the turn it already holds — and this entry settles it through the SAME
   * acceptance core as every other channel, so the plan still decides whether
   * the named outcome exists (an undeclared one is refused by the core) and
   * whether it passes its declared gates (a failing gate is a REJECTION, and
   * the attempt stays open).
   *
   * CREDENTIAL-FREE BY CONSTRUCTION. The fact's shape has no credential and an
   * unknown key is refused by name, so nothing can present a bearer here; the
   * attempt is instead resolved by the SAME credential-free identity path
   * `settleHostCompletion` uses (persisted state + the delivery's attempt name
   * + the host's durable execution record), which already refuses a proposal
   * that carries a credential. No tool binds this entry: a worker cannot reach
   * it, and the outcome it carries is the worker's own declaration rather than
   * anything the host chooses.
   *
   * THE ORDER OF THE CHECKS IS THE RULE:
   * 1. the ENVELOPE — a malformed fact is not a fact, so an unknown key (a
   *    `credential`, an `approved` flag, a second outcome field) is refused by
   *    name before the plan, the authority or the ledger is consulted;
   * 2. the CLOCK;
   * 3. the HOST COMPLETION AUTHORITY — absent means no durable record can
   *    corroborate the fact, so nothing is settled on the caller's word;
   * 4. the host's OWN record for THIS attempt — an authority that throws, holds
   *    no confirmed execution, or names a DIFFERENT execution refuses by name,
   *    and the fact is never re-bound to whichever execution happens to exist;
   * 5. the PLAN'S COMPLETION POLICY — a node whose plan pinned a natural
   *    completion is refused with `derived-completion-natural-node`: the plan
   *    already chose that node's outcome, and this channel must not choose
   *    another (an absent or `explicit` policy is allowed);
   * 6. the ONE settlement path, with the host's execution as the proof.
   */
  settleHostDerivedCompletion(
    delivery: unknown,
    now?: number,
  ): OutcomeHostDerivedSettlementResult {
    // (1) The envelope is read FIRST, exactly as the other channels read their
    // own: a malformed completion fact is not a completion.
    const reading = readHostDerivedCompletionFact(delivery);
    if (reading.kind === "malformed") {
      return refused(
        reading.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      );
    }
    const fact = reading.fact;
    // (2) Time is an explicit input.
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return refused([at]);
    // (3) THE HOST'S DURABLE RECORD, or nothing: this channel has no bearer to
    // check, so the authority IS its authentication and an absent capability is
    // a refusal rather than a downgrade.
    // (4) THE HOST'S OWN FACT FOR THIS ATTEMPT — asked with the attempt identity
    // only, never with a credential, and never re-bound: a throw is an
    // unanswered question, `undefined` is "no confirmed execution", and a
    // different id is a disagreement. In all three cases the delivery is refused.
    const authentication = this.authenticatedHostExecution(fact, {
      unavailable:
        "outcome-runtime: the outcome the worker's own last turn declared for attempt " +
        JSON.stringify(fact.attemptId) +
        " of graph " +
        JSON.stringify(this.graphId) +
        " arrived through the host-derived channel, but this runtime holds no " +
        "host-completion authority: no durable execution record can corroborate it, and " +
        "an outcome is never settled on the caller's word (plan §3.3). Nothing was " +
        "written; the host must inject the authority it can substantiate",
      threw: "the host-derived completion was not settled and nothing was written",
      missing:
        "the host-derived completion has no host fact to authenticate against — " +
        "the worker's last turn alone is not a completion and nothing was written",
      delivery: "the derived completion",
    });
    if ("refusal" in authentication) return refused([authentication.refusal]);
    const execution = authentication.execution;
    // (5) THE PLAN'S OWN COMPLETION POLICY DECIDES WHETHER THIS CHANNEL MAY
    // CHOOSE. A node whose plan pinned a natural completion has exactly ONE
    // authorized outcome, already decided by the plan: settling it here would let
    // the worker's last turn pick a different one, so the channel refuses BY NAME
    // instead. A plan that left the policy absent, or declared it `explicit`,
    // leaves the outcome to the attempt — which is exactly what this channel
    // carries — and the declared outcomes and gates decide the rest.
    const node = this.plan.nodes.find((entry) => entry.id === fact.nodeId);
    if (node?.completion?.mode === "natural") {
      return refused([
        {
          code: "derived-completion-natural-node",
          path: "$.nodeId",
          message:
            "outcome-runtime: node " +
            JSON.stringify(fact.nodeId) +
            " of plan revision " +
            this.planRevision +
            " declares a NATURAL completion into outcome " +
            JSON.stringify(node.completion.outcome) +
            ", so the plan has already pinned which outcome settles this node — the " +
            "host-derived channel carries the outcome the worker's own last turn declared " +
            "and must not choose another, so nothing was settled; the attempt is completed " +
            "through the completion fact of the execution the host observed finishing",
        },
      ]);
    }
    // (6) THE ONE SETTLEMENT PATH. The proposal is the fact's own declaration —
    // node, outcome, payload and evidence, never a credential — and the host's
    // execution is the proof its identity resolution accepts.
    const result = this.settleSubmission(
      hostDerivedProposalOf(fact),
      at,
      "host-derived",
      fact.attemptId,
      execution,
    );
    if (result.kind === "refused") return result;
    // The provenance record names the very submission key the receipt persists,
    // derived from the canonical proposal digest the decision was addressed by.
    const completion = hostDerivedSettlementOf({
      nodeId: fact.nodeId,
      attemptId: fact.attemptId,
      outcomeId: fact.outcomeId,
      proposalDigest: result.decision.proposalDigest,
      ...(fact.derivation === undefined ? {} : { derivation: fact.derivation }),
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Attach the channel's provenance record to a non-refused settlement result.
   *
   * THE ONE PLACE the completion-bearing result is built: every settlement
   * channel returns the acceptance core's own variant plus its record, so a new
   * variant or field cannot be threaded into one channel and forgotten in the
   * others.
   */
  private withCompletion(
    result: Exclude<OutcomeSubmissionResult, { kind: "refused" }>,
    completion: NaturalCompletionSettlement,
  ): OutcomeNaturalSettlementResult;
  private withCompletion(
    result: Exclude<OutcomeSubmissionResult, { kind: "refused" }>,
    completion: HostDerivedSettlement,
  ): OutcomeHostDerivedSettlementResult;
  private withCompletion(
    result: Exclude<OutcomeSubmissionResult, { kind: "refused" }>,
    completion: NaturalCompletionSettlement | HostDerivedSettlement,
  ): OutcomeNaturalSettlementResult | OutcomeHostDerivedSettlementResult {
    switch (result.kind) {
      case "accepted":
        return { ...result, completion } as OutcomeNaturalSettlementResult | OutcomeHostDerivedSettlementResult;
      case "rejected":
        return { ...result, completion } as OutcomeNaturalSettlementResult | OutcomeHostDerivedSettlementResult;
      case "not-committed":
        return { ...result, completion } as OutcomeNaturalSettlementResult | OutcomeHostDerivedSettlementResult;
    }
  }

  /**
   * THE HOST-AUTHENTICATION PREAMBLE the two host-completion channels share
   * (P2 items 6/7): the authority that must exist, the host's own durable record
   * for THIS attempt, and the three answers that fail to authenticate the fact —
   * a throw, no confirmed execution, and a DIFFERENT execution. Every step
   * refuses by NAME and the fact is never re-bound to whichever execution
   * happens to exist.
   *
   * The caller supplies its OWN wording: the two entry points name the same
   * failures in their own terms — the delivery channel speaks of the completion
   * fact it was handed, the host-derived channel of the outcome the worker's
   * last turn declared — and those sentences are part of each channel's
   * contract, so they stay with the entry point that owns them.
   */
  private authenticatedHostExecution(
    fact: { readonly attemptId: string; readonly executionId: string },
    wording: {
      /** The refusal when this runtime holds no host-completion authority. */
      readonly unavailable: string;
      /** What follows "…an authenticated execution, so " when the authority throws. */
      readonly threw: string;
      /** What follows ", so " when the host holds no confirmed execution. */
      readonly missing: string;
      /** How this channel names the fact in the execution-id disagreement. */
      readonly delivery: string;
    },
  ):
    | { readonly execution: HostCompletionExecution }
    | { readonly refusal: OutcomeRuntimeRefusal } {
    const authority = this.hostCompletions;
    if (authority === undefined) {
      return {
        refusal: {
          code: "host-completion-unavailable",
          path: "$.hostCompletions",
          message: wording.unavailable,
        },
      };
    }
    let execution: HostCompletionExecution | undefined;
    try {
      execution = authority.executionFor(
        Object.freeze({ graphId: this.graphId, attemptId: fact.attemptId }),
      );
    } catch (error) {
      // The authority was handed the attempt identity only — no credential is in
      // scope on this channel — so its own failure text is quotable.
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: the host-completion authority threw while asked for the execution " +
            "of attempt " +
            JSON.stringify(fact.attemptId) +
            " of graph " +
            JSON.stringify(this.graphId) +
            " (" +
            errorText(error) +
            ") — an unanswered question is not an authenticated execution, so " +
            wording.threw,
        },
      };
    }
    if (execution === undefined) {
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: the host holds no CONFIRMED execution for attempt " +
            JSON.stringify(fact.attemptId) +
            " of graph " +
            JSON.stringify(this.graphId) +
            ", so " +
            wording.missing,
        },
      };
    }
    if (execution.executionId !== fact.executionId) {
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: " +
            wording.delivery +
            " names execution " +
            JSON.stringify(fact.executionId) +
            " for attempt " +
            JSON.stringify(fact.attemptId) +
            ", but the host's own record names " +
            JSON.stringify(execution.executionId) +
            " — a completion is never re-bound to whichever execution happens to exist",
        },
      };
    }
    return { execution };
  }

  /**
   * Continue this graph from its PERSISTED state — the restart-recovery entry
   * point (C3c).
 */
  resume(now?: number, options?: OutcomeStartGuardOptions): OutcomeResumeResult {
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return refused([at]);
    const unavailable = this.executionCapabilityRefusal();
    if (unavailable !== undefined) return refused([unavailable]);
    const undispatchable = this.dispatchPreconditionRefusal();
    if (undispatchable !== undefined) return refused([undispatchable]);

    const initial = this.readStateRecord();
    if ("refusal" in initial) return refused([initial.refusal]);
    let record: GraphStateRecord | undefined = initial.record;

    if (record === undefined) {
      // FIRST EXECUTION. No state has ever been written for this graph, so the
      // run begins from the SAVED plan — the same plan a later recovery reads
      // back and continues (the review's D5), not a second interpretation of
      // it. A concurrent process that started the graph between the read above
      // and this write makes start() answer `already-started`; that state is
      // then resumed below instead of being reported as a fresh start.
      const started = this.start(at, options);
      if (started.kind === "refused") return started;
      if (started.kind === "started") {
        const effects = this.unsettledEffectsReading();
        if (effects.kind === "refused") return refused([effects.refusal]);
        const reading = armedReading(started.state);
        return startedResumeReport({
          state: started.state,
          dispatched: started.dispatched,
          effects: effects.value,
          armed: reading.armed,
          refusals: reading.refusals,
        });
      }
      const reread = this.readStateRecord();
      if ("refusal" in reread) return refused([reread.refusal]);
      record = reread.record;
      if (record === undefined) {
        return refused([missingStateAfterStartRefusal(this.graphId)]);
      }
    }

    // The state belongs to THIS graph before it is read as this plan's state:
    // a record for another graph is a different, nameable disagreement than a
    // record bound to another revision of this one.
    if (record.graphId !== this.graphId) {
      return refused([graphMismatchRefusal(this.graphId, record.graphId)]);
    }

    const stateReading = this.readPlanState(record);
    if (stateReading.kind === "refused") return refused([stateReading.refusal]);
    const state = stateReading.value;

    // A RUN A RUN-WIDE TRUSTED CONTROL COMMAND STOPPED IS REPORTED, NOT
    // CONTINUED (P3 item 1). It is the same rule as the declared stop below,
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
    const control = runControl(this.ledger, this.graphId);
    if (control !== undefined) {
      const stopped = this.unsettledEffectsReading();
      if (stopped.kind === "refused") return refused([stopped.refusal]);
      return controlledResumeReport(state, control, stopped.value);
    }

    // A STOPPED RUN IS REPORTED, NOT CONTINUED. Nothing is launched — not even a
    // `pending` effect the crash window left behind — and nothing is offered as
    // armed, because no submission can settle anything once the run has stopped.
    // Reading and reporting are the only things this call does, so a second
    // resume reports the same stop and dispatches nothing (the `started` effect
    // bookkeeping below is what would otherwise move a row).
    if (state.stop !== undefined) {
      const effects = this.unsettledEffectsReading();
      if (effects.kind === "refused") return refused([effects.refusal]);
      return stoppedResumeReport(state, effects.value);
    }

    const resolved = this.recovery.reconcile(state, at);
    if ("refusal" in resolved) return refused([resolved.refusal]);
    const effects = this.unsettledEffectsReading();
    if (effects.kind === "refused") return refused([effects.refusal]);
    // A RE-ISSUE REWROTE THE STATE, so the report carries the state that is
    // actually stored now: the pre-reconcile read differs from it in the
    // re-issued attempt's credential digest and in the record's timestamp, and
    // reporting the stale read would describe a state no reader can find. The
    // re-read cannot fail the resume — a failed read keeps the state this call
    // already reconciled and reported.
    let reported = state;
    if (resolved.reissued) {
      try {
        reported = this.state() ?? state;
      } catch {
        reported = state;
      }
    }
    // The armed report is credential-free by construction: a dispatched entry
    // always carries the credential digest its state requires, so every
    // in-flight attempt is reported as armed.
    const readable = armedReading(reported);
    return reconciledResumeReport({
      state: reported,
      launched: resolved.launched,
      reconciled: resolved.reconciled,
      divergences: resolved.divergences,
      effects: effects.value,
      armed: readable.armed,
      refusals: [...resolved.refusals, ...readable.refusals],
    });
  }

  /**
   * The persisted state of this graph, or `undefined` when it never started.
   *
   * Throws an {@link OutcomeStateError} for a snapshot this build cannot read —
   * a state that cannot be read is never silently replaced by a fresh one.
   */
  state(): OutcomeGraphState | undefined {
    const record = this.ledger.readGraphState(this.graphId);
    if (record === undefined) return undefined;
    return readOutcomeGraphState(record, this.plan);
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private runMintContext(): RunMintContext {
    return {
      graphId: this.graphId,
      planRevision: this.planRevision,
      plan: this.plan,
      budget: this.budget,
      credentialSource: this.credentialSource,
      recovery: this.recovery,
    };
  }

  private reduceContext(): ReduceContext {
    return {
      graphId: this.graphId,
      plan: this.plan,
      planRevision: this.planRevision,
      budget: this.budget,
      recovery: this.recovery,
      credentialSource: this.credentialSource,
    };
  }

  /**
   * THE RUN PREFLIGHT — the clock, the execution capability, the host's identity
   * for THIS invocation and the dispatch preconditions — performed in ONE place
   * and in ONE order, and answered as the refusals the operation would return.
   *
   * THE ORDER IS THE RULE, and it is the same for every operation that can
   * dispatch: time is an explicit input, a runtime that cannot execute refuses
   * before the host is asked anything, the identity is read ONCE for the whole
   * operation, and the dispatch preconditions are checked last — each step
   * short-circuiting, so an operation that is refused for one of them never had
   * a later check performed on its behalf.
   *
   * `invocation` is the call's OWN D9 identity when the caller captured it (see
   * {@link submit}); it wins over the ambient read for exactly the reason the
   * parameter exists.
   */
  private runPreflight(
    now: number | undefined,
    invocation?: HostIdentityReading,
  ): PreflightReading {
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return { refusal: at };
    const unavailable = this.executionCapabilityRefusal();
    if (unavailable !== undefined) return { refusal: unavailable };
    // The identity of THIS invocation, read ONCE for the whole operation. A
    // `refused` reading is a host failure (a throwing `current()`, a malformed
    // answer) and refuses the operation: recording the attempts with no binding
    // under a host that declared one would drop the constraint silently.
    //
    // THE CALL'S OWN READING WINS OVER THE AMBIENT ONE. A caller that captured
    // the identity synchronously passes it, so a concurrent call that moved the
    // host's shared holder cannot change what this submission is judged by.
    const hostIdentity = invocation ?? readCurrentHostIdentity(this.hostIdentity);
    if (hostIdentity.kind === "refused") return { refusal: hostIdentity.refusal };
    const dispatchIdentity =
      hostIdentity.kind === "identified" ? hostIdentity.identity : undefined;
    const undispatchable = this.dispatchPreconditionRefusal();
    if (undispatchable !== undefined) return { refusal: undispatchable };
    return { at, hostIdentity, dispatchIdentity };
  }

  /**
   * The graph's state row, or the refusal a ledger that cannot answer is
   * reported as. The read is the first thing every recovery path does — before
   * any state is interpreted and before anything is written — and the row it
   * answers is handed back as it stands, `undefined` included.
   */
  private readStateRecord(): StateRecordReading {
    try {
      return { record: this.ledger.readGraphState(this.graphId) };
    } catch (error) {
      return { refusal: ledgerReadRefusal(this.graphId, error) };
    }
  }

  /**
   * The state this PLAN reads out of one row, or the refusal a snapshot this
   * build cannot read is reported as. A state that cannot be read is never
   * silently replaced by a fresh one — see {@link state}.
   */
  private readPlanState(record: GraphStateRecord): OutcomeReading<OutcomeGraphState> {
    try {
      return { kind: "ok", value: readOutcomeGraphState(record, this.plan) };
    } catch (error) {
      return { kind: "refused", refusal: stateRefusal(this.graphId, error) };
    }
  }

  /**
   * The graph-wide inventory of effects still awaiting a launch decision, as a
   * READING.
   *
   * The recovery owner's own answer is adapted here, at the runtime's one seam,
   * so every operation that reports the inventory narrows on the declared
   * `kind` instead of probing the value for a field only the refusal declares.
   */
  private unsettledEffectsReading(): OutcomeReading<readonly PendingEffectRecord[]> {
    const reading = this.recovery.unsettledEffectReading();
    return isEffectInventory(reading)
      ? { kind: "ok", value: reading }
      : { kind: "refused", refusal: reading };
  }

  private executionCapabilityRefusal(): OutcomeRuntimeRefusal | undefined {
    return protocolCapabilityRefusal(this.protocols)
      ?? credentialIsolationRefusal(this.credentialIsolation)
      ?? hostIdentityRefusal(this.hostIdentity);
  }

  private dispatchPreconditionRefusal(): OutcomeRuntimeRefusal | undefined {
    return this.recovery.dispatchCapabilityRefusal()
      ?? completionCapabilityRefusal(this.plan, this.completionPolicies)
      ?? this.budget.capabilityRefusal();
  }

  /**
   * Reconcile trusted host usage without advancing graph execution.
   *
   * `report` is `unknown` because it IS the host boundary: the budget reader
   * checks the value field by field and refuses a report that is not the closed
   * record this protocol defines, so the parameter states where the value came
   * from rather than the type the caller claims for it.
   */
  recordUsage(report: unknown): OutcomeBudgetUsageOutcome {
    return this.budget.recordUsage(report);
  }

  budgetReport(runId?: string): OutcomeBudgetReading {
    return this.budget.budgetReport(runId);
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
    const groups = loopGroupsTraversedBy(this.plan, state.nodes, nodeId, outcomeId).filter(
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
    const binding = bindingOf(identity, this.planRevision, digest);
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
