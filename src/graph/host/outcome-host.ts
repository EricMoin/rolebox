import { HostGraphRuntimes, type RunningGraphRuntime } from "./graph-runtimes.ts";
import type { WorkerToolPresentation } from "../domain/worker-tools.ts";
import {
  WORKER_GRANTED_GRAPH_TOOLS,
  bindOutcomeToolInvocation,
  reportControlContinuation,
} from "./tool-binding.ts";
import type { OutcomeWorkerPrincipal, OutcomeWorkerToolGrant } from "./tool-binding.ts";
import { applyGraphControl, type GraphControlResult } from "../control/application.ts";
export {
  WORKER_TOOL_FORBIDDEN_CODE,
  WORKER_GRANTED_GRAPH_TOOLS,
  WORKER_DELEGATION_GRAPH_TOOLS,
  bindOutcomeToolInvocation,
  withCancelDelivery,
} from "./tool-binding.ts";
export type { OutcomeWorkerPrincipal, OutcomeWorkerToolGrant, OutcomeWorkerToolBoundary, OutcomeToolAttribution } from "./tool-binding.ts";


import type { CanonicalToolDef } from "../../platform/types.ts";
import { errorText } from "../../utils/error-text.ts";
import { createLogger, logEvent, withLogScope } from "../../log/index.ts";
import {
  classifyChildGraphLifecycle,
  isAttemptActiveInLedger,
  parentAttemptInactiveRefusal,
} from "./attempt-lifecycle.ts";
import { SqliteAcceptanceLedger } from "../ledger/sqlite-ledger.ts";
import type { OutcomeCancelDeliveryReport } from "./cancel-types.ts";
export type { OutcomeCancelDeliveryEntry, OutcomeCancelDeliveryReport } from "./cancel-types.ts";
import { STOPPING_CONTROL_COMMANDS } from "../ledger/types.ts";
import type {
  ControlDecisionRecord,
  PendingEffectRecord,
  RunReexecutionRecord,
} from "../ledger/types.ts";
import {
  closeStoppedAttemptEffects,
  type AbandonedAttemptEffectsInput,
} from "../outcome/abandoned-effects.ts";
import {
  OutcomeGraphRuntime,
  type AttemptCredentialReissueFence,
  type HostCompletionAuthority,
  type OutcomeBudgetReading,
  type OutcomeBudgetUsageOutcome,
  type OutcomeBudgetUsageReport,
  type OutcomeResumeResult,
  type OutcomeStartGuardOptions,
} from "../outcome/runtime.ts";
import type {
  CredentialIsolationCapability,
} from "../outcome/credential-isolation.ts";
import type {
  HostIdentityCapability,
  HostInvocationIdentity,
  HostWorkerIdentityCapability,
} from "../outcome/host-identity.ts";
import type {
  HostAttemptBinding,
  HostDispatchInvocation,
} from "./dispatch-host.ts";
import type {
  OutcomeDispatchEffectKey, OutcomeExecutionProbe,
  OutcomeExecutionQuery
} from "../outcome/dispatch-effects.ts";
import type { OutcomeExecutionCancellation } from "../outcome/cancel.ts";
import {
  dispatchEffectKeyOf,
} from "../outcome/dispatch-effects.ts";
import { HostOutcomeDispatch } from "./dispatch-host.ts";
import type { InputDeliveryLocation } from "./input-view.ts";
import {
  HostExecutionIndex,
  type HostExecutionIdentity,
} from "./execution-index.ts";
import { HostCredentialVault } from "./credential-vault.ts";
import { HostInvocationOrigins } from "./invocation-origins.ts";
import { HostExecutionReader, declaredGraphInventoryOf } from "./outcome-host-reader.ts";
import { HostWorkerAccess } from "./outcome-host-worker.ts";
import { HostCancelCoordinator } from "./outcome-host-cancel-coordinator.ts";
import { settleFinishedAttemptThroughChannels } from "./outcome-host-settlement.ts";
import { GraphStore } from "../store/graph-store.ts";
import {
  HostDispatchCompletionBridge,
  type HostCompletionAttempt,
  type HostCompletionReport,
} from "./completion-bridge.ts";
import {
  createHostInvocationHolder,
  createHostWorkerSessionHolder,
  hostInvocationIdentity,
  hostWorkerIdentityCapability,
  type HostInvocationHolder,
  type HostWorkerSessionHolder,
} from "./identity.ts";
import {
  createCompletionAuthority,
  createCredentialReading,
  createDispatchOptions,
  createInputDeliveryLocation,
  createReissueFence,
  createRuntimeOptions,
} from "./outcome-host-assembly.ts";
import {
  createRecoveryReportAccumulator,
  reconcileRecoveredArmedAttempts,
  sweepApprovalDeadlinesOf,
  unconfirmedExecutionsOf,
  type RecoveryReportAccumulator,
} from "./outcome-host-recovery.ts";

import type {
  HostCredentialReading,
  HostCompletionWatchPort,
  HostDerivedOutcomePort,
  HostExecutionObservation,
  HostFinishedAttemptReport,
  OutcomeCancelDeliveryOptions,
  OutcomeHostAwaitingCompletion,
  OutcomeHostDurability,
  OutcomeHostExpiredApproval,
  OutcomeHostInvocation,
  OutcomeHostOptions,
  OutcomeHostRecoveryOptions,
  OutcomeHostRecoveryReport,
  OutcomeHostUnwatchedExecution,
  OutcomeHostWatchOptions,
  OutcomeHostWatchReport,
} from "./outcome-host-types.ts";
export type {
  OutcomeHostDurability,
  HostCredentialReading,
  OutcomeHostOptions,
  HostExecutionObservation,
  HostExecutionObservationPort,
  HostDerivedOutcome,
  HostDerivedOutcomePort,
  HostCompletionWatchVerdict,
  HostCompletionWatchPort,
  OutcomeHostUnwatchedExecution,
  OutcomeHostWatchReport,
  OutcomeHostWatchOptions,
  HostFinishedAttemptReport,
  OutcomeHostInvocation,
  OutcomeHostEffectRefusal,
  OutcomeHostAwaitingCompletion,
  OutcomeHostUnconfirmedExecution,
  OutcomeCancelDeliveryOptions,
  OutcomeHostExpiredApproval,
  OutcomeHostRecoveryReport,
  OutcomeHostRecoveryOptions,
} from "./outcome-host-types.ts";

import {
  describeUnwatched,
  unfinishedAttempt,
  describeFinishedAttempt,
  describeWatchFailure,
} from "./outcome-host-diagnostics.ts";

/**
 * The host's own log channel.
 *
 * The registered events (`src/log/registry.ts`, emitted through `logEvent`)
 * own every coded diagnostic; this is the same kernel facade, for a refusal
 * the closed vocabulary has no code for yet. It never throws and a sink can
 * never break the code it observes.
 */
const log = createLogger("graph:host");

// ── The host ────────────────────────────────────────────────────────────────

/**
 * One host process's outcome-run-path capability layer.
 *
 * Construct with {@link OutcomeHost.open}, inject `credentialIsolation`,
 * `hostIdentity`, `dispatch` and the toolset's outcome options, and keep the
 * instance for the process lifetime: the vault and the execution index are the
 * host's durable facts, and the completion bridge's bindings live here.
 */
export class OutcomeHost {
  private readonly storeRoot: string;
  /** Where the run path materializes each consumer's input files. */
  private readonly inputDelivery: InputDeliveryLocation;
  private readonly clock: () => number;
  private readonly vault: HostCredentialVault;
  /**
   * The reading {@link credentials} publishes. Built once, scoped per call.
   */
  private readonly credentialReading: HostCredentialReading;
  private readonly executions: HostExecutionIndex;
  /**
   * The create-right fence a credential re-issue runs under.
   *
   * ITS MECHANISM IS THE STORE'S OWN CONDITIONAL CLAIM, not a boolean: `claim`
   * takes the same create right `HostOutcomeDispatch.create` takes (the same
   * `HostExecutionIndex`, so the later create re-claims it idempotently), and
   * `abandon` gives back a claim this host took and never handed to the
   * platform — a proof-backed release, so a later recovery can create once.
   * While this host is between a re-issue and its create, another process is
   * told `held` (or `unknown` through the registry) and cannot replace the
   * verifier of the attempt about to be dispatched.
   */
  private readonly reissueFence: AttemptCredentialReissueFence;
  private readonly origins: HostInvocationOrigins;
  /**
   * The ONE store the capabilities share in `durability: "memory"` mode.
   *
   * A memory-mode host keeps three records — credentials, execution bindings
   * and declaring invocations — and they belong to ONE database with ONE
   * transaction boundary, so the host opens a single private store and hands it
   * to all three. In file mode each capability opens its own connection to the
   * SAME file (the pattern the ledger already uses), so the workspace still has
   * exactly one durable store.
   */
  private readonly sharedStore: GraphStore | undefined;
  private readonly holder: HostInvocationHolder;
  /**
   * The session of the operation being performed (the worker side), moved by
   * {@link bindTools} for each tool call from the platform's own context.
   */
  private readonly workerSessions: HostWorkerSessionHolder;
  private readonly workerCapability: HostWorkerIdentityCapability;
  /** Read-side collaborator: execution bindings, durable bindings and observations. */
  private readonly reads: HostExecutionReader;
  /** Worker-side collaborator: principal index, tool grants and authorization. */
  private readonly workers: HostWorkerAccess;
  /** Cancellation coordinator: cancel-intent delivery and child-graph cascades. */
  private readonly cancel: HostCancelCoordinator;
  private readonly declareInvocationIdentity: boolean;
  private readonly dispatchAdapter: HostOutcomeDispatch;
  /**
   * The platform's reading of a finished execution's OWN LAST TURN.
   * Absent means this host cannot read a worker's turn at all, and the derived
   * channel reports that instead of inventing an outcome.
   */
  private readonly derivedOutcomeOf: HostDerivedOutcomePort | undefined;
  /** The platform's dispatch-effect query port, for the run path's own asks. */
  private readonly query: OutcomeExecutionQuery | undefined;
  /** Where a restarted host re-subscribes to an execution it still awaits. */
  private readonly watchCompletion: HostCompletionWatchPort | undefined;
  /** The platform's cancel surface, when this host has one. */
  private readonly cancelExecution: OutcomeExecutionCancellation | undefined;
  /**
   * What substantiates a host completion fact this host holds no bearer for:
   * the host's OWN confirmed execution record. Bound methods, so
   * the runtime holds the capability without holding the host.
   */
  private readonly completionAuthority: HostCompletionAuthority;
  /** One bridge per graph — a settlement needs the graph's own saved plan. */
  private readonly bridges = new Map<string, HostDispatchCompletionBridge>();
  /** One open runtime (and ledger) per graph, for settlements and resumes. */
  private readonly runtimes: HostGraphRuntimes;
  private readonly durability: OutcomeHostDurability;
  private closed = false;

  private constructor(options: OutcomeHostOptions) {
    this.storeRoot = options.storeRoot;
    this.inputDelivery = createInputDeliveryLocation(options);
    this.clock = options.clock ?? (() => Date.now());
    const durability = options.durability ?? "file";
    this.durability = durability;
    const shared = durability === "memory" ? GraphStore.openMemory() : undefined;
    this.sharedStore = shared;
    this.vault = HostCredentialVault.open({
      root: options.storeRoot,
      durability,
      ...(shared === undefined ? {} : { store: shared }),
      ...(options.durableCredentialStore === undefined
        ? {}
        : { durableCredentialStore: options.durableCredentialStore }),
    });
    this.executions = HostExecutionIndex.open({
      root: options.storeRoot,
      durability,
      ...(shared === undefined ? {} : { store: shared }),
    });
    this.reissueFence = createReissueFence(this.executions);
    this.origins = HostInvocationOrigins.open({
      root: options.storeRoot,
      durability,
      ...(shared === undefined ? {} : { store: shared }),
    });
    this.holder = createHostInvocationHolder();
    this.workerSessions = createHostWorkerSessionHolder();
    this.reads = new HostExecutionReader({
      storeRoot: this.storeRoot,
      sharedStore: shared,
      durability,
      executions: this.executions,
      platformNamedExecution: (graphId, attemptId) =>
        this.platformNamedExecutionOf(graphId, attemptId),
      observeExecution: options.observeExecution,
      clock: this.clock,
    });
    this.workers = new HostWorkerAccess({
      storeRoot: this.storeRoot,
      sharedStore: shared,
      workerSessionOf: options.workerSessionOf,
      workerTaskToolsOf: options.workerTaskToolsOf,
      workerDelegationPolicy: options.workerDelegationToolsOf,
      presentationPolicy: options.workerToolPresentationOf,
      defaultWorkerToolPresentation: options.defaultWorkerToolPresentation,
      workerSessions: this.workerSessions,
      isClosed: () => this.closed,
      executionBindingOf: (attempt) => this.executionBindingOf(attempt),
      originOf: (graphId) => this.originOf(graphId),
      cachedBindingFor: (principal) =>
        this.bridges.get(principal.graphId)?.cachedBindingFor(principal),
    });
    this.credentialReading = createCredentialReading(
      this.vault,
      (identity) => this.workers.credentialIsCallersToRead(identity),
    );
    this.derivedOutcomeOf = options.derivedOutcomeOf;
    this.query = options.query;
    this.watchCompletion = options.watchCompletion;
    this.cancelExecution = options.cancelExecution;
    this.cancel = new HostCancelCoordinator({
      storeRoot: this.storeRoot,
      sharedStore: shared,
      clock: this.clock,
      cancelExecution: this.cancelExecution,
      origins: this.origins,
      executionBindingOf: (attempt) => this.executionBindingOf(attempt),
      hasWorkerDerivation: () => this.workers.hasWorkerDerivation(),
      workerSessionFor: (execution) => this.workers.workerSessionFor(execution),
      runtimeFor: (graphId) => this.runtimeFor(graphId),
      releaseRuntime: (running) => this.runtimes.release(running),
      releaseControlTerminatedAttempts: (graphId) =>
        this.releaseControlTerminatedAttempts(graphId),
      finalizeStoppedAttempts: (targetGraphId) =>
        this.finalizeStoppedAttempts(targetGraphId),
      originOf: (targetGraphId) => this.originOf(targetGraphId),
    });
    // The authority is the host's own durable record, read through the SAME
    // accessor the worker binding uses: one source of truth for "which
    // execution did this attempt get", never a second copy.
    this.completionAuthority = createCompletionAuthority(
      (attempt) => this.executionBindingOf(attempt),
    );
    this.workerCapability = hostWorkerIdentityCapability("host:worker-identity", {
      current: () => this.holder.current(),
      currentSession: () => this.workerSessions.currentSession(),
      bindingFor: (attempt) => this.workers.bindingOf(attempt),
    });
    this.declareInvocationIdentity = options.declareInvocationIdentity ?? true;
    this.dispatchAdapter = new HostOutcomeDispatch(createDispatchOptions({
      options,
      executions: this.executions,
      inputDelivery: this.inputDelivery,
      holder: this.holder,
      hostWorkerTools: (invocation, agent, presentation, principal) =>
        this.workers.hostWorkerTools(invocation, agent, presentation, principal),
      originOf: (graphId) => this.originOf(graphId),
      bridgeFor: (graphId) => this.bridgeFor(graphId),
      // The adapter confirms executions without going through
      // OutcomeHost.confirmExecution (the platform-query bind path), so the
      // reverse worker-principal index is updated from this host fact too.
      onExecutionBound: (effect, execution) => this.workers.rememberPrincipal(effect, execution),
    }));
    this.runtimes = new HostGraphRuntimes(this.storeRoot, createRuntimeOptions({
      options,
      dispatch: this.dispatchAdapter,
      reissueFence: this.reissueFence,
      clock: this.clock,
      credentialIsolation: this.credentialIsolation,
      hostIdentity: this.declareInvocationIdentity ? this.hostIdentity : undefined,
      completionAuthority: this.completionAuthority,
    }));
  }

  static open(options: OutcomeHostOptions): OutcomeHost {
    return new OutcomeHost(options);
  }

  /** The protected credential store, injected as the runtime's credential-isolation capability. */
  get credentialIsolation(): CredentialIsolationCapability {
    return this.vault.capability();
  }

  /** The host's invocation attribution, injected as the runtime's host-identity capability. */
  get hostIdentity(): HostIdentityCapability {
    return this.holder.capability;
  }

  /**
   * The host's WORKER-identity capability — what a worker submission is judged
   * by: the session the call arrives from, checked against the child session
   * the platform created for the attempt.
   *
   * WHAT IT ANSWERS FROM. `currentSession()` reads the holder
   * {@link bindTools} moves per tool call from the platform's own context, and
   * `bindingFor()` reads the host's DURABLE execution record (the row the
   * platform's confirmation created) through {@link workerSessionOf}. Neither
   * reads a caller-supplied string: the binding is a fact the platform minted.
   *
   * WHEN IT IS READ, AND WHY THE HOLDER IS STILL LOAD-BEARING. The submission
   * ingress reads `currentSession()` exactly ONCE, synchronously, before it
   * awaits anything, and requires it to AGREE with the session the tool face
   * threads from the same platform context; a disagreement is refused, never
   * resolved by preferring one. The holder therefore never answers for a call
   * other than the one in flight, and a submission can never be settled on
   * whichever concurrent worker moved it last.
   *
   * This is the capability the shipped entries inject into the toolset
   * (`createGraphToolSet({ hostIdentity: host.workerIdentity })`), and it is
   * deliberately NOT the capability the runtime's invocation-identity check
   * consumes — that one is {@link hostIdentity}, and the two are distinct shapes so a host cannot
   * accidentally declare the wrong subject.
   */
  get workerIdentity(): HostWorkerIdentityCapability {
    return this.workerCapability;
  }

  /** The dispatch adapter the outcome runtime and the toolset dispatch through. */
  get dispatch(): HostOutcomeDispatch {
    return this.dispatchAdapter;
  }

  /**
   * The credential READING this host publishes, scoped to the caller's own
   * identity — see {@link HostCredentialReading}.
   *
   * It is deliberately NOT the vault: the minting, destructive and store
   * capabilities stay private to the host, and a dispatched worker's tool call
   * can read exactly the attempt it is the bound worker of.
   */
  get credentials(): HostCredentialReading {
    return this.credentialReading;
  }

  /** Move the invocation this host attributes to the current operation. */
  setInvocation(invocation: OutcomeHostInvocation): void {
    this.holder.set(
      hostInvocationIdentity(invocation.sessionId, invocation.agent),
    );
  }

  /** Report that the current operation carries no host attribution. */
  clearInvocation(): void {
    this.holder.clear();
  }

  /**
   * Settle the attempt the host observed finishing, through the graph's own
   * saved plan. The report is the bridge's — see `completion-bridge.ts`.
 */
  async complete(
    graphId: string,
    attemptId: string,
  ): Promise<HostCompletionReport> {
    const bridge = this.bridgeFor(graphId);
    const binding = bridge.bindingFor({ graphId, attemptId });
    if (this.declareInvocationIdentity) {
      const dispatchIdentity = binding?.dispatchIdentity ?? this.originIdentityOf(graphId);
      // The settlement's own acceptance transaction wrote the run state to the
      // store, and the query paths read it from there: there is no second
      // durable record left to refresh. The identity is scoped to this async
      // call, so concurrent settlements never restore/clear each other's holder.
      return dispatchIdentity === undefined
        ? bridge.complete({ graphId, attemptId })
        : this.holder.run(dispatchIdentity, () => bridge.complete({ graphId, attemptId }));
    }
    // WORKER MODE. An attempt this host never delivered is the bridge's own
    // `unbound` report (unchanged); one it DID deliver must also have a
    // confirmed host execution before the authority settles anything.
    if (binding !== undefined) {
      let execution: HostExecutionIdentity | undefined;
      try {
        execution = this.executionBindingOf({ graphId, attemptId });
      } catch (error) {
        return Object.freeze({
          kind: "unbound" as const,
          attemptId,
          reason:
            "the host's execution record for this attempt could not be read (" +
            errorText(error) +
            "), so no confirmed host execution authenticates this completion — " +
            "nothing was written",
        });
      }
      if (execution === undefined) {
        return Object.freeze({
          kind: "unbound" as const,
          attemptId,
          reason:
            "this host delivered attempt " +
            JSON.stringify(attemptId) +
            " but holds no CONFIRMED host execution for it, so the completion has no " +
            "execution source to authenticate against — a delivery observation alone " +
            "is not a completion fact and nothing was written",
        });
      }
    }
    return bridge.complete({ graphId, attemptId });
  }

  /**
   * THE ONE ENTRY FOR "THE EXECUTION ENDED".
   *
   * Both the boot sweep and the platform's completion watch end at the SAME
   * fact — an execution the host confirmed is over — and both used to ask only
   * the plan's pinned completion. An execution that ends WITHOUT its authorized
   * outcome (a worker that answered in prose, a run whose tool call never
   * arrived, a process that died between the turn and the submission) then had
   * no channel at all: this entry adds the SECOND one, and only the second one,
   * with the outcome coming from the WORKER'S OWN LAST TURN.
   *
   * THE ORDER IS THE RULE, and every step is deterministic:
   *
   * 1. the host is open and the graph OPENS — an unopenable graph is REPORTED
   *    `unsettled`, never thrown, because the caller is a boot sweep or an
   *    announcement and both must survive a store they cannot read;
   * 2. the attempt is NOT already settled: an ACCEPTED event for it answers
   *    `already-settled` with that settlement's own submission key and writes
   *    nothing (idempotent under a repeated announcement);
   * 3. the PLAN'S OWN CHANNEL: the existing completion bridge is asked, and an
   *    ACCEPTED completion is reported with `channel: "completion"`;
   * 4. otherwise the DERIVED CHANNEL: the host's CONFIRMED execution is
   *    resolved (`executionBindingOf`), the platform's last-turn reading port is
   *    asked, and a `declared` reading is settled through the runtime's
   *    credential-free host-derived channel, which authenticates it against
   *    that execution and lets the plan decide. An execution the host cannot
   *    name, a host with NO reading port, and every negative reading
   *    (absent / ambiguous / malformed / unavailable — a throwing port included)
   *    leaves the attempt UNSETTLED and REPORTED with its reason.
   *
   * NOTHING HERE WRITES A RECEIPT OR AN ACCEPTED EVENT EXCEPT THROUGH THE
   * RUNTIME, and no outcome id is ever chosen by the host: it comes from the
   * worker's own turn or the plan's pinned authorization, and nowhere else. No
   * receipt, no accepted event and no credential is ever manufactured to make an
   * attempt settle.
   *
   * THE ATTRIBUTION IS THE ATTEMPT'S OWN. When this host declares the
   * invocation-identity capability, the whole call runs in the SAME dispatch
   * identity `complete` re-enters — the binding's recorded identity, or the
   * graph's declared origin — so the runtime's check sees the invocation the
   * attempt was ARMED under even though the end is observed out of band with no
   * declaring call in effect. This is not a second attribution mechanism; it is
   * that one, entered once for the whole call. A host that declares no identity
   * (the shipped dsh entry: its attempts carry none) enters nothing and the
   * check is inert.
   */
  async settleFinishedAttempt(
    graphId: string,
    attemptId: string,
  ): Promise<HostFinishedAttemptReport> {
    this.assertOpen();
    const report = await this.settleFinishedAttemptAttributed(graphId, attemptId);
    // A COMPLETED OBSERVATION IS TERMINAL. A settlement the run's control stop
    // refuses still proves the external execution ended, so the stopped
    // attempt's effects are closed here (only with that evidence; without it
    // nothing is written and the effects stay visible).
    await this.finalizeStoppedAttempts(graphId);
    return report;
  }

  private async settleFinishedAttemptAttributed(
    graphId: string,
    attemptId: string,
  ): Promise<HostFinishedAttemptReport> {
    if (this.declareInvocationIdentity) {
      let dispatchIdentity: HostInvocationIdentity | undefined;
      try {
        dispatchIdentity =
          this.bridgeFor(graphId).bindingFor({ graphId, attemptId })?.dispatchIdentity ??
          this.originIdentityOf(graphId);
      } catch (error) {
        return unfinishedAttempt(attemptId, {
          reason:
            "outcome-host: the dispatch attribution of attempt " +
            JSON.stringify(attemptId) +
            " could not be resolved (" +
            errorText(error) +
            ") — nothing was written and the attempt stays unsettled",
        });
      }
      if (dispatchIdentity !== undefined) {
        return this.holder.run(dispatchIdentity, () =>
          this.settleFinishedAttemptUnder(graphId, attemptId),
        );
      }
    }
    // WORKER MODE: the attempts carry no recorded identity and the
    // invocation-identity check is inert, so nothing is entered and nothing is
    // fabricated for it.
    return this.settleFinishedAttemptUnder(graphId, attemptId);
  }

  /**
   * {@link OutcomeHost.settleFinishedAttempt} under the attempt's own dispatch
   * attribution. The order implemented here is the one the public entry
   * documents; it is private so no caller can run it OUTSIDE that attribution.
   */
  private async settleFinishedAttemptUnder(
    graphId: string,
    attemptId: string,
  ): Promise<HostFinishedAttemptReport> {
    return settleFinishedAttemptThroughChannels(graphId, attemptId, {
      runtimeFor: (targetGraphId) => this.runtimeFor(targetGraphId),
      releaseRuntime: (running) => this.runtimes.release(running),
      completeOnPlanChannel: (targetGraphId, targetAttemptId) =>
        this.complete(targetGraphId, targetAttemptId),
      executionBindingOf: (attempt) => this.executionBindingOf(attempt),
      derivedOutcomeOf: this.derivedOutcomeOf,
      bindingNodeOf: (attempt) =>
        this.bridgeFor(attempt.graphId).bindingFor(attempt)?.nodeId,
      clock: this.clock,
      releaseAttemptResources: (targetGraphId, nodeId, targetAttemptId) =>
        this.releaseAttemptResources(targetGraphId, nodeId, targetAttemptId),
    });
  }

  /**
   * Give ONE declared graph its first execution, or continue it from the state
   * its ledger already holds.
   *
   * This is deliberately the runtime's own `resume`: a graph with no ledger
   * state is STARTED from the saved plan, a graph with one is continued, and
   * nothing is ever started twice for the same plan revision. The invocation is
   * put in effect for the synchronous dispatch window, so an attempt this call
   * arms records the declaring invocation's identity — and it is RECORDED
   * for the graph, so the successors this run arms later are dispatched under
   * the same invocation instead of the ambient one.
   *
   * A call that names no session (the sweep finding no recorded origin) records
   * nothing and arms attempts under no invocation: a dispatch the platform then
   * refuses is reported as the effect refusal it is, never attributed to a
   * guess.
   */
  async startDeclaredGraph(
    graphId: string,
    invocation: OutcomeHostInvocation = {},
  ): Promise<OutcomeResumeResult> {
    this.assertOpen();
    const existingOrigin = this.origins.get(graphId);
    if (
      existingOrigin !== undefined &&
      invocation.sessionId !== undefined &&
      invocation.sessionId.length > 0 &&
      existingOrigin.sessionId !== invocation.sessionId
    ) {
      return Object.freeze({
        kind: "refused" as const,
        refusals: Object.freeze([
          {
            code: "host-identity-mismatch" as const,
            message:
              `graph ${JSON.stringify(graphId)} is already owned by another session and cannot be started by session ${JSON.stringify(invocation.sessionId)}`,
          },
        ]),
      });
    }
    const parentPrincipal =
      invocation.sessionId !== undefined && invocation.sessionId.length > 0
        ? this.workers.parentPrincipalOf(invocation.sessionId)
        : undefined;
    if (parentPrincipal !== undefined) {
      const earlyRefusal = this.workers.checkParentAttemptForGraphStart(graphId, parentPrincipal);
      if (earlyRefusal !== undefined) {
        return Object.freeze({
          kind: "refused" as const,
          refusals: Object.freeze([earlyRefusal]),
        });
      }
    }
    const running = await this.runtimeFor(graphId);
    const { runtime, ledger } = running;
    try {
      this.rememberOrigin(graphId, invocation);
      const pendingReexecution = this.pendingReexecutionOf(graphId, ledger);
      if (pendingReexecution === undefined) {
        await this.primePlatformReadings(graphId, runtime, ledger, invocation);
      }
      const startGuard: OutcomeStartGuardOptions | undefined =
        parentPrincipal === undefined
          ? undefined
          : {
              beforeStartInTransaction: (tx) =>
                isAttemptActiveInLedger(tx, parentPrincipal)
                  ? undefined
                  : parentAttemptInactiveRefusal(parentPrincipal, graphId),
            };
      if (parentPrincipal !== undefined) {
        const postAwaitPending = this.pendingReexecutionOf(graphId, ledger);
        const childLifecycle = classifyChildGraphLifecycle(ledger, graphId);
        const terminalWithoutReexec =
          postAwaitPending === undefined &&
          (childLifecycle === "complete" || childLifecycle === "stopped");
        if (!terminalWithoutReexec && !isAttemptActiveInLedger(ledger, parentPrincipal)) {
          return Object.freeze({
            kind: "refused" as const,
            refusals: Object.freeze([parentAttemptInactiveRefusal(parentPrincipal, graphId)]),
          });
        }
      }
      // The invocation is SCOPED to this dispatch window; a concurrent call
      // keeps its own identity instead of being overwritten or cleared by ours.
      const identity = hostInvocationIdentity(invocation.sessionId, invocation.agent);
      return this.holder.run(identity, () => {
        // A PENDING RE-EXECUTION ORDER IS HONOURED HERE. The order is a
        // durable trusted decision — a run-scoped retry recorded it — and it is
        // consumed exactly once, inside the transaction that mints the successor
        // run. Every continuation entry reaches this method (the graph-control
        // follow-up, the boot sweep, a restart), so an order survives the process
        // that decided it instead of being a command nothing would finish.
        if (this.pendingReexecutionOf(graphId, ledger) !== undefined) {
          return this.reexecuteDeclaredGraph(graphId, runtime, ledger, startGuard);
        }
        return runtime.resume(this.clock(), startGuard);
      });
    } finally {
      this.runtimes.release(running);
    }
  }

  /**
   * The re-execution order a graph's CURRENT run still OWES, or `undefined`.
   *
   * An order whose successor is already recorded has been honoured, and the graph
   * is then executing that successor — so "current run has an OWED order" is the
   * whole condition. A store or run surface that cannot be read answers
   * `undefined` here and lets the resume path report the unreadable ledger in
   * its own words rather than this helper swallowing it.
   */
  private pendingReexecutionOf(
    graphId: string,
    ledger: SqliteAcceptanceLedger,
  ): RunReexecutionRecord | undefined {
    try {
      const runs = ledger.runs;
      if (runs === undefined) return undefined;
      const run = runs.readRun(graphId);
      if (run === undefined) return undefined;
      const order = runs.readReexecution(graphId, run.runId);
      return order !== undefined && order.successorRunId === undefined ? order : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Mint the successor run an order authorizes, and report it in the SAME shape
   * a resume uses.
   *
   * The report shape is deliberate: a re-execution is a continuation of the
   * graph, so every consumer of the resume report — the sweep, the host's log,
   * the entry's own dispatch — reads it without a second code path, and the
   * `reexecuted` marker is what tells them a NEW RUN was minted rather than the
   * old one continued.
   */
  private reexecuteDeclaredGraph(
    graphId: string,
    runtime: OutcomeGraphRuntime,
    ledger: SqliteAcceptanceLedger,
    startGuard?: OutcomeStartGuardOptions,
  ): OutcomeResumeResult {
    const reexecuted = runtime.reexecute(this.clock(), startGuard);
    if (reexecuted.kind === "refused") {
      return { kind: "refused", refusals: reexecuted.refusals };
    }
    // The successor run's own unsettled effects are the inventory, read AFTER the
    // runtime committed and launched: a failed launch stays `pending` and stays
    // listed, so the report cannot claim a dispatch that did not happen. An
    // unreadable ledger falls back to the inventory the runtime just read.
    let effects: readonly PendingEffectRecord[] = reexecuted.unsettledEffects;
    try {
      effects = ledger.pendingEffects(graphId, reexecuted.runId);
    } catch {
      effects = reexecuted.unsettledEffects;
    }
    return {
      kind: "resumed",
      state: reexecuted.state,
      dispatched: reexecuted.dispatched,
      // A re-execution reconciles nothing: every effect it wrote is a launch it
      // just made, not a crash window it had to resolve.
      reconciled: Object.freeze([]),
      divergences: Object.freeze([]),
      armed: reexecuted.armed,
      unsettledEffects: effects,
      refusals: Object.freeze([]),
      reexecuted: Object.freeze({
        runId: reexecuted.runId,
        runSeq: reexecuted.runSeq,
        fromRunId: reexecuted.fromRunId,
        planRevision: reexecuted.planRevision,
      }),
    };
  }

  /**
   * CONTINUE A GRAPH AFTER AN APPLIED CONTROL COMMAND.
   *
   * The follow-up the `graph_control` wrapper calls once the trusted command is
   * durable: for a retry that means the run the command just armed (a node-scoped
   * retry's pending effect) or the NEW run it ordered (a run-scoped retry). It
   * goes through {@link startDeclaredGraph} with the graph's RECORDED origin, so
   * the attempts it arms are dispatched under the same invocation as every other
   * dispatch of that graph.
   *
   * TOTAL for an open host: a graph this host cannot open or continue — including
   * a failing origin read — is REPORTED to the host's log, never thrown. The
   * durable facts (the decision, the order, the effect) remain for the next
   * window, and a thrown error here would make an applied command look refused.
   * It never changes a tool result: the control answer is already the service's
   * verdict. A CLOSED host still refuses by throwing from `assertOpen`, the same
   * closed-host guard every host method applies.
   */
  async continueAfterControl(graphId: string): Promise<void> {
    this.assertOpen();
    try {
      const origin = this.origins.get(graphId);
      const result = await this.startDeclaredGraph(graphId, origin ?? {});
      reportControlContinuation(graphId, result);
    } catch (error) {
      withLogScope({ graphId }, () =>
        logEvent("host.control-continuation.failed", {
          failure: describeWatchFailure(error),
        }),
      );
    }
  }

  /**
   * Ask the platform port to refresh its readings for this graph's UNSETTLED
   * dispatch effects, before the synchronous run path asks about them.
   *
   * THE PROBES COME FROM THE LEDGER, NOT FROM A CALLER. Every effect the
   * ledger still holds unsettled (`pending` or `started` — exactly the set
   * `resume` reconciles) is a question the run path is about to ask, and each
   * is named by the stable key its create carried plus the invocation that
   * create was handed. A graph with nothing unsettled asks nothing, and a
   * ledger that cannot be read primes nothing: the run path's own reconcile
   * reports that failure in its own words.
   */
  private async primePlatformReadings(
    graphId: string,
    runtime: OutcomeGraphRuntime,
    ledger: SqliteAcceptanceLedger,
    invocation: OutcomeHostInvocation,
  ): Promise<void> {
    if (this.query?.prime === undefined) return;
    let effects: readonly PendingEffectRecord[];
    try {
      if (ledger.runs?.readRunControl(graphId) !== undefined) return;
      const state = runtime.state();
      if (state?.phase === "complete" || state?.phase === "stopped") return;
      effects = ledger.pendingEffects(graphId);
    } catch {
      // The unreadable ledger is the run path's own report to make; priming
      // simply has nothing to ask about.
      return;
    }
    const origin =
      invocation.sessionId === undefined || invocation.sessionId.length === 0
        ? undefined
        : Object.freeze({
          sessionId: invocation.sessionId,
          ...(invocation.agent === undefined || invocation.agent.length === 0
            ? {}
            : { agent: invocation.agent }),
        });
    const probes: OutcomeExecutionProbe[] = [];
    for (const effect of effects) {
      if (effect.kind !== "dispatch") continue;
      const key = dispatchEffectKeyOf(graphId, effect.attemptId);
      let execution: HostExecutionIdentity | undefined;
      try {
        const binding = this.executions.read(key);
        execution = binding?.state === "created" && binding.attemptId === effect.attemptId
          ? binding.execution : undefined;
      } catch {
        return;
      }
      probes.push(
        Object.freeze({
          effect: key,
          ...(origin === undefined ? {} : { invocation: origin }),
          ...(execution === undefined ? {} : { execution }),
        }),
      );
    }
    await this.dispatchAdapter.primePlatformReadings(probes);
  }

  /**
   * Drive every declared graph's APPROVAL DEADLINES and answer what this call
   * expired.
   *
   * WHY THE HOST DRIVES IT. A deadline is a durable fact about a request, and the
   * expiry is the outcome of the pause. The control entry sweeps whenever a
   * trusted command is applied, but a workspace that simply RESTARTS after a
   * deadline passed has no command coming: without this call the row would stay
   * \`pending\` until an operator happened to issue one, and "the request expired"
   * would depend on someone asking. The boot is therefore a driver too.
   *
   * TIME IS THE HOST'S OWN CLOCK INPUT, exactly as it is for every other
   * settlement: \`at\` defaults to {@link OutcomeHostOptions.clock} and is never read
   * anywhere else in this method.
   *
   * IT CREATES NOTHING AND READS NOTHING IT DOES NOT OWN. A workspace with no
   * store (or one this build cannot read) is an EMPTY sweep, not a new store: the
   * same discipline every other entry applies, because "no store" is not "a
   * workspace with no pauses". A store the format gate refuses is reported by the
   * graph inventory the caller already reads, never by this method.
   */
  sweepApprovalDeadlines(
    at: number = this.clock(),
    options?: OutcomeHostRecoveryOptions,
  ): readonly OutcomeHostExpiredApproval[] {
    this.assertOpen();
    return sweepApprovalDeadlinesOf({
      storeRoot: this.storeRoot,
      sharedStore: this.sharedStore,
      at,
      inventory: () => {
        const inventory = this.declaredGraphInventory();
        if (options?.sessionIds === undefined) return inventory;
        return {
          ...inventory,
          graphIds: this.filterRecoveryInventory(inventory.graphIds, options),
        };
      },
    });
  }

  /**
   * The boot sweep: every graph whose DEFINITION the workspace's store holds gets
   * the same first-execution/resume treatment as {@link startDeclaredGraph}, one
   * graph at a time. The definition row is the sweep's whole inventory — the
   * retired per-graph v2 container is never listed, never read and never
   * rewritten here, so an existing one cannot be resumed or started by a boot.
   * A graph this host cannot open is reported, never rewritten; the
   * sweep never throws.
   */
  async recoverDeclaredGraphs(
    options?: OutcomeHostRecoveryOptions,
  ): Promise<OutcomeHostRecoveryReport> {
    this.assertOpen();
    // THE APPROVAL DEADLINES ARE DRIVEN BEFORE ANY GRAPH IS TOUCHED.
    // A request whose deadline passed while this process was not running is a
    // decision that can no longer be taken, and the boot is the window that
    // records it — one row at a time, reported below, never inferred from a
    // silence. The sweep is idempotent and a request that is not due is
    // untouched, so a boot that finds nothing to do writes nothing. BOTH the
    // deadline sweep and the inventory read are failure-isolated before the
    // per-graph loop: a local store error must not abort the boot sweep.
    const expiredReports = this.readApprovalDeadlinesBeforeRecovery(options);
    const inventory = this.readRecoveryInventory();
    const accumulator = createRecoveryReportAccumulator();
    const graphIds = this.filterRecoveryInventory(inventory.graphIds, options);
    for (const graphId of graphIds) {
      await new Promise<void>(resolve => setImmediate(resolve));
      await this.recoverOneDeclaredGraph(graphId, accumulator);
    }
    if (inventory.blocked !== undefined) {
      logEvent("sweep.store-blocked", { reason: inventory.blocked });
    }
    const sweep = accumulator.sweepLog();
    if (sweep !== undefined) logEvent(sweep.event, sweep.fields);
    return accumulator.report(expiredReports, inventory.blocked);
  }

  private filterRecoveryInventory(
    graphIds: readonly string[],
    options: OutcomeHostRecoveryOptions | undefined,
  ): readonly string[] {
    const sessionIds = options?.sessionIds;
    if (sessionIds === undefined) return graphIds;
    return graphIds.filter((graphId) => {
      try {
        const origin = this.origins.get(graphId);
        return origin !== undefined && sessionIds.has(origin.sessionId);
      } catch {
        return false;
      }
    });
  }

  private readApprovalDeadlinesBeforeRecovery(
    options?: OutcomeHostRecoveryOptions,
  ): readonly string[] {
    let expiredApprovals: readonly OutcomeHostExpiredApproval[] = [];
    try {
      expiredApprovals = this.sweepApprovalDeadlines(this.clock(), options);
    } catch (error) {
      log.warn("outcome-host: approval deadline sweep failed before recovery", {
        failure: errorText(error),
      });
    }
    return expiredApprovals.map(
      (entry) => entry.graphId + ":" + entry.nodeId + ":" + entry.attemptId,
    );
  }

  private readRecoveryInventory(): {
    readonly graphIds: readonly string[];
    readonly blocked?: string;
  } {
    try {
      return this.declaredGraphInventory();
    } catch (error) {
      return Object.freeze({
        graphIds: Object.freeze([]),
        blocked: "the workspace's declared graphs could not be listed (" + errorText(error) + ")",
      });
    }
  }

  private async recoverOneDeclaredGraph(
    graphId: string,
    accumulator: RecoveryReportAccumulator,
  ): Promise<void> {
    try {
      // The invocation this graph was declared under, when this host knows it
      // (in memory, or from its own record after a restart): a resumed graph
      // re-arms its pending effects, and the platform can only start them
      // under a parent. No recorded origin dispatches under none, and the
      // refusal that follows is reported — not guessed away.
      const origin = this.origins.get(graphId);
      const result = await this.startDeclaredGraph(graphId, origin ?? {});
      if (!accumulator.recordGraphResult(graphId, result) || result.kind === "refused") return;
      if (result.kind === "resumed" && result.control !== undefined) {
        await this.recoverControlledGraph(graphId, result, accumulator);
      } else if (result.kind === "resumed" && this.workers.hasWorkerDerivation()) {
        // Even when the parent run itself is still executing (e.g., an attempt-scoped
        // failure, timeout, or retry), reclaim any child graphs owned by ended/superseded
        // attempts whose cascade was interrupted before restart.
        await this.reclaimChildrenForGraph(graphId);
      }
      await this.reconcileGraphInFlight(graphId, result.armed, accumulator);
    } catch (err) {
      accumulator.recordGraphFailure(graphId, err);
    } finally {
      // A DURABLE TERMINAL OBSERVATION SURVIVES THE RESTART. Whatever the
      // recovery reported above, an attempt a stopping command abandoned whose
      // execution the host has observed ended closes its effects here — and an
      // attempt with no terminal evidence is left untouched.
      await this.finalizeStoppedAttempts(graphId);
    }
  }

  private async recoverControlledGraph(
    graphId: string,
    result: Extract<OutcomeResumeResult, { kind: "resumed" }>,
    accumulator: RecoveryReportAccumulator,
  ): Promise<void> {
    const control = result.control;
    if (control === undefined) return;
    accumulator.recordControlled(graphId, control.command);
    // ── A RUN A TRUSTED CONTROL COMMAND STOPPED ─────────────────────────
    // The resume reported the run's durable control fact and dispatched
    // nothing, so this sweep does not re-dispatch, does not settle and
    // does not clear the stop. What it DOES do is name the stop and every
    // execution the stop left unconfirmed: the effects are still `pending`
    // or `started` in the ledger, and an execution row that is not
    // `created` may name a task the platform really started — so it stays
    // visible instead of being dropped to make the graph look converged.
    accumulator.recordUnconfirmed(unconfirmedExecutionsOf({
      graphId,
      planRevision: result.state.planRevision,
      unsettledEffects: result.unsettledEffects,
      readExecution: (effect) => this.executions.read(effect),
    }));
    // HAND THE CANCEL INTENTS OVER. The stop is durable before any platform
    // call, and this is the window that replays what a dead process left `pending` — and
    // re-asks what it left `started` and unconfirmed. IT DISPATCHES NOTHING: the run is
    // controlled, the resume above armed nothing, and this call writes cancel effects and
    // asks the platform about the executions they name.
    const deliveries = await this.deliverCancelIntents(graphId);
    accumulator.recordControlDeliveries(graphId, deliveries);
  }

  private async reconcileGraphInFlight(
    graphId: string,
    armed: readonly { readonly nodeId: string; readonly attemptId: string }[],
    accumulator: RecoveryReportAccumulator,
  ): Promise<void> {
    // ── RE-READ THE HOST'S TERMINAL STATE ────────────────────────────────
    // A resume re-establishes the binding for every attempt still in flight, so a
    // completion the platform announces LATER settles. An execution that finished
    // while no process was listening will never announce itself again, so for each
    // in-flight attempt the host can name it asks whether the execution is already
    // over, and a `completed` answer is settled idempotently through the same
    // acceptance core an announced completion uses. An unanswerable question is
    // REPORTED: never resumed-and-fine, never waited on forever, and an execution
    // that ENDED without its outcome is reported, not fabricated into one.
    const settledDuringRecovery = await reconcileRecoveredArmedAttempts(
      graphId,
      armed,
      {
        bindingOf: (attempt) => this.executionBindingOf(attempt),
        observe: (execution) => this.observeExecutionOf(execution),
        fail: (targetGraphId, nodeId, attemptId) =>
          this.failObservedExecution(targetGraphId, nodeId, attemptId),
        settle: (targetGraphId, attemptId) =>
          this.settleFinishedAttempt(targetGraphId, attemptId),
        recorder: accumulator,
      },
    );
    if (settledDuringRecovery) {
      const running = await this.runtimeFor(graphId);
      try {
        const finalStop = running.runtime.state()?.stop;
        if (finalStop !== undefined) {
          accumulator.recordSettledRecoveryStop(graphId, finalStop.reason);
        }
      } finally {
        this.runtimes.release(running);
      }
    }
  }

  /**
   * RE-ESTABLISH OBSERVATION FOR EVERY EXECUTION THE SWEEP IS STILL WAITING ON.
   *
   * The sweep names each confirmed execution whose completion has not arrived in
   * {@link OutcomeHostRecoveryReport.awaitingCompletion}; this call is what
   * CONSUMES that inventory, and it is deliberately the entry's call rather than
   * something the sweep does to itself: a host adapter that re-subscribes owns
   * the platform channel, and the report says what it managed to establish.
   *
   * PER ENTRY, IN ORDER:
   *
   * 1. RE-SUBSCRIBE where the platform supports it — {@link
   *    OutcomeHostOptions.watchCompletion} asks the platform to announce the end
   *    of exactly this execution, and the callback settles the attempt through
   *    the SAME completion bridge an in-process announcement uses (one
   *    acceptance core, one listener mechanism, idempotent by the ledger).
   * 2. OTHERWISE RE-QUERY ON THE SAME RECOVERY WINDOW: the platform is asked
   *    once more whether the execution has ended, and a `completed` read is
   *    settled here and now, through the same bridge.
   * 3. ANYTHING ELSE IS REPORTED UNWATCHED, with the reason. An execution nobody
   *    can observe after this call is named in the report — the observable block
   *    the plan requires — never quietly forgotten, and the next boot sweep is
   *    the next time anything looks at it.
   *
   * A platform that reports the execution `failed` is reported, not settled:
   * see {@link HostExecutionObservation}.
   */
  async retainAwaitingCompletions(
    awaiting: readonly OutcomeHostAwaitingCompletion[],
    options: OutcomeHostWatchOptions = {},
  ): Promise<OutcomeHostWatchReport> {
    this.assertOpen();
    const watched: string[] = [];
    const settled: string[] = [];
    const unwatched: OutcomeHostUnwatchedExecution[] = [];
    for (const entry of awaiting) {
      if (this.watchFor(entry, options)) {
        watched.push(entry.graphId + ":" + entry.attemptId + ":" + entry.executionId);
        continue;
      }
      const execution: HostExecutionIdentity = Object.freeze({
        executionId: entry.executionId,
        ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
      });
      const observation = this.observeExecutionOf(execution);
      if (observation.kind === "completed") {
        // THE SAME ONE ENTRY THE SWEEP USES. A terminal read that is
        // not the plan's pinned completion still settles the outcome the
        // WORKER'S OWN LAST TURN declared, instead of stranding the attempt; a
        // reading that yielded nothing is reported exactly as the sweep reports
        // it, with the entry's own reason.
        const report = await this.settleFinishedAttempt(entry.graphId, entry.attemptId);
        settled.push(
          entry.graphId +
          ":" +
          entry.attemptId +
          ":" +
          (report.kind === "settled" ? describeFinishedAttempt(report) : report.kind),
        );
        // A settlement that STANDS — fresh or already recorded — moves the state
        // the entry's own views render, so the refresh is reported for both.
        if (report.kind === "settled" || report.kind === "already-settled") {
          options.onSettled?.(entry.graphId, entry.attemptId);
        }
        continue;
      }
      unwatched.push(
        Object.freeze({
          graphId: entry.graphId,
          attemptId: entry.attemptId,
          executionId: entry.executionId,
          reason: describeUnwatched(entry, observation),
        }),
      );
    }
    if (unwatched.length > 0) {
      logEvent("watch.unwatched-executions", {
        watched: watched.length,
        settled: settled.length,
        unwatched: unwatched.length,
        unwatchedExecutions: unwatched.map(
          (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.reason,
        ),
      });
    }
    return Object.freeze({
      watched: Object.freeze(watched),
      settled: Object.freeze(settled),
      unwatched: Object.freeze(unwatched),
    });
  }

  /**
   * DELIVER THIS RUN'S TRUSTED STOPPING INTENTS TO THE PLATFORM.
   *
   * TOTAL beyond assertOpen: each stage's failure becomes a structured blocked
   * report (or a blocked note carried alongside the entries already delivered),
   * never a rejection that loses established entries or aborts recovery.
   */
  async deliverCancelIntents(
    graphId: string,
    options: OutcomeCancelDeliveryOptions = {},
    visited: Set<string> = new Set(),
  ): Promise<OutcomeCancelDeliveryReport> {
    this.assertOpen();
    const report = await this.cancel.deliverCancelIntents(graphId, options, visited);
    // A DELIVERY MAY ESTABLISH THE TERMINAL FACT (a replayed confirmation, or
    // a platform answer that a later observation proves ended) without its own
    // transaction having closed every abandoned effect; finalize closes what
    // has evidence and writes nothing for what does not.
    await this.finalizeStoppedAttempts(graphId);
    return report;
  }

  private async reclaimChildrenForGraph(graphId: string): Promise<void> {
    if (this.closed) return;
    await this.cancel.reclaimChildrenForGraph(graphId);
  }

  /**
   * Ask the platform to announce the end of one awaited execution, or say it
   * cannot.
   *
   * A port that THROWS has not established anything: the failure is reported as
   * unwatched by the caller (the caller's own observation read then supplies the
   * reason), and no settlement is faked.
   */
  private watchFor(
    entry: OutcomeHostAwaitingCompletion,
    options: OutcomeHostWatchOptions,
  ): boolean {
    const watch = this.watchCompletion;
    if (watch === undefined) return false;
    try {
      return (
        watch(entry, () => {
          void this.settleWatchedCompletion(entry, options);
        }) === "watching"
      );
    } catch (error) {
      withLogScope({ graphId: entry.graphId, attemptId: entry.attemptId }, () =>
        logEvent("watch.port-threw", {
          executionId: entry.executionId,
          failure: describeWatchFailure(error),
        }),
      );
      return false;
    }
  }

  /**
   * Settle the attempt whose execution the platform announced as ended.
   *
   * AN ANNOUNCEMENT IS NOT AN OUTCOME. The callback says the platform's
   * execution is over; it does not say the execution reached the outcome its
   * plan authorized — a failed, cancelled or timed-out run ends too. The host
   * therefore VERIFIES the announcement against its own four-way observation of
   * that execution and settles only a `completed` read. Every other end is
   * reported here as an unsettled attempt (and again on the next recovery
   * window), exactly as the sweep's own branches report it; settling the
   * announcement itself would fabricate an outcome a crashed run never
   * produced.
   *
   * THE ONE COMPLETION PATH. This is the bridge an in-process announcement
   * already feeds, so the settlement is authenticated, idempotent and
   * credential-free exactly like every other observed completion; a second
   * announcement replays the receipt. A refusal is reported, never swallowed.
   */
  private async settleWatchedCompletion(
    entry: OutcomeHostAwaitingCompletion,
    options: OutcomeHostWatchOptions,
  ): Promise<void> {
    try {
      const execution: HostExecutionIdentity = Object.freeze({
        executionId: entry.executionId,
        ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
      });
      const observation = this.observeExecutionOf(execution);
      if (observation.kind === "failed") {
        await this.failObservedExecution(entry.graphId, entry.nodeId, entry.attemptId);
        options.onSettled?.(entry.graphId, entry.attemptId);
        return;
      }
      if (observation.kind !== "completed") {
        withLogScope({ graphId: entry.graphId, attemptId: entry.attemptId }, () =>
          logEvent("watch.announcement-unconfirmed", {
            executionId: entry.executionId,
            refusalCode: "completion-unsettled",
            observation: observation.kind,
            reason: observation.kind === "unknown" ? observation.reason : undefined,
          }),
        );
        return;
      }
      // THE SAME ONE ENTRY THE SWEEP USES: the announcement is
      // verified against the host's own read (above) and the attempt is then
      // settled by the plan's pinned completion, or by the outcome the worker's
      // own last turn declared, or reported unsettled with both answers named.
      const report = await this.settleFinishedAttempt(entry.graphId, entry.attemptId);
      if (report.kind === "settled" || report.kind === "already-settled") {
        options.onSettled?.(entry.graphId, entry.attemptId);
      }
      withLogScope({ graphId: entry.graphId, attemptId: entry.attemptId }, () =>
        logEvent("watch.announcement-settled", {
          executionId: entry.executionId,
          kind: report.kind,
          detail:
            report.kind === "settled"
              ? describeFinishedAttempt(report)
              : report.kind === "unsettled"
                ? report.reason
                : report.submissionId,
        }),
      );
    } catch (error) {
      withLogScope({ graphId: entry.graphId, attemptId: entry.attemptId }, () =>
        logEvent("watch.settlement-threw", {
          executionId: entry.executionId,
          failure: describeWatchFailure(error),
        }),
      );
    }
  }

  /**
   * The execution the PLATFORM names for one attempt, or `undefined`.
   *
   * Asked through the host's own dispatch adapter, which joins the local
   * registry with the platform port and caches the platform's answer. This
   * is what lets an attempt whose durable row never got the confirmation be
   * observed, named in `awaitingCompletion` and authenticated for a completion
   * — the SAME execution the platform created, never a second one.
   */
  private platformNamedExecutionOf(
    graphId: string,
    attemptId: string,
  ): HostExecutionIdentity | undefined {
    const key = dispatchEffectKeyOf(graphId, attemptId);
    const answer = this.dispatchAdapter.lookup(key);
    return answer.kind === "created" ? answer.execution : undefined;
  }

  /** Record a trusted failure for an attempt whose observed execution failed. */
  async failObservedExecution(graphId: string, nodeId: string, attemptId: string): Promise<GraphControlResult | undefined> {
    this.assertOpen();
    const execution = this.executionBindingOf({ graphId, attemptId });
    if (execution === undefined) return undefined;
    const observation = this.observeExecutionOf(execution);
    if (observation.kind !== "failed") return undefined;
    const store = this.sharedStore ?? GraphStore.openFile(this.storeRoot);
    try {
      const result = applyGraphControl(store, {
        graphId, nodeId, attemptId, command: "failure", reason: observation.reason,
        principal: { sessionId: "host-execution:" + execution.executionId },
        hostFailure: execution, at: this.clock(),
      });
      if (result.kind === "applied") this.releaseAttemptResources(graphId, nodeId, attemptId);
      await this.deliverCancelIntents(graphId);
      // THE FAILED OBSERVATION IS TERMINAL, whether the node-scoped failure was
      // applied or refused (a run-wide stop already decided the attempt): close
      // the abandoned effects it proves ended.
      await this.finalizeStoppedAttempts(graphId);
      return result;
    } finally { if (store !== this.sharedStore) store.close(); }
  }

  /**
   * Record the PLATFORM's measured usage for attempts that already ran.
   *
   * THE HOST IS WHERE A BILL ARRIVES. The runtime's `recordUsage` is the
   * accounting path — it writes no receipt, no accepted event and no control
   * decision — and this method is the host-facing door to it: a platform
   * adapter that learns what an attempt actually consumed calls this with the
   * amounts IT measured. Nothing here reads a worker's submission, so a
   * submitted payload can never forge usage or move a ceiling.
   *
   * DELAYED FEEDBACK IS THE POINT. A report that arrives after the attempt
   * settled still reconciles its reservation and, when the amount exceeds the
   * declared ceiling, the run's report shows the ACTUAL overrun — the host never
   * reports "nothing was overspent" on the platform's behalf.
   *
   * TOTAL: a graph this host cannot open is answered with the runtime's own
   * refusal shape, never thrown; the durable rows the next window reads are
   * unchanged.
   */
  async recordBudgetUsage(
    graphId: string,
    report: OutcomeBudgetUsageReport,
  ): Promise<OutcomeBudgetUsageOutcome> {
    this.assertOpen();
    let running: RunningGraphRuntime | undefined;
    try {
      running = await this.runtimeFor(graphId);
      try {
        return running.runtime.recordUsage(report);
      } finally {
        this.runtimes.release(running);
      }
    } catch (error) {
      return Object.freeze({
        kind: "refused" as const,
        refusals: Object.freeze([
          Object.freeze({
            code: "unreadable-state" as const,
            message:
              "outcome-host: graph " +
              JSON.stringify(graphId) +
              " could not be opened to record a usage report (" +
              describeWatchFailure(error) +
              ") — nothing was recorded",
          }),
        ]),
      });
    }
  }

  /**
   * The run's budget state, as the durable rows and the plan answer it — the
   * host-facing read of the query/report surface.
   *
   * A READ: it writes nothing, and an overrun it reports is the arithmetic of
   * recorded amounts against declared ceilings. A graph this host cannot open
   * is answered with the runtime's own refusal shape, never thrown.
   */
  async budgetReportOf(graphId: string, runId?: string): Promise<OutcomeBudgetReading> {
    this.assertOpen();
    let running: RunningGraphRuntime | undefined;
    try {
      running = await this.runtimeFor(graphId);
      try {
        return running.runtime.budgetReport(runId);
      } finally {
        this.runtimes.release(running);
      }
    } catch (error) {
      return Object.freeze({
        kind: "refused" as const,
        refusal: Object.freeze({
          code: "unreadable-state" as const,
          message:
            "outcome-host: graph " +
            JSON.stringify(graphId) +
            " could not be opened to read its budget state (" +
            describeWatchFailure(error) +
            ")",
        }),
      });
    }
  }

  /**
   * Bind a tool face to this host's invocation attribution: every call puts the
   * host's attribution of THAT invocation in effect for the call's duration and
   * clears it after.
   */
  bindTools<Tools extends Record<string, CanonicalToolDef>>(
    tools: Tools,
    getEffectiveAgent?: (sessionID?: string) => string,
  ): Tools {
    return bindOutcomeToolInvocation(tools, {
      holder: this.holder,
      workerSession: this.workerSessions,
      // THE WORKER BOUNDARY: the face grants a dispatched worker exactly
      // its delivery channel and refuses the rest before the tool body runs.
      // Installed unconditionally — a host with no workerSessionOf can never
      // bind a worker, so the boundary is inert rather than absent.
      workerBoundary: {
        granted: WORKER_GRANTED_GRAPH_TOOLS,
        principalOf: (sessionId: string) => this.workerPrincipalOf(sessionId),
        declaredToolsOf: (principal: OutcomeWorkerPrincipal) =>
          this.workerDeclaredToolsOf(principal),
        presentationOf: (principal: OutcomeWorkerPrincipal) => this.workerToolPresentationOf(principal),
        inheritedToolsOf: (principal: OutcomeWorkerPrincipal) => this.workerToolGrantOf(principal).inheritedTools,
        delegationToolsOf: (principal: OutcomeWorkerPrincipal) => this.workerToolGrantOf(principal).delegationTools,
        ownsGraph: (sessionId: string, graphId: string) => this.originOf(graphId)?.sessionId === sessionId,
      },
      ...(getEffectiveAgent === undefined ? {} : { getEffectiveAgent }),
    });
  }

  /**
   * Drop the per-attempt resources a settlement leaves behind.
   *
   * Called by the shipped host wiring after an accepted settlement, including
   * one committed by the submission ingress. Idempotent.
   */
  releaseSettledAttempt(graphId: string, nodeId: string, attemptId: string): void {
    this.releaseAttemptResources(graphId, nodeId, attemptId);
  }

  /**
   * Close the effects of attempts a trusted stopping command abandoned, once
   * the host has a terminal fact proving the external execution is over.
   *
   * TERMINAL EVIDENCE IS REQUIRED — a `done` cancel effect (the platform
   * confirmed the cancellation) OR an execution observation of `failed` /
   * `completed`. Without evidence NOTHING is written and the unsettled effects
   * stay visible: a `requested` or `unsupported` cancel is never rounded into
   * termination. With evidence the attempt's dispatch effect (and an
   * unconfirmed cancel effect) is closed `failed` and its budget reservation
   * released, in one transaction; no accepted event, receipt or accepted
   * result is ever written, and the node stays `cancelled`.
   *
   * TOTAL AND IDEMPOTENT: an unreadable graph or a failed transaction is
   * logged and never thrown, and a repeated call rewrites nothing (terminal
   * effects are refused, not rewound).
   */
  async finalizeStoppedAttempts(graphId: string): Promise<void> {
    if (this.closed) return;
    let running: RunningGraphRuntime;
    try {
      running = await this.runtimeFor(graphId);
    } catch (error) {
      log.warn("outcome-host: graph could not be opened to finalize stopped attempts", {
        graphId,
        failure: errorText(error),
      });
      return;
    }
    try {
      const ledger = running.ledger;
      const runs = ledger.runs;
      if (runs === undefined) return;
      const runId = runs.readRun(graphId)?.runId;
      const stopping = runs
        .controlDecisions(graphId, runId)
        .filter((decision) => STOPPING_CONTROL_COMMANDS.includes(decision.command));
      if (stopping.length === 0) return;
      const accepted = new Set(
        ledger.acceptedEvents(graphId).map((event) => event.attemptId),
      );
      const pendingAttempts = new Set(
        ledger.pendingEffects(graphId, runId).map((effect) => effect.attemptId),
      );
      const confirmed = new Set(ledger.confirmedCancelAttempts(graphId, runId));
      const toClose: AbandonedAttemptEffectsInput[] = [];
      const seen = new Set<string>();
      for (const decision of stopping) {
        const { attemptId, nodeId } = decision;
        if (seen.has(attemptId) || accepted.has(attemptId) || !pendingAttempts.has(attemptId)) {
          continue;
        }
        seen.add(attemptId);
        let terminal = confirmed.has(attemptId);
        if (!terminal) {
          let execution: HostExecutionIdentity | undefined;
          try {
            execution = this.executionBindingOf({ graphId, attemptId });
          } catch {
            execution = undefined;
          }
          if (execution !== undefined) {
            try {
              const observation = this.observeExecutionOf(execution);
              terminal = observation.kind === "failed" || observation.kind === "completed";
            } catch {
              terminal = false;
            }
          }
        }
        if (!terminal) continue;
        toClose.push(Object.freeze({
          graphId,
          runId: decision.runId,
          nodeId,
          attemptId,
          at: this.clock(),
        }));
      }
      if (toClose.length === 0) return;
      ledger.runInTransaction((tx) => {
        for (const input of toClose) closeStoppedAttemptEffects(tx, input);
      });
    } catch (error) {
      log.warn("outcome-host: finalizing stopped attempt effects failed", {
        graphId,
        failure: errorText(error),
      });
    } finally {
      this.runtimes.release(running);
    }
  }

  /**
   * Release every attempt that a durable trusted control command has ended
   * (failure/timeout/cancel/budget-stop) or superseded (retry).
   *
   * Called after an applied `graph_control`; total and idempotent — an
   * unreadable graph simply has no process resources left to release.
   */
  async releaseControlTerminatedAttempts(graphId: string): Promise<void> {
    if (this.closed) return;
    let running: RunningGraphRuntime;
    try {
      running = await this.runtimeFor(graphId);
    } catch {
      return;
    }
    try {
      let decisions: readonly ControlDecisionRecord[] = [];
      try {
        decisions = running.ledger.runs?.controlDecisions(graphId) ?? [];
      } catch {
        return;
      }
      for (const decision of decisions) {
        if (
          decision.command === "approval-request" ||
          decision.command === "approve" ||
          decision.command === "reject"
        ) {
          continue;
        }
        this.releaseAttemptResources(graphId, decision.nodeId, decision.attemptId);
      }
    } finally {
      this.runtimes.release(running);
    }
  }

  private releaseAttemptResources(graphId: string, nodeId: string, attemptId: string): void {
    if (this.closed) return;
    try {
      this.vault.forget({ graphId, nodeId, attemptId });
    } catch (error) {
      withLogScope({ graphId, nodeId, attemptId }, () =>
        log.warn("outcome-host: dropping a settled credential failed", {
          failure: errorText(error),
        }),
      );
    }
    if (this.durability === "file") {
      const bridge = this.bridges.get(graphId);
      if (bridge !== undefined) {
        bridge.forget({ graphId, attemptId });
        if (bridge.bound === 0) this.bridges.delete(graphId);
      }
    }
    this.dispatchAdapter.forget(dispatchEffectKeyOf(graphId, attemptId));
  }

  /**
   * Record the host execution the platform confirmed for one effect.
   *
   * The platform adapter calls this as soon as it learns the platform's own
   * execution/task id, which is what turns the registry row from `creating`
   * (result unknown) into `created` (a host fact). A host that never calls it
   * leaves the effect `unknown` — reported as unsettled, never re-dispatched.
   */
  confirmExecution(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): boolean {
    const confirmed = this.executions.confirm(effect, execution);
    // The platform just named the execution, so the child session the worker
    // runs in is the host's own fact from here on: the same derivation the
    // submission ingress judges a call by, recorded once for the tool boundary.
    if (confirmed) this.workers.rememberPrincipal(effect, execution);
    return confirmed;
  }

  /**
   * Report a delivery that failed asynchronously: whether an execution was
   * created is UNKNOWN, so this host's claim is KEPT.
   *
   * An asynchronous rejection, a callback that never arrives and a timeout
   * prove nothing about a request the platform may already have received. The
   * proof-less release is therefore deliberate: the row stays `creating`, the
   * failure is recorded on it as an `unproven-failure` refusal, and every later
   * lookup answers `unknown` — a recovery reports the effect as unresolved and
   * refuses a blind second create. Only a PROVEN not-created (a synchronous
   * delivery refusal, or the platform's own execution query answering
   * `absent`) releases the create right.
   */
  reportDeliveryFailure(effect: OutcomeDispatchEffectKey, reason: string): void {
    this.executions.release(effect, this.executions.ownerId);
    withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
      logEvent("dispatch.delivery-unproven", {
        reason,
      }),
    );
  }

  /** Release every open ledger handle. The host is inert afterwards. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const failures: Array<{ capability: string; failure: string }> = [];
    const closeCapability = (capability: string, close: () => void) => {
      try {
        close();
      } catch (error) {
        failures.push({ capability, failure: errorText(error) });
      }
    };
    closeCapability("runtimes", () => this.runtimes.close());
    this.bridges.clear();
    closeCapability("dispatch-adapter", () => this.dispatchAdapter.close());
    closeCapability("workers", () => this.workers.close());
    closeCapability("vault", () => this.vault.close());
    closeCapability("execution-index", () => this.executions.close());
    closeCapability("invocation-origins", () => this.origins.close());
    closeCapability("shared-store", () => this.sharedStore?.close());
    if (failures.length > 0) {
      log.warn("outcome-host: one or more capabilities failed to close", {
        failures: failures.map(({ capability, failure }) => capability + ": " + failure).join("; "),
      });
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Record the declaring invocation a graph's dispatches belong to.
   *
   * A call that names no session records nothing: "no origin" is a fact about
   * this host's knowledge, and a placeholder would turn it into a false
   * attribution. A later call that DOES name a session replaces the record —
   * the newer invocation is the one actually running the graph.
   */
  private rememberOrigin(
    graphId: string,
    invocation: OutcomeHostInvocation,
  ): void {
    const sessionId = invocation.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const existing = this.origins.get(graphId);
    if (existing !== undefined && existing.sessionId !== sessionId) return;
    this.origins.record(
      graphId,
      invocation.agent === undefined || invocation.agent.length === 0
        ? { sessionId }
        : { sessionId, agent: invocation.agent },
    );
  }

  /** The platform invocation this graph's dispatches run under, if known. */
  private originOf(graphId: string): HostDispatchInvocation | undefined {
    const origin = this.origins.get(graphId);
    if (origin === undefined) return undefined;
    return Object.freeze({
      sessionId: origin.sessionId,
      ...(origin.agent === undefined ? {} : { agent: origin.agent }),
    });
  }

  /** The same origin as the host-identity shape, or `undefined` when unreadable. */
  private originIdentityOf(graphId: string) {
    const origin = this.origins.get(graphId);
    if (origin === undefined) return undefined;
    return hostInvocationIdentity(origin.sessionId, origin.agent);
  }

  /**
   * The confirmed execution binding for one attempt: the host's durable row,
   * or the platform's answer for the same stable effect id when a
   * `pending`/`creating` row never received the confirmation. Only state
   * `created` is a host execution; the platform's reading is cached per process
   * and never written back over the fenced row.
   */
  private executionBindingOf(attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }): HostExecutionIdentity | undefined {
    return this.reads.executionBindingOf(attempt);
  }

  /**
   * What this host bound ONE SESSION as, or `undefined` when it bound nothing.
   *
   * Two sources, both host facts: the sessions this process confirmed and, for
   * a session a PREVIOUS process dispatched, the durable execution rows.
   */
  workerPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    return this.workers.principalOf(sessionId);
  }

  /**
   * Resolve worker presentation and host authorization from verified bindings.
   * Missing or unreadable bindings and definitions provide no inherited tools.
   */
  workerToolGrantOf(principal: OutcomeWorkerPrincipal): OutcomeWorkerToolGrant {
    return this.workers.toolGrantOf(principal);
  }

  workerDeclaredToolsOf(principal: OutcomeWorkerPrincipal): readonly string[] | undefined {
    return this.workers.declaredToolsOf(principal);
  }

  workerToolPresentationOf(principal: OutcomeWorkerPrincipal): WorkerToolPresentation | undefined {
    return this.workers.toolPresentationOf(principal);
  }

  /** The per-graph completion bridge, created on first use. */
  private bridgeFor(graphId: string): HostDispatchCompletionBridge {
    const existing = this.bridges.get(graphId);
    if (existing !== undefined) return existing;
    const bridge = new HostDispatchCompletionBridge({
      runtime: () => this.runtimeFor(graphId).then(({ runtime }) => runtime),
      releaseRuntime: (runtime) => this.runtimes.release(runtime),
      onAttemptSettled: (binding) =>
        this.releaseAttemptResources(binding.graphId, binding.nodeId, binding.attemptId),
      credentials: this.vault,
      clock: this.clock,
      // THE DURABLE HALF OF THE BINDING. This process's map holds
      // what IT delivered; the store holds what the HOST delivered, before and
      // after a restart.
      bindings: {
        resolve: (attempt: HostCompletionAttempt) => this.durableBindingOf(attempt),
      },
      // THE HOST'S OWN EXECUTION RECORD: the fact a completion is
      // authenticated against when no bearer value survives the restart.
      executions: {
        executionFor: (attempt: HostCompletionAttempt) =>
          this.executionBindingOf(attempt),
      },
    });
    this.bridges.set(graphId, bridge);
    return bridge;
  }

  private runtimeFor(graphId: string): Promise<RunningGraphRuntime> {
    return this.runtimes.get(graphId);
  }

  /**
   * The sweep's inventory: every graph id the workspace's store holds an
   * immutable DEFINITION for, plus why there is none when the store itself was
   * refused.
   *
   * The definition row is what makes a graph declared, so the store
   * is the sweep's own listing. A store the FORMAT GATE refuses must not read as
   * "no graphs exist": the audit and the status surface report that workspace as
   * blocked, and a sweep that answered "nothing to do" would be the third
   * surface disagreeing. Only a store that does not exist yet (or a workspace
   * with no definitions) is an empty sweep.
   */
  private declaredGraphInventory(): {
    readonly graphIds: readonly string[];
    readonly blocked?: string;
  } {
    return declaredGraphInventoryOf(this.storeRoot);
  }

  private durableBindingOf(
    attempt: HostCompletionAttempt,
  ): HostAttemptBinding | undefined {
    return this.reads.durableBindingOf(attempt);
  }

  private observeExecutionOf(execution: HostExecutionIdentity): HostExecutionObservation {
    return this.reads.observeExecutionOf(execution);
  }

  recordExecutionObservation(graphId: string, attemptId: string): HostExecutionObservation {
    this.assertOpen();
    const execution = this.executionBindingOf({ graphId, attemptId });
    return execution === undefined
      ? { kind: "unknown", reason: "Execution is not confirmed" }
      : this.observeExecutionOf(execution);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("outcome-host: this host has been closed");
    }
  }
}
