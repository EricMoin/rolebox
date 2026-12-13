/**
 * PUBLIC FACADE of the outcome-protocol runtime.
 *
 * Every public type and the `OutcomeGraphRuntime` entry stay on this module so
 * existing import sites keep working; the operation flows live in the focused
 * modules this facade delegates to:
 *
 * - `runtime-coordination.ts` — constructed seams, state reads, run preflight
 *   and capability refusals shared by every operation;
 * - `runtime-startup.ts` — `start` and `reexecute`;
 * - `runtime-resume-flow.ts` — `resume` (restart recovery entry);
 * - `runtime-submission-channel.ts` — the one settlement path and `submit`;
 * - `runtime-completion-channels.ts` — natural, host and host-derived
 *   completion channels;
 * - `runtime-budget.ts` — budget reporting and usage recording.
 */
import type { HostIdentityReading } from "./host-identity.ts";
import type { OutcomeGraphState } from "./graph-state.ts";
import type {
  OutcomeBudgetReading,
  OutcomeBudgetUsageOutcome,
  OutcomeGraphRuntimeOptions,
  OutcomeHostDerivedSettlementResult,
  OutcomeNaturalSettlementResult,
  OutcomeReexecutionResult,
  OutcomeResumeResult,
  OutcomeStartResult,
  OutcomeSubmissionResult,
} from "./runtime-contract.ts";
import type { OutcomeStartGuardOptions } from "./runtime-internals.ts";
import { OutcomeRuntimeCoordination } from "./runtime-coordination.ts";
import {
  reexecuteOutcomeGraph,
  startOutcomeGraph,
} from "./runtime-startup.ts";
import { resumeOutcomeGraph } from "./runtime-resume-flow.ts";
import { OutcomeSubmissionChannel } from "./runtime-submission-channel.ts";
import { OutcomeCompletionChannels } from "./runtime-completion-channels.ts";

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

/**
 * The dispatch-effect contract lives in `dispatch-effects.ts` and is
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

export type { OutcomeStartGuardOptions } from "./runtime-internals.ts";

/**
 * The run path of one outcome-protocol graph.
 *
 * Construct it with the committed plan and the ledger, call {@link start} to
 * dispatch the plan's entry nodes, and hand each worker's outcome to
 * {@link submit}. The runtime is SYNCHRONOUS on purpose: the acceptance
 * transaction is a synchronous boundary, so the whole state transition happens
 * before the call returns, and the dispatch seam runs only after the commit.
 *
 * The class is a thin facade: state coordination, startup/re-execution, resume
 * recovery, submission settlement and completion channels are delegated to
 * their focused modules.
 */
export class OutcomeGraphRuntime {
  /** The graph identity — the compiled plan's own `graphId`. */
  readonly graphId: string;
  /** The plan revision every receipt and state snapshot is bound to. */
  readonly planRevision: string;

  private readonly coordination: OutcomeRuntimeCoordination;
  private readonly submissions: OutcomeSubmissionChannel;
  private readonly completions: OutcomeCompletionChannels;

  constructor(options: OutcomeGraphRuntimeOptions) {
    this.coordination = new OutcomeRuntimeCoordination(options);
    this.graphId = this.coordination.graphId;
    this.planRevision = this.coordination.planRevision;
    this.submissions = new OutcomeSubmissionChannel(this.coordination);
    this.completions = new OutcomeCompletionChannels(this.coordination, this.submissions);
  }

  /** Dispatch the plan's entry nodes and persist the starting state. */
  start(now?: number, options?: OutcomeStartGuardOptions): OutcomeStartResult {
    return startOutcomeGraph(this.coordination, now, options);
  }

  /** RE-EXECUTE one terminal run as a NEW RUN. */
  reexecute(now?: number, options?: OutcomeStartGuardOptions): OutcomeReexecutionResult {
    return reexecuteOutcomeGraph(this.coordination, now, options);
  }

  /** Submit one worker proposal and advance the graph on an accepted outcome. */
  submit(
    proposal: unknown,
    now?: number,
    invocation?: HostIdentityReading,
  ): OutcomeSubmissionResult {
    return this.submissions.submit(proposal, now, invocation);
  }

  /** Settle one attempt from its COMPLETION FACT (natural-completion channel). */
  settleNatural(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    return this.completions.settleNatural(delivery, now);
  }

  /** Settle one attempt from a HOST-AUTHENTICATED completion fact. */
  settleHostCompletion(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    return this.completions.settleHostCompletion(delivery, now);
  }

  /** Settle one attempt from the outcome the worker's own last turn declared. */
  settleHostDerivedCompletion(
    delivery: unknown,
    now?: number,
  ): OutcomeHostDerivedSettlementResult {
    return this.completions.settleHostDerivedCompletion(delivery, now);
  }

  /** Continue this graph from its PERSISTED state — the restart-recovery entry point. */
  resume(now?: number, options?: OutcomeStartGuardOptions): OutcomeResumeResult {
    return resumeOutcomeGraph(this.coordination, now, options);
  }

  /**
   * The persisted state of this graph, or `undefined` when it never started.
   *
   * Throws an `OutcomeStateError` for a snapshot this build cannot read — a
   * state that cannot be read is never silently replaced by a fresh one.
   */
  state(): OutcomeGraphState | undefined {
    return this.coordination.state();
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
    return this.coordination.budget.recordUsage(report);
  }

  budgetReport(runId?: string): OutcomeBudgetReading {
    return this.coordination.budget.budgetReport(runId);
  }
}
