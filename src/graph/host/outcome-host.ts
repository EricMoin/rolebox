import { HostGraphRuntimes, type RunningGraphRuntime } from "./graph-runtimes.ts";
import { declaredNodeTools, declaredNodeToolPresentation } from "../compiler/plan.ts";
import type { WorkerToolPresentation } from "../domain/worker-tools.ts";
import {
  WORKER_DELEGATION_GRAPH_TOOLS,
  WORKER_GRANTED_GRAPH_TOOLS,
  bindOutcomeToolInvocation,
  reportControlContinuation,
} from "./tool-binding.ts";
import type { GraphToolName, OutcomeWorkerPrincipal, OutcomeWorkerToolGrant } from "./tool-binding.ts";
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
  decodeStoredDefinition,
  describeStoreVerdict,
  readStoredDefinition,
  readStoredRunStateOf,
  type StoredDeclaredGraph,
  type StoredRunStateReading,
} from "../persistence/declared-record.ts";
import { loadGraphStoreSync } from "../store/load.ts";
import {
  CHILD_RECLAIM_CONTROL_COMMANDS,
  classifyChildGraphLifecycle,
  isAttemptActiveInLedger,
  parentAttemptInactiveRefusal,
} from "./attempt-lifecycle.ts";
import { SqliteAcceptanceLedger } from "../ledger/sqlite-ledger.ts";
import type { OutcomeCancelDeliveryReport } from "./cancel-types.ts";
export type { OutcomeCancelDeliveryEntry, OutcomeCancelDeliveryReport } from "./cancel-types.ts";
import {
  type AcceptedEventRecord,
  type ControlDecisionRecord,
  type PendingEffectRecord,
  type RunReexecutionRecord,
} from "../ledger/types.ts";
import {
  OutcomeGraphRuntime,
  type AttemptCredentialReissueFence,
  type HostCompletionAuthority,
  type OutcomeBudgetReading,
  type OutcomeBudgetUsageOutcome,
  type OutcomeBudgetUsageReport,
  type OutcomeHostDerivedSettlementResult,
  type OutcomeResumeResult,
  type OutcomeStartGuardOptions,
} from "../outcome/runtime.ts";
import type {
  CredentialIsolationCapability,
  CredentialStoreIdentity,
} from "../outcome/credential-isolation.ts";
import type {
  HostIdentityCapability,
  HostWorkerAttemptRef,
  HostWorkerBinding,
  HostWorkerIdentityCapability,
} from "../outcome/host-identity.ts";
import {
  validatorKeyText,
} from "../outcome/validators.ts";
import type {
  HostAttemptBinding,
  HostDispatchInvocation,
} from "./dispatch-host.ts";
import type {
  OutcomeDispatchEffectKey, OutcomeDispatchTarget, OutcomeExecutionProbe,
  OutcomeExecutionQuery
} from "../outcome/dispatch-effects.ts";
import type { OutcomeExecutionCancellation } from "../outcome/cancel.ts";
import {
  dispatchEffectIdOf,
  dispatchEffectKeyOf,
} from "../outcome/dispatch-effects.ts";
import { readDispatchRequest } from "../outcome/runtime-readings.ts";
import { HostOutcomeDispatch } from "./dispatch-host.ts";
import type { InputDeliveryLocation } from "./input-view.ts";
import {
  HostExecutionIndex,
  type HostExecutionIdentity,
} from "./execution-index.ts";
import { HostCredentialVault } from "./credential-vault.ts";
import { HostInvocationOrigins } from "./invocation-origins.ts";
import { APPROVAL_DEADLINE_REASON, GraphStore } from "../store/graph-store.ts";
import { readStoreDirectory } from "../store/format.ts";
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
  unconfirmedExecutionsOf,
} from "./outcome-host-recovery.ts";
import {
  blockedCancelDeliveryReport,
  cancelTargetDecisionsOf,
  completedCancelDeliveryReport,
  deliverPreparedCancels,
  emptyCancelDeliveryReport,
  prepareCancelDeliveries,
} from "./outcome-host-cancel.ts";

import type {
  HostCredentialReading,
  HostCompletionWatchPort,
  HostDerivedOutcomePort,
  HostExecutionObservation,
  HostExecutionObservationPort,
  HostFinishedAttemptReport,
  OutcomeCancelDeliveryOptions,
  OutcomeHostAwaitingCompletion,
  OutcomeHostDurability,
  OutcomeHostExpiredApproval,
  OutcomeHostInvocation,
  OutcomeHostOptions,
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
} from "./outcome-host-types.ts";

import {
  describeUnwatched,
  unfinishedAttempt,
  boundNodeIdOf,
  describeCompletionMiss,
  readDerivedOutcome,
  describeFinishedAttempt,
  describeWatchFailure,
} from "./outcome-host-diagnostics.ts";

interface WorkerGraphBindings {
  readonly dispatch: ReadonlyMap<string, OutcomeDispatchTarget>;
  recorded?: StoredRunStateReading;
  recordedNodes?: ReadonlyMap<string, string | undefined>;
}

interface WorkerReadSnapshot {
  readonly revision: string;
  principals?: ReadonlyMap<string, OutcomeWorkerPrincipal>;
  readonly definitions: Map<string, StoredDeclaredGraph | undefined>;
  readonly bindings: Map<string, WorkerGraphBindings>;
  readonly grants: Map<string, BoundWorkerTools | undefined>;
}

interface BoundWorkerTools {
  readonly agent: string;
  readonly grant: OutcomeWorkerToolGrant;
}

const BASELINE_WORKER_GRANT: OutcomeWorkerToolGrant = Object.freeze({ inheritedTools: Object.freeze([]) });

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
  private readonly workspaceDir: string;
  private readonly storeRoot: string;
  /** Where the run path materializes each consumer's input files (D7). */
  private readonly inputDelivery: InputDeliveryLocation;
  private readonly clock: () => number;
  private readonly vault: HostCredentialVault;
  /**
   * The reading {@link credentials} publishes. Built once, scoped per call.
   */
  private readonly credentialReading: HostCredentialReading;
  private readonly executions: HostExecutionIndex;
  /**
   * The create-right fence a credential re-issue runs under (plan §3.3).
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
  /**
   * The sessions this host bound as the worker of a dispatched attempt, kept for
   * the process lifetime (A21 / plan §3.3).
   *
   * WHY AN INDEX AT ALL. The worker binding answers "what was attempt X
   * dispatched AS"; the worker-tool boundary asks the REVERSE question — "is
   * this session a dispatched worker?" — because that is the only subject a
   * tool call carries. A session enters on the host fact that mints it
   * ({@link OutcomeHost.confirmExecution}, when the platform names the
   * execution) and stays: a settled attempt's worker is still a worker, and
   * nothing legitimate it can do needs the declarer's tools. Sessions this
   * process did not confirm are still covered — the durable row is read on
   * demand ({@link OutcomeHost.dispatchedWorkerPrincipalOf}).
   */
  private readonly workerPrincipals = new Map<string, OutcomeWorkerPrincipal>();
  private workerReadStore: GraphStore | undefined;
  private workerReadSnapshot: WorkerReadSnapshot | undefined;
  private readonly declareInvocationIdentity: boolean;
  /** The platform's child-session derivation, when the host declared one. */
  private readonly workerSessionOf:
    | ((execution: HostExecutionIdentity) => string | undefined)
    | undefined;
  private readonly dispatchAdapter: HostOutcomeDispatch;
  private readonly workerTaskToolsOf: OutcomeHostOptions["workerTaskToolsOf"];
  private readonly workerDelegationPolicy: OutcomeHostOptions["workerDelegationToolsOf"];
  private readonly presentationPolicy: OutcomeHostOptions["workerToolPresentationOf"];
  private readonly defaultWorkerToolPresentation: WorkerToolPresentation | undefined;
  /** The platform port the boot sweep observes a confirmed execution through. */
  private readonly observeExecution: HostExecutionObservationPort | undefined;
  /**
   * The platform's reading of a finished execution's OWN LAST TURN (DEFECT 2).
   * Absent means this host cannot read a worker's turn at all, and the derived
   * channel reports that instead of inventing an outcome.
   */
  private readonly derivedOutcomeOf: HostDerivedOutcomePort | undefined;
  /** The platform's dispatch-effect query port, for the run path's own asks. */
  private readonly query: OutcomeExecutionQuery | undefined;
  /** Where a restarted host re-subscribes to an execution it still awaits (F4). */
  private readonly watchCompletion: HostCompletionWatchPort | undefined;
  /** The platform's cancel surface, when this host has one (P3 cancel). */
  private readonly cancelExecution: OutcomeExecutionCancellation | undefined;
  /**
   * What substantiates a host completion fact this host holds no bearer for
   * (P2 item 7): the host's OWN confirmed execution record. Bound methods, so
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
    this.workspaceDir = options.workspaceDir;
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
    this.credentialReading = createCredentialReading(
      this.vault,
      (identity) => this.credentialIsCallersToRead(identity),
    );
    this.workerSessionOf = options.workerSessionOf;
    this.workerTaskToolsOf = options.workerTaskToolsOf;
    this.workerDelegationPolicy = options.workerDelegationToolsOf;
    this.presentationPolicy = options.workerToolPresentationOf;
    this.defaultWorkerToolPresentation = options.defaultWorkerToolPresentation;
    this.observeExecution = options.observeExecution;
    this.derivedOutcomeOf = options.derivedOutcomeOf;
    this.query = options.query;
    this.watchCompletion = options.watchCompletion;
    this.cancelExecution = options.cancelExecution;
    // The authority is the host's own durable record, read through the SAME
    // accessor the worker binding uses: one source of truth for "which
    // execution did this attempt get", never a second copy.
    this.completionAuthority = createCompletionAuthority(
      (attempt) => this.executionBindingOf(attempt),
    );
    this.workerCapability = hostWorkerIdentityCapability("host:worker-identity", {
      current: () => this.holder.current(),
      currentSession: () => this.workerSessions.currentSession(),
      bindingFor: (attempt) => this.workerBindingOf(attempt),
    });
    this.declareInvocationIdentity = options.declareInvocationIdentity ?? true;
    this.dispatchAdapter = new HostOutcomeDispatch(createDispatchOptions({
      options,
      executions: this.executions,
      inputDelivery: this.inputDelivery,
      holder: this.holder,
      hostWorkerTools: (invocation, agent, presentation, principal) =>
        this.hostWorkerTools(invocation, agent, presentation, principal),
      originOf: (graphId) => this.originOf(graphId),
      bridgeFor: (graphId) => this.bridgeFor(graphId),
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

  /** The protected credential store, injected as the runtime's D7 capability. */
  get credentialIsolation(): CredentialIsolationCapability {
    return this.vault.capability();
  }

  /** The host's invocation attribution, injected as the runtime's D9 capability. */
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
   * deliberately NOT the capability the runtime's D9 check consumes — that one
   * is {@link hostIdentity}, and the two are distinct shapes so a host cannot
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
      const previous = this.holder.current();
      if (dispatchIdentity !== undefined) this.holder.set(dispatchIdentity);
      try {
        // The settlement's own acceptance transaction wrote the run state to the
        // store, and the query paths read it from there: there is no second
        // durable record left to refresh.
        return await bridge.complete({ graphId, attemptId });
      } finally {
        if (previous === undefined) {
          this.holder.clear();
        } else {
          this.holder.set(previous);
        }
      }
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
   * THE ONE ENTRY FOR "THE EXECUTION ENDED" (DEFECT 2).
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
   * THE ATTRIBUTION IS THE ATTEMPT'S OWN (D9). When this host declares the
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
    if (this.declareInvocationIdentity) {
      const dispatchIdentity =
        this.bridgeFor(graphId).bindingFor({ graphId, attemptId })?.dispatchIdentity ??
        this.originIdentityOf(graphId);
      const previous = this.holder.current();
      if (dispatchIdentity !== undefined) this.holder.set(dispatchIdentity);
      try {
        return await this.settleFinishedAttemptUnder(graphId, attemptId);
      } finally {
        if (previous === undefined) {
          this.holder.clear();
        } else {
          this.holder.set(previous);
        }
      }
    }
    // WORKER MODE: the attempts carry no recorded identity and the D9 check is
    // inert, so nothing is entered and nothing is fabricated for it.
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
    // (1) THE GRAPH MUST OPEN. An unopenable graph is a REPORT, not a throw.
    let running: RunningGraphRuntime;
    try {
      running = await this.runtimeFor(graphId);
    } catch (error) {
      return unfinishedAttempt(attemptId, {
        reason:
          "outcome-host: graph " +
          JSON.stringify(graphId) +
          " could not be opened, so the finished attempt " +
          JSON.stringify(attemptId) +
          " was not settled (" +
          errorText(error) +
          ") — nothing was written and no outcome was fabricated",
      });
    }
    const runtime = running.runtime;
    const ledger = running.ledger;
    try {
    // (2) ALREADY SETTLED, and it WRITES NOTHING. The ledger's own accepted
    // event is the record of a committed settlement, so a repeated announcement
    // (or a second sweep over the same window) answers with the settlement that
    // stands instead of settling a second time.
    let accepted: AcceptedEventRecord | undefined;
    try {
      accepted = ledger
        .acceptedEvents(graphId)
        .find((event) => event.attemptId === attemptId);
    } catch (error) {
      return unfinishedAttempt(attemptId, {
        reason:
          "outcome-host: the accepted events of graph " +
          JSON.stringify(graphId) +
          " could not be read (" +
          errorText(error) +
          "), so whether attempt " +
          JSON.stringify(attemptId) +
          " already settled could not be established — nothing was written",
      });
    }
    if (accepted !== undefined) {
      return Object.freeze({
        kind: "already-settled" as const,
        attemptId,
        submissionId: accepted.submissionId,
      });
    }
    // (3) THE PLAN'S OWN CHANNEL — the pinned authorization the completion
    // bridge has always settled through, and the reason it is asked FIRST: a
    // natural-completion node has exactly ONE authorized outcome and this entry
    // must not let the worker's last turn pick another.
    const completion = await this.complete(graphId, attemptId);
    if (completion.kind === "settled" && completion.settlement.kind === "accepted") {
      return Object.freeze({
        kind: "settled" as const,
        attemptId,
        nodeId: completion.nodeId,
        channel: "completion" as const,
        settlement: completion.settlement,
      });
    }
    // (4) THE DERIVED CHANNEL: the outcome the WORKER'S OWN LAST TURN declared.
    let execution: HostExecutionIdentity | undefined;
    try {
      execution = this.executionBindingOf({ graphId, attemptId });
    } catch (error) {
      return unfinishedAttempt(attemptId, {
        nodeId: boundNodeIdOf(completion),
        reason:
          "outcome-host: the plan's own completion channel did not settle attempt " +
          JSON.stringify(attemptId) +
          " (" +
          describeCompletionMiss(completion) +
          "), and the host's execution record for it could not be read (" +
          errorText(error) +
          "), so no confirmed execution could authenticate the worker's own last turn — nothing was written",
      });
    }
    if (execution === undefined) {
      return unfinishedAttempt(attemptId, {
        nodeId: boundNodeIdOf(completion),
        reason:
          "outcome-host: the plan's own completion channel did not settle attempt " +
          JSON.stringify(attemptId) +
          " (" +
          describeCompletionMiss(completion) +
          "), and this host holds no CONFIRMED host execution for it, so the worker's own last turn has no execution source to authenticate against — a delivery observation alone is not an outcome and nothing was written",
      });
    }
    const reader = this.derivedOutcomeOf;
    if (reader === undefined) {
      return unfinishedAttempt(attemptId, {
        nodeId: boundNodeIdOf(completion),
        reason:
          "outcome-host: the plan's own completion channel did not settle attempt " +
          JSON.stringify(attemptId) +
          " (" +
          describeCompletionMiss(completion) +
          "), and this host installs no last-turn reading port (OutcomeHostOptions.derivedOutcomeOf), so the outcome the worker's own last turn may have declared cannot be read — nothing was written",
      });
    }
    const derived = readDerivedOutcome(reader, execution);
    if (derived.kind !== "declared") {
      return unfinishedAttempt(attemptId, {
        nodeId: boundNodeIdOf(completion),
        reason:
          "outcome-host: the plan's own completion channel did not settle attempt " +
          JSON.stringify(attemptId) +
          " (" +
          describeCompletionMiss(completion) +
          "), and the platform's reading of the own last turn of execution " +
          JSON.stringify(execution.executionId) +
          " is " +
          derived.kind.toUpperCase() +
          ": " +
          derived.reason +
          " — the attempt stays unsettled and is reported rather than settled on a guess",
      });
    }
    const nodeId = this.bridgeFor(graphId).bindingFor({ graphId, attemptId })?.nodeId;
    if (nodeId === undefined) {
      return unfinishedAttempt(attemptId, {
        reason:
          "outcome-host: the own last turn of execution " +
          JSON.stringify(execution.executionId) +
          " declares outcome " +
          JSON.stringify(derived.outcomeId) +
          ", but neither this process nor the host's durable record names the NODE attempt " +
          JSON.stringify(attemptId) +
          " executes, so the declaration cannot be attributed to a node of the plan — nothing was written",
      });
    }
    let settlement: OutcomeHostDerivedSettlementResult;
    try {
      settlement = runtime.settleHostDerivedCompletion(
        Object.freeze({
          nodeId,
          attemptId,
          executionId: execution.executionId,
          outcomeId: derived.outcomeId,
          ...(derived.data === undefined ? {} : { data: derived.data }),
          ...(derived.evidenceRefs === undefined
            ? {}
            : { evidenceRefs: derived.evidenceRefs }),
          derivation: derived.derivation,
        }),
        this.clock(),
      );
    } catch (error) {
      return unfinishedAttempt(attemptId, {
        nodeId,
        reason:
          "outcome-host: the host-derived settlement of the outcome " +
          JSON.stringify(derived.outcomeId) +
          " the worker's own last turn declared for node " +
          JSON.stringify(nodeId) +
          " attempt " +
          JSON.stringify(attemptId) +
          " threw (" +
          errorText(error) +
          ") — nothing was written and the attempt stays unsettled",
      });
    }
    if (settlement.kind === "accepted") {
      this.releaseAttemptResources(graphId, nodeId, attemptId);
      return Object.freeze({
        kind: "settled" as const,
        attemptId,
        nodeId,
        channel: "derived" as const,
        settlement: settlement.completion,
      });
    }
    if (settlement.kind === "refused") {
      return unfinishedAttempt(attemptId, {
        nodeId,
        reason:
          "outcome-host: the host-derived settlement of the outcome " +
          JSON.stringify(derived.outcomeId) +
          " the worker's own last turn declared for node " +
          JSON.stringify(nodeId) +
          " attempt " +
          JSON.stringify(attemptId) +
          " was REFUSED by the runtime before anything was written",
        refusals: settlement.refusals,
      });
    }
    // REJECTED and NOT-COMMITTED ARE NOT SETTLEMENTS. A rejection means a
    // declared acceptance gate did not pass, so there is no accepted event and
    // the attempt stays open for the worker's own submission; `not-committed`
    // means another submission's settlement stands instead. Neither may be
    // reported as settled, and neither wrote an accepted event for this
    // delivery.
    return unfinishedAttempt(attemptId, {
      nodeId,
      reason:
        settlement.kind === "rejected"
          ? "outcome-host: the outcome " +
          JSON.stringify(derived.outcomeId) +
          " the worker's own last turn declared for node " +
          JSON.stringify(nodeId) +
          " attempt " +
          JSON.stringify(attemptId) +
          " was REJECTED by the node's declared acceptance gates [" +
          settlement.decision.requirements
            .filter((entry) => entry.outcome.kind !== "pass")
            .map((entry) => validatorKeyText(entry.requirement))
            .join(",") +
          "], so no accepted event was written and the attempt stays open"
          : "outcome-host: the host-derived settlement of the outcome " +
          JSON.stringify(derived.outcomeId) +
          " the worker's own last turn declared for node " +
          JSON.stringify(nodeId) +
          " attempt " +
          JSON.stringify(attemptId) +
          " was NOT COMMITTED (" +
          settlement.verdict +
          "): the settlement that stands is another one and this delivery wrote no accepted event",
    });
    } finally {
      this.runtimes.release(running);
    }
  }

  /**
   * Give ONE declared graph its first execution, or continue it from the state
   * its ledger already holds.
   *
   * This is deliberately the runtime's own `resume`: a graph with no ledger
   * state is STARTED from the saved plan, a graph with one is continued, and
   * nothing is ever started twice for the same plan revision. The invocation is
   * put in effect for the synchronous dispatch window, so an attempt this call
   * arms records the declaring invocation's identity (D9) — and it is RECORDED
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
        ? this.parentWorkerPrincipalOf(invocation.sessionId)
        : undefined;
    if (parentPrincipal !== undefined) {
      const earlyRefusal = this.checkParentAttemptForGraphStart(graphId, parentPrincipal);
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
      this.setInvocation(invocation);
      try {
        // A PENDING RE-EXECUTION ORDER IS HONOURED HERE (P3 item 2). The order is a
        // durable trusted decision — a run-scoped retry recorded it — and it is
        // consumed exactly once, inside the transaction that mints the successor
        // run. Every continuation entry reaches this method (the graph-control
        // follow-up, the boot sweep, a restart), so an order survives the process
        // that decided it instead of being a command nothing would finish.
        if (this.pendingReexecutionOf(graphId, ledger) !== undefined) {
          return this.reexecuteDeclaredGraph(graphId, runtime, ledger, startGuard);
        }
        return runtime.resume(this.clock(), startGuard);
      } finally {
        this.holder.clear();
      }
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
   * a resume uses (P3 item 2).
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
   * CONTINUE A GRAPH AFTER AN APPLIED CONTROL COMMAND (P3 item 2).
   *
   * The follow-up the `graph_control` wrapper calls once the trusted command is
   * durable: for a retry that means the run the command just armed (a node-scoped
   * retry's pending effect) or the NEW run it ordered (a run-scoped retry). It
   * goes through {@link startDeclaredGraph} with the graph's RECORDED origin, so
   * the attempts it arms are dispatched under the same invocation as every other
   * dispatch of that graph.
   *
   * TOTAL: a graph this host cannot open or continue is REPORTED to the host's
   * log, never thrown — the durable facts (the decision, the order, the effect)
   * remain for the next window, and a thrown error here would make an applied
   * command look refused. It never changes a tool result: the control answer is
   * already the service's verdict.
   */
  async continueAfterControl(graphId: string): Promise<void> {
    this.assertOpen();
    const origin = this.origins.get(graphId);
    try {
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
   * expired (P3 item 3).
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
  ): readonly OutcomeHostExpiredApproval[] {
    this.assertOpen();
    if (!Number.isSafeInteger(at) || at < 0) return Object.freeze([]);
    // MEMORY DURABILITY SHARES THE HOST'S OWN STORE; file durability opens the
    // workspace's one store, and only when it really is one.
    let store: GraphStore;
    let owned = false;
    if (this.sharedStore !== undefined) {
      store = this.sharedStore;
    } else {
      const reading = readStoreDirectory(this.storeRoot);
      if (reading.kind !== "store" || reading.empty) return Object.freeze([]);
      try {
        store = GraphStore.openFile(this.storeRoot);
      } catch {
        // A store this build cannot open is the INVENTORY's refusal to report
        // (it names the problem); this sweep has nothing it may write.
        return Object.freeze([]);
      }
      owned = true;
    }
    try {
      const inventory = this.declaredGraphInventory();
      if (inventory.blocked !== undefined) return Object.freeze([]);
      const expired: OutcomeHostExpiredApproval[] = [];
      for (const graphId of inventory.graphIds) {
        for (const row of store.approvals.expireDueApprovals(
          graphId,
          at,
          APPROVAL_DEADLINE_REASON,
        )) {
          expired.push(
            Object.freeze({
              graphId,
              nodeId: row.nodeId,
              attemptId: row.attemptId,
              expiresAt: row.expiresAt,
            }),
          );
        }
      }
      return Object.freeze(expired);
    } finally {
      if (owned) store.close();
    }
  }

  /**
   * The boot sweep: every graph whose DEFINITION the workspace's store holds gets
   * the same first-execution/resume treatment as {@link startDeclaredGraph}, one
   * graph at a time. The definition row is the sweep's whole inventory — the
   * retired per-graph v2 container is never listed, never read and never
   * rewritten here, so an existing one cannot be resumed or started by a boot
   * (plan §3.6). A graph this host cannot open is reported, never rewritten; the
   * sweep never throws.
   */
  async recoverDeclaredGraphs(): Promise<OutcomeHostRecoveryReport> {
    this.assertOpen();
    // THE APPROVAL DEADLINES ARE DRIVEN BEFORE ANY GRAPH IS TOUCHED (P3 item 3).
    // A request whose deadline passed while this process was not running is a
    // decision that can no longer be taken, and the boot is the window that
    // records it — one row at a time, reported below, never inferred from a
    // silence. The sweep is idempotent and a request that is not due is
    // untouched, so a boot that finds nothing to do writes nothing.
    const expiredApprovals = this.sweepApprovalDeadlines();
    const expiredReports = expiredApprovals.map(
      (entry) => entry.graphId + ":" + entry.nodeId + ":" + entry.attemptId,
    );
    const inventory = this.declaredGraphInventory();
    const accumulator = createRecoveryReportAccumulator();
    for (const graphId of inventory.graphIds) {
      await new Promise<void>(resolve => setImmediate(resolve));
      try {
        // The invocation this graph was declared under, when this host knows it
        // (in memory, or from its own record after a restart): a resumed graph
        // re-arms its pending effects, and the platform can only start them
        // under a parent. No recorded origin dispatches under none, and the
        // refusal that follows is reported — not guessed away.
        const origin = this.origins.get(graphId);
        const result = await this.startDeclaredGraph(graphId, origin ?? {});
        if (!accumulator.recordGraphResult(graphId, result) || result.kind === "refused") continue;
        // A VISITED GRAPH STILL OWES ITS PER-EFFECT FACTS. Every effect the
        // resume would not launch and every row that contradicted the host is
        // carried into the report (and the log below), so "resumed" never hides
        // work that is still pending.
        if (result.kind === "resumed" && result.control !== undefined) {
          accumulator.recordControlled(graphId, result.control.command);
          // ── A RUN A TRUSTED CONTROL COMMAND STOPPED (P3 item 1) ───────────
          //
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
          // HAND THE CANCEL INTENTS OVER (P3 cancel). The stop is durable before any platform
          // call, and this is the window that replays what a dead process left `pending` — and
          // re-asks what it left `started` and unconfirmed. IT DISPATCHES NOTHING: the run is
          // controlled, the resume above armed nothing, and this call writes cancel effects and
          // asks the platform about the executions they name.
          const deliveries = await this.deliverCancelIntents(graphId);
          accumulator.recordControlDeliveries(graphId, deliveries);
        } else if (result.kind === "resumed" && this.workerSessionOf !== undefined) {
          // Even when the parent run itself is still executing (e.g., an attempt-scoped
          // failure, timeout, or retry), reclaim any child graphs owned by ended/superseded
          // attempts whose cascade was interrupted before restart.
          await this.reclaimChildrenForGraph(graphId);
        }
        // ── RE-READ THE HOST'S TERMINAL STATE (P2 item 6) ─────────────────
        //
        // A resume re-establishes the binding for every attempt still in
        // flight, so a completion the platform announces LATER settles. An
        // execution that finished while no process was listening will never
        // announce itself again, so for each in-flight attempt the host can
        // name (its own confirmed record, or the platform's answer for the same
        // stable effect id — F2) it asks whether the execution is already over,
        // and a `completed` answer is settled idempotently through the same
        // acceptance core an announced completion uses. An unanswerable
        // question is REPORTED: never resumed-and-fine, never waited on
        // forever, and an execution that ENDED without its outcome is reported,
        // not fabricated into one.
        const settledDuringRecovery = await reconcileRecoveredArmedAttempts(
          graphId,
          result.armed,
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
      } catch (err) {
        accumulator.recordGraphFailure(graphId, err);
      }
    }
    if (inventory.blocked !== undefined) {
      logEvent("sweep.store-blocked", { reason: inventory.blocked });
    }
    const sweep = accumulator.sweepLog();
    if (sweep !== undefined) logEvent(sweep.event, sweep.fields);
    return accumulator.report(expiredReports, inventory.blocked);
  }

  /**
   * RE-ESTABLISH OBSERVATION FOR EVERY EXECUTION THE SWEEP IS STILL WAITING ON
   * (F4, P2 item 6).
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
        // THE SAME ONE ENTRY THE SWEEP USES (DEFECT 2). A terminal read that is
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
   * DELIVER THIS RUN'S TRUSTED STOPPING INTENTS TO THE PLATFORM (P3 cancel, P3 budget-stop).
 */
  async deliverCancelIntents(
    graphId: string,
    options: OutcomeCancelDeliveryOptions = {},
    visited: Set<string> = new Set(),
  ): Promise<OutcomeCancelDeliveryReport> {
    this.assertOpen();
    visited.add(graphId);
    const at = options.at ?? this.clock();
    let running: RunningGraphRuntime;
    try {
      running = await this.runtimeFor(graphId);
    } catch (error) {
      return blockedCancelDeliveryReport(graphId, error);
    }
    const ledger = running.ledger;
    try {
      let decisions;
      try {
        decisions = cancelTargetDecisionsOf(ledger, graphId);
      } catch (error) {
        return blockedCancelDeliveryReport(graphId, error);
      }
      const { runId, targets, childReclaimDecisions } = decisions;
      if (targets.length === 0) {
        if (childReclaimDecisions.length > 0) {
          await this.cascadeCancelForAttempts(
            graphId,
            childReclaimDecisions.map(decision => ({
              execution: this.executionBindingOf({ graphId, attemptId: decision.attemptId }),
              reason: decision.reason,
            })),
            options,
            visited,
          );
        }
        return emptyCancelDeliveryReport(graphId, runId);
      }
      const prepared = prepareCancelDeliveries({
        ledger,
        graphId,
        at,
        port: this.cancelExecution,
        targets,
        executionOf: (attemptId) => this.executionBindingOf({ graphId, attemptId }),
      });
      const entries = await deliverPreparedCancels({
        ledger,
        graphId,
        prepared,
        originOf: (targetGraphId) => this.originOf(targetGraphId),
      });
      await this.cascadeCancelForAttempts(
        graphId,
        childReclaimDecisions.map(decision => ({
          execution: this.executionBindingOf({ graphId, attemptId: decision.attemptId }),
          reason: decision.reason,
        })),
        options,
        visited,
      );
      return completedCancelDeliveryReport(graphId, runId, entries);
    } finally {
      this.runtimes.release(running);
    }
  }

  private async reclaimChildrenForGraph(graphId: string): Promise<void> {
    if (this.closed || !this.workerSessionOf) return;
    let running: RunningGraphRuntime;
    try {
      running = await this.runtimeFor(graphId);
    } catch {
      return;
    }
    const ledger = running.ledger;
    try {
    let decisions: readonly ControlDecisionRecord[];
    try {
      const runId = ledger.runs.readRun(graphId)?.runId;
      decisions = ledger.runs
        .controlDecisions(graphId)
        .filter(
          (decision) =>
            CHILD_RECLAIM_CONTROL_COMMANDS.includes(decision.command) &&
            (runId === undefined || decision.runId === runId),
        );
    } catch {
      return;
    }
    if (decisions.length === 0) return;
    await this.cascadeCancelForAttempts(
      graphId,
      decisions.map(decision => ({
        execution: this.executionBindingOf({ graphId, attemptId: decision.attemptId }),
        reason: decision.reason,
      })),
      {},
      new Set([graphId]),
    );
    } finally {
      this.runtimes.release(running);
    }
  }

  /**
   * Cascade a parent attempt termination/supersession down to any child graphs
   * declared by that attempt's confirmed worker session, recursively.
   *
   * - `unstarted` / `complete` child graphs are skipped (preserving completed work).
   * - `stopped` child graphs are NOT re-cancelled in the ledger, but DO re-enter
   *   `deliverCancelIntents` so unconfirmed platform cancel effects (e.g. a prior
   *   `requested` reply or crash) are retried and grandchildren are still traversed.
   * - `executing` child graphs receive a durable `cancel` control command followed
   *   by cancel-intent delivery.
   */
  private async cascadeCancelForAttempts(
    parentGraphId: string,
    attempts: readonly { readonly execution?: HostExecutionIdentity; readonly reason: string }[],
    options: OutcomeCancelDeliveryOptions,
    visited: Set<string>,
  ): Promise<void> {
    if (!this.workerSessionOf || attempts.length === 0) return;
    const at = options.at ?? this.clock();
    const store = this.sharedStore ?? GraphStore.openFile(this.storeRoot);
    const cascaded: string[] = [];
    try {
      for (const { execution, reason } of attempts) {
        if (!execution) continue;
        const workerSessionId = this.workerSessionOf(execution);
        if (!workerSessionId) continue;
        for (const childGraphId of this.origins.graphIds()) {
          if (visited.has(childGraphId)) continue;
          if (this.originOf(childGraphId)?.sessionId !== workerSessionId) continue;
          visited.add(childGraphId);
          try {
            const lifecycle = classifyChildGraphLifecycle(store, childGraphId);
            if (lifecycle === "unstarted" || lifecycle === "complete" || lifecycle === "unreadable") {
              continue;
            }
            if (lifecycle === "stopped") {
              cascaded.push(childGraphId);
              continue;
            }
            const applied = applyGraphControl(store, {
              graphId: childGraphId,
              command: "cancel",
              principal: { sessionId: workerSessionId },
              reason: `Parent graph ${parentGraphId} stopped: ${reason}`,
              at,
            });
            if (applied.kind === "applied" || classifyChildGraphLifecycle(store, childGraphId) === "stopped") {
              cascaded.push(childGraphId);
            }
          } catch (error) {
            log.warn("outcome-host: cascade cancel of child graph failed", {
              parentGraphId,
              childGraphId,
              error: errorText(error),
            });
          }
        }
      }
    } finally {
      if (store !== this.sharedStore) store.close();
    }
    for (const childGraphId of cascaded) {
      try {
        await this.releaseControlTerminatedAttempts(childGraphId);
        await this.deliverCancelIntents(childGraphId, options, visited);
      } catch (error) {
        log.warn("outcome-host: cascade cancel delivery for child graph failed", {
          parentGraphId,
          childGraphId,
          error: errorText(error),
        });
      }
    }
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
   * announcement itself would fabricate the §3.4 outcome a crashed run never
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
      // THE SAME ONE ENTRY THE SWEEP USES (DEFECT 2): the announcement is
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
   * registry with the platform port and caches the platform's answer (F2). This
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
      return result;
    } finally { if (store !== this.sharedStore) store.close(); }
  }

  /**
   * Record the PLATFORM's measured usage for attempts that already ran (P3 item 3).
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
   * The run's budget state, as the durable rows and the plan answer it (P3
   * item 3) — the host-facing read of the query/report surface.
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
   * clears it after (D9).
   */
  bindTools<Tools extends Record<string, CanonicalToolDef>>(
    tools: Tools,
    getEffectiveAgent?: (sessionID?: string) => string,
  ): Tools {
    return bindOutcomeToolInvocation(tools, {
      holder: this.holder,
      workerSession: this.workerSessions,
      // THE WORKER BOUNDARY (A21): the face grants a dispatched worker exactly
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
    if (confirmed) this.rememberWorkerPrincipal(effect, execution);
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
    this.runtimes.close();
    this.bridges.clear();
    this.dispatchAdapter.close();
    this.releaseWorkerReadStore();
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

  /** The same origin as the D9 identity shape, or `undefined` when unreadable. */
  private originIdentityOf(graphId: string) {
    const origin = this.origins.get(graphId);
    if (origin === undefined) return undefined;
    return hostInvocationIdentity(origin.sessionId, origin.agent);
  }

  /**
   * The CONFIRMED execution of one attempt: the host's durable record, or the
   * execution the PLATFORM names for the same stable effect id (F2).
   *
   * A row is a host execution when the platform confirmed it — state `created`
   * carries the platform's real id, and the store's own CHECK makes "created
   * without an id" unrepresentable. A `pending`/`creating` row is NOT that
   * record: this host never saw the confirmation. It is not proof that no
   * execution exists, though, and reading it as such is exactly the W4 strand —
   * so the platform's own query port is asked the same stable question, and its
   * answer (a READING, cached per process, never a rewrite of the fenced row) is
   * the attempt's execution. A completion settled against a guess is still
   * impossible: the only two sources are the fenced durable row and the
   * platform's own named answer, and the completion envelope must name the SAME
   * execution.
   */
  private executionBindingOf(attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }): HostExecutionIdentity | undefined {
    const key = dispatchEffectKeyOf(attempt.graphId, attempt.attemptId);
    const row = this.executions.read(key);
    if (row !== undefined && row.attemptId === attempt.attemptId) {
      if (row.state === "created") return row.execution;
    }
    // THE PLATFORM'S OWN NAME, WHEN THE ROW NEVER GOT THE CONFIRMATION (F2).
    // The durable row is the host's record of what IT created, and a row that is
    // still `creating` because the confirmation was lost does not stop the
    // platform from having created the execution. Asking the platform's query
    // port — the SAME stable question, the same answer any process gets — is
    // what lets the W4 window's attempt be observed, named and authenticated
    // instead of stranded. It is a READING of the platform's fact, never a
    // rewrite of the fenced row, and it is what the sweep and the worker binding
    // both read.
    return this.platformNamedExecutionOf(attempt.graphId, attempt.attemptId);
  }

  /**
   * What this host confirmed it dispatched one attempt AS — the binding a
   * worker submission is checked against.
   *
   * THE TWO FACTS AND WHERE THEY COME FROM. The real execution/task id is the
   * durable record's own; the child session is derived from it by the
   * platform-specific {@link OutcomeHostOptions.workerSessionOf}, which the
   * shipped entries supply (dsh publishes the child session as the run id, Pi
   * returns the dispatch task's session). Neither is supplied by the caller of
   * a tool: a submission can present a credential, never its own binding.
   *
   * `undefined` means "not bound" — no confirmed execution, or a platform that
   * cannot name the session it created — and the ingress refuses rather than
   * falling back to a session-only or credential-only check.
   */
  private workerBindingOf(attempt: HostWorkerAttemptRef): HostWorkerBinding | undefined {
    const execution = this.executionBindingOf(attempt);
    if (execution === undefined) return undefined;
    const workerSessionId = this.workerSessionOf?.(execution);
    if (workerSessionId === undefined || workerSessionId.length === 0) return undefined;
    return Object.freeze({
      graphId: attempt.graphId,
      nodeId: attempt.nodeId,
      attemptId: attempt.attemptId,
      executionId: execution.executionId,
      ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
      workerSessionId,
    });
  }

  /**
   * Record one session as the worker of an attempt, from a host fact.
   *
   * A platform that cannot name the child session ({@link
   * OutcomeHostOptions.workerSessionOf} omitted, or this execution unreadable to
   * it) records nothing: the boundary must never refuse a session the host did
   * not actually bind, and an unidentifiable worker is a platform gap reported
   * in the evidence rather than a guessed denial.
   */
  private rememberWorkerPrincipal(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): void {
    const workerSessionId = this.workerSessionOf?.(execution);
    if (workerSessionId === undefined || workerSessionId.length === 0) return;
    this.workerPrincipals.set(
      workerSessionId,
      Object.freeze({
        graphId: effect.graphId,
        attemptId: effect.attemptId,
        executionId: execution.executionId,
        workerSessionId,
      }),
    );
  }

  /**
   * What this host bound ONE SESSION as, or `undefined` when it bound nothing.
   *
   * Two sources, both host facts: the sessions this process confirmed
   * (remembered for the process lifetime) and, for a session a PREVIOUS process
   * dispatched, the durable execution rows of the graphs' still-unsettled
   * effects. The durable read is the reason a restarted host still refuses a
   * worker that is still running — not a path check and not a caller-supplied
   * value, but the same execution row the completion path authenticates
   * against.
   */
  workerPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const remembered = this.workerPrincipals.get(sessionId);
    if (remembered !== undefined) return remembered;
    return this.dispatchedWorkerPrincipalOf(sessionId);
  }

  /**
   * Whether ONE credential identity is the CALLER's to read.
   *
   * THE RULE IS THE HOST'S OWN BINDING, NEVER THE IDENTITY THE CALLER NAMES.
   * When the operation in flight belongs to a session this host bound as the
   * worker of a dispatched attempt, that worker owns exactly the attempt it was
   * dispatched for: every other identity is answered as if no record existed, so
   * a tool a worker calls can no longer obtain a settlement capability for an
   * attempt it does not own. A session this host bound as NO worker's (the
   * declaring principal, a host report, an out-of-invocation read) is
   * unaffected: what it minted stays readable, and the reads that never had a
   * caller identity (restart recovery, diagnostics) keep working.
   *
   * FAIL-OPEN ON AN UNREADABLE BINDING, DELIBERATELY: `workerPrincipalOf`
   * already answers `undefined` for a session it cannot substantiate — a store
   * it cannot read binds nobody — and turning an unreadable store into "nothing
   * is readable" would break the very diagnostics that report it. The narrowing
   * withholds a credential from a caller the host POSITIVELY bound elsewhere,
   * which is the only case it can decide.
   */
  private credentialIsCallersToRead(identity: CredentialStoreIdentity): boolean {
    const sessionId = this.workerSessions.currentSession();
    if (sessionId === undefined) return true;
    const principal = this.workerPrincipalOf(sessionId);
    if (principal === undefined) return true;
    return (
      (principal.graphId === identity.graphId && principal.attemptId === identity.attemptId) ||
      this.originOf(identity.graphId)?.sessionId === sessionId
    );
  }

  /**
   * Resolve worker presentation and host authorization from verified bindings.
   * Missing or unreadable bindings and definitions provide no inherited task tools.
   */
  workerToolGrantOf(principal: OutcomeWorkerPrincipal): OutcomeWorkerToolGrant {
    const binding = this.nodeToolGrantOf(principal);
    if (!binding) return BASELINE_WORKER_GRANT;
    const { agent, grant } = binding;
    if (!this.workerTaskToolsOf && !this.presentationPolicy && !this.workerDelegationPolicy) return grant;
    try {
      const origin = this.originOf(principal.graphId);
      // A lost origin cannot substantiate a preset override or a legacy code broker.
      if (!origin && this.presentationPolicy) return BASELINE_WORKER_GRANT;
      const tools = this.hostWorkerTools(origin, agent, grant.toolPresentation, principal);
      return Object.freeze({ ...grant, ...tools });
    } catch { return BASELINE_WORKER_GRANT; }
  }

  private hostWorkerTools(
    invocation: HostDispatchInvocation | undefined,
    workerAgent: string,
    declared?: WorkerToolPresentation,
    principal?: OutcomeWorkerPrincipal,
  ) {
    const inheritedTools = this.inheritedTaskTools(invocation, workerAgent);
    const delegationTools = this.resolvedDelegationTools(invocation, workerAgent, principal);
    const preset = invocation && this.presentationPolicy?.(invocation, workerAgent, inheritedTools);
    const toolPresentation = preset ?? declared ?? this.defaultWorkerToolPresentation;
    return {
      ...(inheritedTools === undefined ? {} : { inheritedTools }),
      ...(delegationTools === undefined ? {} : { delegationTools }),
      ...(toolPresentation === undefined ? {} : { toolPresentation }),
    };
  }

  private resolvedDelegationTools(
    invocation: HostDispatchInvocation | undefined,
    workerAgent: string,
    principal?: OutcomeWorkerPrincipal,
  ): readonly GraphToolName[] | undefined {
    if (!this.workerDelegationPolicy) return undefined;
    if (!invocation || (principal !== undefined && !this.isWorkerAttemptActive(principal))) {
      return Object.freeze([]);
    }
    try {
      const tools = this.workerDelegationPolicy(invocation, workerAgent);
      if (!Array.isArray(tools) || tools.length === 0) return Object.freeze([]);
      const allowed = [...new Set(tools.filter(name => WORKER_DELEGATION_GRAPH_TOOLS.includes(name)))];
      return Object.freeze(allowed);
    } catch {
      return Object.freeze([]);
    }
  }

  /**
   * Resolve a session's confirmed worker principal using the in-memory map or
   * the writable store without opening a retained read-only `workerReadStore`.
   */
  private parentWorkerPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const remembered = this.workerPrincipals.get(sessionId);
    if (remembered !== undefined) return remembered;
    const workerSessionOf = this.workerSessionOf;
    if (workerSessionOf === undefined) return undefined;
    let store: GraphStore | undefined;
    let ownsStore = false;
    try {
      if (this.sharedStore !== undefined) {
        store = this.sharedStore;
      } else {
        store = GraphStore.openFile(this.storeRoot);
        ownsStore = true;
      }
      for (const row of store.readWorkerExecutions()) {
        if (row.state !== "created") continue;
        if (workerSessionOf(row.execution) !== sessionId) continue;
        return Object.freeze({
          graphId: row.graphId,
          attemptId: row.attemptId,
          executionId: row.execution.executionId,
          workerSessionId: sessionId,
        });
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      if (ownsStore && store !== undefined) store.close();
    }
  }

  /**
   * Fast-path pre-await check for `startDeclaredGraph`: refuses starting or
   * re-dispatching a child graph whose parent attempt is already inactive, while
   * allowing already-terminal (`complete` / `stopped`) child graphs without a
   * pending re-execution to resume during recovery so unconfirmed cancels can be
   * replayed without launching new work.
   */
  private checkParentAttemptForGraphStart(
    childGraphId: string,
    parentPrincipal: OutcomeWorkerPrincipal,
  ) {
    let store: GraphStore | undefined;
    let ownsStore = false;
    try {
      if (this.sharedStore !== undefined) {
        store = this.sharedStore;
      } else {
        store = GraphStore.openFile(this.storeRoot);
        ownsStore = true;
      }
      if (isAttemptActiveInLedger(store, parentPrincipal)) return undefined;
      const lifecycle = classifyChildGraphLifecycle(store, childGraphId);
      const run = store.runs.readRun(childGraphId);
      const reexec = run !== undefined ? store.runs.readReexecution(childGraphId, run.runId) : undefined;
      const hasPendingReexec = reexec !== undefined && reexec.successorRunId === undefined;
      if (!hasPendingReexec && (lifecycle === "complete" || lifecycle === "stopped")) {
        return undefined;
      }
      return parentAttemptInactiveRefusal(parentPrincipal, childGraphId);
    } catch {
      return parentAttemptInactiveRefusal(parentPrincipal, childGraphId);
    } finally {
      if (ownsStore && store !== undefined) store.close();
    }
  }

  /**
   * Whether the worker's own attempt in its parent graph is still active and
   * unstopped. Reuses the retained read-only snapshot when on the worker
   * authorization path and reads only the parent graph's current run, control,
   * state row, accepted events, and current-run control decisions.
   */
  private isWorkerAttemptActive(principal: OutcomeWorkerPrincipal): boolean {
    if (this.closed) return false;
    if (this.sharedStore !== undefined) {
      return isAttemptActiveInLedger(this.sharedStore, principal);
    }
    return this.readWorkerSnapshot(store => isAttemptActiveInLedger(store, principal)) === true;
  }

  private inheritedTaskTools(invocation: HostDispatchInvocation | undefined, workerAgent: string): readonly string[] | undefined {
    if (!this.workerTaskToolsOf) return undefined;
    if (!invocation) return Object.freeze([]);
    try {
      const tools = this.workerTaskToolsOf(invocation, workerAgent);
      return Object.freeze(Array.isArray(tools) && tools.every(name => typeof name === "string" && name.length > 0)
        ? [...new Set(tools)] : []);
    } catch { return Object.freeze([]); }
  }

  private nodeToolGrantOf(principal: OutcomeWorkerPrincipal): BoundWorkerTools | undefined {
    if (this.closed) return undefined;
    if (this.sharedStore !== undefined) {
      // Memory bindings have no independently observable commit revision.
      try {
        const binding = this.bridges.get(principal.graphId)?.cachedBindingFor(principal);
        if (binding === undefined) return undefined;
        const reading = readStoredDefinition(this.storeRoot, principal.graphId);
        return reading.kind === "ok"
          ? this.toolGrantOf(reading.declared, binding.nodeId)
          : undefined;
      } catch {
        return undefined;
      }
    }
    return this.readWorkerSnapshot((store, snapshot) => {
      const key = JSON.stringify([principal.graphId, principal.attemptId]);
      if (snapshot.grants.has(key)) return snapshot.grants.get(key);
      const grant = this.readWorkerToolGrant(store, snapshot, principal);
      snapshot.grants.set(key, grant);
      return grant;
    });
  }

  private readWorkerToolGrant(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    principal: OutcomeWorkerPrincipal,
  ): BoundWorkerTools | undefined {
    const declared = this.workerDefinitionOf(store, snapshot, principal.graphId);
    if (declared === undefined) return undefined;
    const local = this.bridges.get(principal.graphId)?.cachedBindingFor(principal);
    let nodeId = local?.nodeId;
    if (nodeId === undefined) {
      const effect = dispatchEffectKeyOf(principal.graphId, principal.attemptId);
      const row = store.readExecution(effect);
      if (row === undefined || row.attemptId !== principal.attemptId) return undefined;
      nodeId = this.workerNodeOf(store, snapshot, declared, effect.effectId, principal.attemptId);
    }
    if (nodeId === undefined) return undefined;
    return this.toolGrantOf(declared, nodeId);
  }

  workerDeclaredToolsOf(principal: OutcomeWorkerPrincipal): readonly string[] | undefined {
    return this.workerToolGrantOf(principal).declaredTools;
  }

  workerToolPresentationOf(principal: OutcomeWorkerPrincipal): WorkerToolPresentation | undefined {
    return this.workerToolGrantOf(principal).toolPresentation;
  }

  private toolGrantOf(declared: StoredDeclaredGraph, nodeId: string): BoundWorkerTools | undefined {
    const node = declared.plan.nodes.find(node => node.id === nodeId);
    if (!node) return undefined;
    const declaredTools = declaredNodeTools(declared.plan, nodeId);
    const toolPresentation = declaredNodeToolPresentation(declared.plan, nodeId) ?? this.defaultWorkerToolPresentation;
    const grant = Object.freeze({
      ...(declaredTools === undefined ? {} : { declaredTools }),
      ...(toolPresentation === undefined ? {} : { toolPresentation }),
    });
    return { agent: node.agent, grant };
  }

  private workerDefinitionOf(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    graphId: string,
  ): StoredDeclaredGraph | undefined {
    if (snapshot.definitions.has(graphId)) return snapshot.definitions.get(graphId);
    const row = store.readDefinition(graphId);
    const reading = row === undefined ? undefined : decodeStoredDefinition(row);
    const declared = reading?.kind === "ok" ? reading.declared : undefined;
    snapshot.definitions.set(graphId, declared);
    return declared;
  }

  private workerNodeOf(
    store: GraphStore,
    snapshot: WorkerReadSnapshot,
    declared: StoredDeclaredGraph,
    effectId: string,
    attemptId: string,
  ): string | undefined {
    let bindings = snapshot.bindings.get(declared.graphId);
    if (bindings === undefined) {
      const dispatch = new Map<string, OutcomeDispatchTarget>();
      for (const effect of store.pendingEffects(declared.graphId)) {
        const reading = readDispatchRequest(effect.payload, {
          graphId: declared.graphId,
          planRevision: declared.plan.planRevision,
        });
        if (reading.kind === "ok") dispatch.set(effect.effectId, reading.target);
      }
      bindings = { dispatch };
      snapshot.bindings.set(declared.graphId, bindings);
    }
    const dispatch = bindings.dispatch.get(effectId);
    if (dispatch?.attemptId === attemptId) return dispatch.nodeId;
    const reading = bindings.recorded ??= readStoredRunStateOf(store, declared);
    if (reading.kind !== "recorded") return this.recordedNodeOf(store, declared, attemptId, reading);
    if (bindings.recordedNodes === undefined) {
      const nodes = new Map<string, string | undefined>();
      for (const node of reading.state.nodes) {
        if (node.attemptId === undefined) continue;
        if (!nodes.has(node.attemptId)) nodes.set(node.attemptId, node.nodeId);
        else if (nodes.get(node.attemptId) !== node.nodeId) nodes.set(node.attemptId, undefined);
      }
      bindings.recordedNodes = nodes;
    }
    return bindings.recordedNodes.get(attemptId);
  }

  private dispatchedWorkerPrincipalOf(sessionId: string): OutcomeWorkerPrincipal | undefined {
    const workerSessionOf = this.workerSessionOf;
    if (workerSessionOf === undefined || this.sharedStore !== undefined) return undefined;
    return this.readWorkerSnapshot((store, snapshot) => {
      if (snapshot.principals === undefined) {
        const principals = new Map<string, OutcomeWorkerPrincipal>();
        for (const row of store.readWorkerExecutions()) {
          if (row.state !== "created") continue;
          const workerSessionId = workerSessionOf(row.execution);
          if (workerSessionId === undefined || workerSessionId.length === 0 || principals.has(workerSessionId)) continue;
          principals.set(workerSessionId, Object.freeze({
            graphId: row.graphId,
            attemptId: row.attemptId,
            executionId: row.execution.executionId,
            workerSessionId,
          }));
        }
        snapshot.principals = principals;
      }
      return snapshot.principals.get(sessionId);
    });
  }

  private readWorkerSnapshot<T>(read: (store: GraphStore, snapshot: WorkerReadSnapshot) => T): T | undefined {
    if (this.closed) return undefined;
    try {
      if (this.workerReadStore === undefined) {
        const loaded = loadGraphStoreSync(this.storeRoot);
        if (loaded.kind !== "valid") return undefined;
        this.workerReadStore = loaded.value;
      }
      const store = this.workerReadStore;
      let selected: WorkerReadSnapshot | undefined;
      const value = store.readOnlySnapshot(revision => {
        selected = this.workerReadSnapshot?.revision === revision ? this.workerReadSnapshot : {
          revision,
          definitions: new Map(),
          bindings: new Map(),
          grants: new Map(),
        };
        return read(store, selected);
      });
      this.workerReadSnapshot = selected;
      return value;
    } catch {
      this.releaseWorkerReadStore();
      return undefined;
    }
  }

  private releaseWorkerReadStore(): void {
    this.workerReadSnapshot = undefined;
    const store = this.workerReadStore;
    this.workerReadStore = undefined;
    store?.close();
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
      // THE DURABLE HALF OF THE BINDING (P2 item 6). This process's map holds
      // what IT delivered; the store holds what the HOST delivered, before and
      // after a restart.
      bindings: {
        resolve: (attempt: HostCompletionAttempt) => this.durableBindingOf(attempt),
      },
      // THE HOST'S OWN EXECUTION RECORD (P2 item 7): the fact a completion is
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
   * The definition row is what makes a graph declared (P1 item 5), so the store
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
    const loaded = loadGraphStoreSync(this.storeRoot);
    if (loaded.kind !== "valid") {
      return Object.freeze({
        graphIds: Object.freeze([]),
        ...(loaded.kind === "absent"
          ? {}
          : { blocked: describeStoreVerdict(loaded) }),
      });
    }
    try {
      return Object.freeze({
        graphIds: Object.freeze([...loaded.value.definitionGraphIds()]),
      });
    } finally {
      loaded.value.close();
    }
  }

  /**
   * The binding of one attempt, read from the host's DURABLE record (P2 item 6).
   *
   * THE DURABLE FACTS, AND NOTHING ELSE. The host's execution row is keyed by
   * the stable effect id derived from the attempt (`dispatch:<attemptId>`) and
   * names the attempt it belongs to; the dispatch EFFECT the run committed
   * carries the node the attempt executes. Both are rows in the workspace's ONE
   * store, so a completion observed after a restart resolves exactly the
   * (graph, node, attempt) binding the delivering process recorded — no attempt
   * id is parsed for structure and no node's current attempt is substituted.
   *
   * `undefined` is the honest answer for every missing half: no row, a row that
   * names another attempt, an effect payload this build cannot read as a
   * dispatch target, or a store that cannot be opened. The caller reports the
   * completion as UNBOUND rather than inventing a binding.
   */
  private durableBindingOf(
    attempt: HostCompletionAttempt,
  ): HostAttemptBinding | undefined {
    // A memory-mode host keeps its bindings in the bridge's own map — that IS
    // its durable record for the process — so there is no file to read.
    const loaded = loadGraphStoreSync(this.storeRoot);
    if (loaded.kind !== "valid") return undefined;
    const store = loaded.value;
    try {
      const effectId = dispatchEffectIdOf(attempt.attemptId);
      const row = store.readExecution({
        graphId: attempt.graphId,
        effectId,
        attemptId: attempt.attemptId,
      });
      if (row === undefined || row.attemptId !== attempt.attemptId) return undefined;
      // THE STORED DEFINITION IS READ ONCE, THROUGH ITS OWN READER, and both
      // halves of the binding are read against it: the dispatch payload must
      // name this graph and this plan revision (F-05), and the recorded run
      // state is decoded by the versioned state codec for the plan it belongs
      // to (F-03). A definition this build cannot read names no binding — the
      // run path cannot run such a graph either — so nothing is guessed from a
      // row whose layout is not the one in hand.
      const definition = store.readDefinition(attempt.graphId);
      if (definition === undefined) return undefined;
      const decoded = decodeStoredDefinition(definition);
      if (decoded.kind !== "ok") return undefined;
      const declared = decoded.declared;
      // THE NODE COMES FROM THE DISPATCH RECORD while the effect is
      // outstanding, and from the recorded RUN STATE once it is terminal: a
      // settled attempt's effect row is DONE and is deliberately not part of
      // the "unsettled work" stream, so a repeated completion observation would
      // otherwise lose a binding it had a moment ago. Both sources are rows in
      // the SAME store, and the runtime re-checks the node/attempt pair against
      // the state it settles, so neither can re-aim a completion.
      const nodeId =
        this.dispatchNodeOf(store, declared, effectId, attempt.attemptId) ??
        this.recordedNodeOf(store, declared, attempt.attemptId);
      if (nodeId === undefined) return undefined;
      return Object.freeze({
        graphId: attempt.graphId,
        nodeId,
        attemptId: attempt.attemptId,
      });
    } catch {
      return undefined;
    } finally {
      store.close();
    }
  }

  /**
   * The node one dispatch effect names, read from its persisted payload THROUGH
   * THE RUNTIME'S OWN TOTAL READER (F-05).
   *
   * The payload is `unknown` — JSON the ledger stored verbatim — so it is not
   * hand-read here: `readDispatchRequest` is the module that owns the dispatch
   * request's shape, and it refuses a payload that names another graph, names
   * another plan revision, carries a `credential` (never persisted on an
   * effect), or is missing any non-empty field. A row the owning reader refuses
   * is not a dispatch target of this graph at all: its `nodeId` never becomes
   * the binding a restarted worker's declared host-tool grant is resolved from.
   * The attempt it names must be the one asked about, or the row is not this
   * attempt's dispatch and answers `undefined`.
   */
  private dispatchNodeOf(
    store: GraphStore,
    declared: StoredDeclaredGraph,
    effectId: string,
    attemptId: string,
  ): string | undefined {
    for (const effect of store.pendingEffects(declared.graphId)) {
      if (effect.effectId !== effectId) continue;
      const reading = readDispatchRequest(effect.payload, {
        graphId: declared.graphId,
        planRevision: declared.plan.planRevision,
      });
      if (reading.kind !== "ok") return undefined;
      return reading.target.attemptId === attemptId ? reading.target.nodeId : undefined;
    }
    return undefined;
  }

  /**
   * The node the recorded RUN STATE attributes one attempt to, read THROUGH THE
   * VERSIONED STATE CODEC (F-03), or an absent answer.
   *
   * The body is `unknown` — JSON the ledger stored verbatim — and its layout is
   * versioned and owned by the state codec, so it is never hand-parsed here:
   * `readStoredRunStateOf` classifies the body version, runs the reader
   * registered for it, and answers with the decoded state or with the codec's
   * own refusal. The binding then only needs the node id a decoded entry
   * carries beside the attempt; nodes are typed state, so an entry that is not
   * one cannot reach this scan.
   *
   * AN UNREADABLE BODY IS REPORTED, NEVER A SILENT MISS: a body this build
   * cannot read is exactly the case a hand-parse used to answer with
   * `undefined`, which made "the host holds no record of this attempt" a false
   * report for every attempt it really created. Nothing here decides whether
   * the attempt settled — the runtime does, against the state it settles — so
   * the report says the record could not be read and the binding stays absent.
   */
  private recordedNodeOf(
    store: GraphStore,
    declared: StoredDeclaredGraph,
    attemptId: string,
    reading: StoredRunStateReading = readStoredRunStateOf(store, declared),
  ): string | undefined {
    if (reading.kind === "unstarted") return undefined;
    if (reading.kind === "unreadable") {
      withLogScope({ graphId: declared.graphId, attemptId }, () =>
        log.warn(
          "the recorded run state could not be read, so this attempt has no recorded node and " +
          "stays unbound instead of being settled at a guessed one",
          { reason: reading.reason },
        ),
      );
      return undefined;
    }
    let found: string | undefined;
    for (const node of reading.state.nodes) {
      if (node.attemptId !== attemptId) continue;
      // TWO NODES ON ONE ATTEMPT IS NOT A BINDING — it is an ambiguity, and an
      // ambiguous answer is reported rather than resolved by list order.
      if (found !== undefined && found !== node.nodeId) return undefined;
      found = node.nodeId;
    }
    return found;
  }

  /**
   * Ask the platform about one CONFIRMED execution, or say why it could not be
   * asked.
   *
   * A THROWING PORT HAS NOT ANSWERED: a port that fails is reported as
   * `unknown` — the same rule the dispatch adapter applies to a throwing
   * execution query — so an unreachable control plane never becomes "it must
   * still be running" and never becomes a fabricated completion. The reason is
   * host-authored text about a QUESTION, and no credential is in scope here:
   * the port receives the host's own confirmed execution id and nothing else.
   */
  private observeExecutionOf(execution: HostExecutionIdentity): HostExecutionObservation {
    let store: GraphStore | undefined;
    try {
      store = this.sharedStore ?? GraphStore.openFile(this.storeRoot);
      const recorded = store.readExecutionObservation(execution.executionId);
      if (recorded !== undefined) return recorded.kind === "completed" ? { kind: "completed" } : { kind: "failed", reason: recorded.reason };
      const observation = this.observeExecution?.(execution) ?? { kind: "unknown" as const, reason: "This host has no execution observation port" };
      if (observation.kind === "completed" || observation.kind === "failed") {
        store.rememberExecutionObservation(execution.executionId, {
          kind: observation.kind, reason: observation.kind === "failed" ? observation.reason : "", observedAt: this.clock(),
        });
      }
      return observation;
    } catch (error) {
      return { kind: "unknown", reason: "Execution observation unavailable: " + errorText(error) };
    } finally { if (store !== this.sharedStore) store?.close(); }
  }

  recordExecutionObservation(graphId: string, attemptId: string): HostExecutionObservation {
    this.assertOpen();
    const execution = this.executionBindingOf({ graphId, attemptId });
    return execution === undefined ? { kind: "unknown", reason: "Execution is not confirmed" } : this.observeExecutionOf(execution);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("outcome-host: this host has been closed");
    }
  }
}
