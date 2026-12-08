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


import { join } from "node:path";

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
import {
  STOPPING_CONTROL_COMMANDS,
  type AcceptedEventRecord,
  type ControlDecisionRecord,
  type PendingEffectRecord,
  type RunReexecutionRecord,
} from "../ledger/types.ts";
import {
  OutcomeGraphRuntime,
  type AttemptCredentialReissueFence,
  type HostCompletionAttemptRef,
  type HostCompletionAuthority,
  type OutcomeBudgetReading,
  type OutcomeBudgetUsageOutcome,
  type OutcomeBudgetUsageReport,
  type OutcomeHostDerivedSettlementResult,
  type OutcomeResumeResult,
  type OutcomeStartGuardOptions,
} from "../outcome/runtime.ts";
import type { HostDerivedSettlement } from "../outcome/host-derived.ts";
import type {
  CredentialIsolationCapability,
  CredentialStoreIdentity,
  DurableCredentialStore,
} from "../outcome/credential-isolation.ts";
import type {
  HostIdentityCapability,
  HostWorkerAttemptRef,
  HostWorkerBinding,
  HostWorkerIdentityCapability,
} from "../outcome/host-identity.ts";
import {
  createValidatorRegistry,
  validatorKeyText,
  type ValidatorRegistry,
} from "../outcome/validators.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";
import type {
  HostAttemptBinding,
  HostDispatchDelivery,
  HostDispatchInvocation,
} from "./dispatch-host.ts";
import type { HostDispatchExecution } from "./execution-index.ts";
import type {
  OutcomeDispatchEffectKey, OutcomeDispatchTarget, OutcomeExecutionProbe,
  OutcomeExecutionQuery
} from "../outcome/dispatch-effects.ts";
import {
  cancelEffectIdOf,
  confirmCancelIntent,
  markCancelRequested,
  recordCancelIntent,
  type OutcomeCancelIntentInput,
  type OutcomeCancelRequestStep,
  type OutcomeExecutionCancelAnswer,
  type OutcomeExecutionCancelProbe,
  type OutcomeExecutionCancellation,
} from "../outcome/cancel.ts";
import {
  dispatchEffectIdOf,
  dispatchEffectKeyOf,
} from "../outcome/dispatch-effects.ts";
import { readDispatchRequest } from "../outcome/runtime-readings.ts";
import type {
  OutcomeEffectDivergence,
  OutcomeRuntimeRefusal,
} from "../outcome/runtime.ts";
import { HostOutcomeDispatch } from "./dispatch-host.ts";
import {
  INPUT_DELIVERY_DIR,
  type InputDeliveryLocation,
} from "./input-view.ts";
import {
  HostExecutionIndex,
  hostExecutionNotCreated,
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
  type HostCompletionSettlement,
} from "./completion-bridge.ts";
import {
  createHostInvocationHolder,
  createHostWorkerSessionHolder,
  hostInvocationIdentity,
  hostWorkerIdentityCapability,
  type HostInvocationHolder,
  type HostWorkerSessionHolder,
} from "./identity.ts";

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

// ── Options and result shapes ───────────────────────────────────────────────

/** How long the host's vault and execution index outlive the process. */
export type OutcomeHostDurability = "file" | "memory";

/**
 * THE CREDENTIAL SURFACE THE HOST PUBLISHES — reading only, and scoped to the
 * identity the CALLER owns.
 *
 * WHY IT IS NOT THE VAULT. {@link OutcomeHost} is handed to the tool face, the
 * completion bridge and (as `readonly host`) to the exported
 * {@link GraphApplication}, so its public type is a capability statement. The
 * whole `HostCredentialVault` includes `mint`/`remember`/`forget`/`close` and
 * the runtime's `{remember, resolve}` store — none of which a diagnostic caller
 * needs — and its `resolve(identity)` answers the bearer for ANY identity the
 * caller names. The host therefore publishes this reading instead: the three
 * reads, and no write, no minting and no store.
 *
 * SCOPED BY THE HOST'S OWN BINDING, NOT BY THE CALLER. While a call is in
 * flight from a session this host bound as a DISPATCHED WORKER
 * ({@link OutcomeHost.workerPrincipalOf}), only the attempt that session is the
 * worker of is readable; every other identity answers
 * `undefined`/`false`/`undefined` exactly as an absent record would. A caller
 * that is not a bound worker — the declaring principal, and every host-internal
 * or out-of-invocation read — is unaffected.
 */
export interface HostCredentialReading {
  /**
   * The credential this host holds for exactly that attempt, or `undefined`.
   * The runtime reports an effect it cannot resolve instead of launching it.
   */
  resolve(identity: CredentialStoreIdentity): string | undefined;
  /** Whether this host holds a credential for exactly that attempt. */
  has(identity: CredentialStoreIdentity): boolean;
  /**
   * What the durable store records for one attempt: `"retained"` (the value is
   * on disk), `"not-retained"` (the attempt is recorded, the value is not), or
   * `undefined` (no record at all). A DIAGNOSTIC — it never returns the value.
   */
  durableRecord(
    identity: CredentialStoreIdentity,
  ): "retained" | "not-retained" | undefined;
}

/** Inputs to {@link OutcomeHost.open}. */
export interface OutcomeHostOptions {
  /**
   * The workspace whose `.rolebox/state` store holds the declared graphs'
   * persisted plans. Also the default artifact root.
   */
  readonly workspaceDir: string;
  /**
   * The HOST-owned root the vault, the execution index and the acceptance
   * ledger live under. Deliberately NOT the workspace by default — see
   * `credential-vault.ts` for the boundary this root can and cannot give.
   */
  readonly storeRoot: string;
  /** How the platform starts one attempt. See `dispatch-host.ts`. */
  readonly deliver: HostDispatchDelivery;
  /** Resolve task tools for the compiled worker role in the declaring host invocation. */
  readonly workerTaskToolsOf?: (invocation: HostDispatchInvocation, workerAgent: string) => readonly string[] | undefined;
  /** Resolve graph delegation tools for workers whose role owns private direct subagents. */
  readonly workerDelegationToolsOf?: (
    invocation: HostDispatchInvocation,
    workerAgent: string,
  ) => readonly GraphToolName[] | undefined;
  /** A preset can own worker presentation. Returning undefined keeps the node's declared mode. */
  readonly workerToolPresentationOf?: (
    invocation: HostDispatchInvocation, workerAgent: string, inheritedTools: readonly string[] | undefined,
  ) => WorkerToolPresentation | undefined;
  readonly defaultWorkerToolPresentation?: WorkerToolPresentation;
  /** The validator capabilities this host installs (defaults to none). */
  readonly validators?: ValidatorRegistry;
  /** The completion policies this host authorized (defaults to none). */
  readonly completionPolicies?: CompletionPolicyRegistry;
  /** Root every evidence reference resolves inside. Defaults to `workspaceDir`. */
  readonly artifactRoot?: string;
  /**
   * Where a dispatch publishes the input files its worker reads (D7). Defaults
   * to `<storeRoot>/input-deliveries`.
   *
   * THE RETAINED OBJECTS ARE READ FROM THE HOST'S OWN STORE ROOT, not from
   * {@link OutcomeHostOptions.artifactRoot}: that option is the root evidence
   * REFERENCES resolve inside (the workspace), while the content the acceptance
   * deposited lives in the immutable store the shipped assembly roots at
   * `storeRoot` (`createShippedAcceptanceValidators`, which is handed the same
   * value). A host whose assembly roots the content store elsewhere passes
   * `inputDelivery` to its dispatch adapter directly.
   *
   * The delivery root is deliberately under the host's OWN root and outside the
   * workspace, and each consumer gets a directory of its own inside it: a worker
   * is handed paths into that one directory and never a path into the store.
   */
  readonly inputDeliveryRoot?: string;
  /** The clock reported to settlements; defaults to `Date.now`. */
  readonly clock?: () => number;
  /** Vault/index durability. Defaults to `"file"` (restart-recoverable). */
  readonly durability?: OutcomeHostDurability;
  /**
   * What the durable credential store holds — see
   * `HostCredentialVaultOptions.durableCredentialStore`. Defaults to `"none"`:
   * the durable store records each attempt and no credential value, so a
   * same-account reader obtains nothing and a recovery that needs a lost
   * credential reports the effect as unsettled. A host that provides a real
   * platform boundary (a different OS account, a container or mount namespace
   * the worker is not in) may declare `"platform-isolated"` to keep values
   * durable so a crash-window attempt can be re-delivered after a restart.
   */
  readonly durableCredentialStore?: DurableCredentialStore;
  /**
   * Whether this host DECLARES the invocation-identity capability (D9) to the
   * run path. Defaults to `true`.
   *
   * DECLARE IT ONLY WHEN THE HOST CAN SUBSTANTIATE IT. The capability's
   * contract is that a submission settling an attempt is attributed to the
   * SAME invocation the dispatch armed it under. A host whose dispatched
   * workers submit from their OWN invocations (the shipped dsh and Pi entries:
   * a worker is a separate agent session, not the declaring one) cannot
   * substantiate that, and declaring it would refuse exactly the submissions
   * the delivery handoff asks the worker to make. Such a host passes `false`
   * and uses {@link workerSessionOf} instead: the DECLARING invocation stays
   * attribution/notification, while the worker is bound by the child session
   * the platform created ({@link OutcomeHost.workerIdentity}), which is the
   * subject a worker's own tool call actually arrives from.
   */
  readonly declareInvocationIdentity?: boolean;
  /**
   * How this host derives the CHILD SESSION the platform created for one
   * confirmed execution.
   *
   * This is the one platform-specific fact the generic host layer cannot read
   * for itself: dsh publishes the child session as the run id it returns
   * ({@link HostExecutionIdentity.executionId} for a local run), and Pi returns
   * a dispatch task whose `sessionId` is the worker's session. The host calls
   * this with the CONFIRMED execution identity — never with a caller-supplied
   * value — the moment a submission is judged, and answers `undefined` when the
   * platform cannot name the session (an unknown task, a run this host did not
   * start): the attempt is then unbound and nothing settles it through the
   * worker path.
   *
   * OMITTED for a host that cannot substantiate the child session: the worker
   * binding is then not enabled for it, exactly as omitting the capability
   * leaves the D9 binding unenabled.
   */
  readonly workerSessionOf?: (execution: HostExecutionIdentity) => string | undefined;
  /**
   * THE PLATFORM'S OWN ANSWER ABOUT A CONFIRMED EXECUTION (P2 item 6).
   *
   * §3.3: a restart rebuilds the completion binding from the persisted
   * execution/child-session binding and RE-SUBSCRIBES OR READS THE TERMINAL
   * STATE. Re-subscribing is the platform's callback (already wired); this port
   * is the read: asked about an execution the host confirmed, the platform
   * answers whether that execution has already reached its end — and, when it
   * has, whether it reached the outcome its plan authorized.
   *
   * WHY IT MATTERS. An execution that finished while no process was listening
   * will never announce itself again. Without this port the attempt would wait
   * forever for a callback that is not coming — the silent strand the plan
   * forbids — so the boot sweep asks, and a `completed` answer settles the
   * attempt idempotently through the same acceptance core an announced
   * completion uses.
   *
   * A FAILED END IS NOT A COMPLETION (plan §3.4). An execution the platform
   * reports over WITHOUT reaching its authorized outcome (`failed`) is NEVER
   * settled on this channel: the durable failure write is P3's command, and
   * inventing a successful outcome for a run that crashed is exactly the
   * fabrication the plan forbids. The attempt is reported unsettled instead.
   *
   * INSTALLED BY BOTH SHIPPED ENTRIES (F3). dsh cannot read a run's outcome
   * after the process that held it exited (its child listing encodes no durable
   * outcome), so the dsh port answers `unknown` with that reason; Pi reads the
   * dispatch manager's own task record. A host that installs no port at all
   * still gets the honest `unknown` and a per-effect refusal — never
   * "resumed-and-fine" while an execution's fate is unknown.
   */
  readonly observeExecution?: HostExecutionObservationPort;
  /**
   * THE PLATFORM'S READING OF A FINISHED EXECUTION'S OWN LAST TURN (DEFECT 2).
   *
   * The sweep and the watch path both end at "this execution is over". A
   * completion settles the attempt through the plan's pinned authorization; an
   * execution that ended WITHOUT one leaves the attempt in flight unless the
   * WORKER'S OWN LAST TURN declared an outcome. That declaration is read by the
   * PLATFORM (it holds the child session's events) and handed over here as a
   * total, credential-free reading.
   *
   * A HOST WITH NO PORT STILL REPORTS: the attempt is answered `unsettled` with
   * "this host installs no last-turn reading port" and nothing is written, so a
   * deployment that cannot read the worker's turn says so instead of inventing
   * an outcome. The host never chooses the outcome: the reading names it, the
   * plan decides whether it exists and its declared gates decide acceptance, and
   * the settlement is authenticated against the host's own durable execution
   * record through the credential-free host-derived channel.
   *
   * INSTALLED BY THE SHIPPED dsh ENTRY, which fills it from the points where it
   * already reads the child's events (the execution-query prime and the
   * completion watch) and answers `unavailable` for an execution it has not
   * read — the honest answer, never a guess.
   */
  readonly derivedOutcomeOf?: HostDerivedOutcomePort;
  /**
   * THE PLATFORM'S OWN ANSWER ABOUT ONE DISPATCH EFFECT (P2 item 5).
   *
   * The question the runtime's crash-window reconciliation asks: whether an
   * execution exists for a stable effect id whose create outcome was never
   * confirmed — and, when one does, WHICH execution (F2). The port is reached
   * through {@link OutcomeHost.dispatch}, joined with the host's own registry,
   * and its `prime` phase is awaited by this host's asynchronous entry points
   * before the synchronous run path asks.
   *
   * A platform that cannot answer says `unknown` and the effect stays BLOCKED:
   * only a PROOF of non-existence may release a stranded create right, and
   * neither shipped platform can prove it.
   */
  readonly query?: OutcomeExecutionQuery;
  /**
   * WHERE THE HOST RE-SUBSCRIBES TO AN EXECUTION IT IS STILL WAITING ON (F4).
   *
   * The boot sweep names every confirmed execution whose completion has not
   * arrived in `awaitingCompletion`; this port is how the host turns that
   * inventory into a LIVE observation again. The entry installs the platform's
   * own notification channel (Pi: `dispatchManager.onTaskTerminated`); the
   * callback fires when the platform says the execution ended, and the host then
   * VERIFIES that end against {@link OutcomeHostOptions.observeExecution} —
   * settling only a `completed` read, through the SAME completion bridge an
   * announced in-process completion uses. Never a second listener mechanism, and
   * never a settlement on the announcement alone: a platform announces ends that
   * are not completions (failed, cancelled, timed out) too.
   *
   * A platform that cannot subscribe after the process that held the run exited
   * answers `"unsupported"` (dsh), and the host reports those executions as
   * unwatched rather than pretending they are covered.
   */
  readonly watchCompletion?: HostCompletionWatchPort;
  /**
   * THE PLATFORM'S CANCEL SURFACE (P3 cancel).
   *
   * A trusted cancel command is persisted by the control application service as a
   * `ControlDecision` per in-flight attempt — the durable INTENT — and this port is how the host
   * then hands each of those intents to the platform. It is separate from
   * {@link OutcomeHostOptions.query} on purpose: a platform may be able to ANSWER whether an
   * execution exists and still be unable to STOP it, and the two facts must not be conflated.
   *
   * A HOST WITH NO PORT STILL RECORDS THE INTENT and reports every attempt `unsupported`: nothing
   * is handed to a platform it does not have, and no cancel is ever reported as confirmed. An
   * unconfirmed cancel stays a `started` effect row — visible, unsettled, re-delivered by the next
   * window — exactly as the plan requires ("未确认的外部任务必须仍可见").
   */
  readonly cancelExecution?: OutcomeExecutionCancellation;
}

/**
 * What the platform can say about one CONFIRMED execution.
 *
 * A CLOSED four-way answer. "Still running" and "cannot tell" must never be
 * rounded into an end, and — the distinction that keeps a crash from being
 * settled as a success — the two ways an execution can END are separate:
 *
 * - `completed` — the execution reached the outcome its plan authorized. A
 *   COMPLETION fact, settled through the acceptance core;
 * - `failed` — it ended WITHOUT reaching that outcome (failed, cancelled,
 *   timed out, aborted), with the platform's own reason. It is reported as an
 *   unsettled attempt and is NEVER settled as a completion: P3 owns the durable
 *   failure write, and fabricating a successful outcome would be exactly the
 *   §3.4 violation the plan forbids;
 * - `running` — still in flight;
 * - `unknown` — the platform cannot tell. Keeps the attempt in flight and is
 *   REPORTED, exactly as an unanswerable execution query keeps a dispatch effect
 *   unsettled.
 */
export type HostExecutionObservation =
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "running" }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * How the host asks the platform about a confirmed execution. Receives the
 * host's own confirmed identity — never a caller-supplied value — so the
 * question is always about the execution the host actually created.
 */
export type HostExecutionObservationPort = (
  execution: HostExecutionIdentity,
) => HostExecutionObservation;

/**
 * WHAT THE PLATFORM READ FROM ONE FINISHED EXECUTION'S OWN LAST TURN (DEFECT 2).
 *
 * The SECOND question the "the execution ended" entry asks. An execution can
 * end WITHOUT settling its attempt — a worker that answered in prose, a run
 * whose tool call never arrived, a process that died between the turn and the
 * submission — and the run path must not strand it. The outcome such an attempt
 * settles with is the one the WORKER ITSELF declared in its final turn, read by
 * the platform's own reader (dsh: the fenced block of the last completed turn);
 * the host never chooses it, and no announcement or completion fact invents one.
 *
 * A CLOSED, TOTAL five-way answer, and only ONE of them may settle anything:
 *
 * - `declared` — the last turn carried exactly one well-formed declaration: the
 *   outcome id the worker named, its optional payload and evidence references,
 *   and where the reader found them. It is handed to the runtime's host-derived
 *   channel, which authenticates it against the host's own CONFIRMED execution
 *   and then lets the PLAN decide: an outcome the plan does not declare is
 *   refused, and the outcome's declared acceptance gates decide acceptance;
 * - `absent` — there is no such declaration (no owned execution, no completed
 *   final turn, no fenced block). REPORTED, never repaired into a guess;
 * - `ambiguous` — more than one candidate. REPORTED: choosing one would be the
 *   host picking an outcome the worker did not;
 * - `malformed` — a candidate that is not a well-formed declaration (an unknown
 *   key, a missing or non-string outcome id). REPORTED, never repaired;
 * - `unavailable` — the reading could not be taken at all (no reader is
 *   installed for this execution in this process, or the reader threw). REPORTED.
 *
 * THE PORT IS TOTAL. A port that THROWS has not answered, so it is treated as
 * `unavailable` carrying the thrown text — never as a settlement — and a
 * platform that cannot read the worker's turn can never be rounded into an
 * outcome.
 */
export type HostDerivedOutcome =
  | {
    readonly kind: "declared";
    readonly outcomeId: string;
    readonly data?: unknown;
    readonly evidenceRefs?: readonly string[];
    /** Where the reader found it: the message event and the closing turn event. */
    readonly derivation: { readonly eventIndex: number; readonly turnIndex: number };
  }
  | { readonly kind: "absent"; readonly reason: string }
  | { readonly kind: "ambiguous"; readonly reason: string }
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/**
 * How the host asks the platform what ONE confirmed execution's own last turn
 * declared. It receives the host's own confirmed identity — never a
 * caller-supplied value, and never a credential — and answers
 * {@link HostDerivedOutcome}.
 */
export type HostDerivedOutcomePort = (
  execution: HostExecutionIdentity,
) => HostDerivedOutcome;

/**
 * The platform's own notification channel for one execution the host is still
 * waiting on (F4).
 *
 * `watch` asks the platform to announce the end of ONE execution the sweep
 * named in `awaitingCompletion`; `onEnded` is invoked at most once, when the
 * platform says it is over (a platform that already knows it ended must deliver
 * that immediately). `"watching"` means the announcement is established — the
 * host then settles the attempt through the SAME completion bridge an in-process
 * announcement uses. `"unsupported"` means this platform cannot re-establish
 * the observation for that execution, and the host REPORTS it as unwatched
 * instead of pretending it is covered.
 *
 * IT IS NOT A SECOND LISTENER MECHANISM: the callback carries no outcome, no
 * payload and no credential — it only says "look again". THE LOOK IS REAL: the
 * host re-reads the execution through {@link HostExecutionObservationPort} and
 * settles only when that read reports `completed`, so an announced end that is
 * not a completion is REPORTED as an unsettled attempt rather than fabricated
 * into one, and the settlement that does run goes through the one completion
 * bridge the delivery path already feeds.
 */
export type HostCompletionWatchVerdict = "watching" | "unsupported";

/** How the host re-subscribes to one awaited execution (F4). */
export type HostCompletionWatchPort = (
  entry: OutcomeHostAwaitingCompletion,
  onEnded: () => void,
) => HostCompletionWatchVerdict;

/**
 * One confirmed execution the host could NOT re-establish a watch on (F4).
 *
 * Reported, never silent: the execution is still in flight (or its fate is
 * unknown), no platform announcement is established for it in this process, and
 * the next recovery window is the only thing that will look at it again.
 */
export interface OutcomeHostUnwatchedExecution {
  readonly graphId: string;
  readonly attemptId: string;
  /** The platform's own id for the execution, as the sweep reported it. */
  readonly executionId: string;
  readonly reason: string;
}

/**
 * What re-establishing observation over the sweep's `awaitingCompletion`
 * inventory did (F4).
 *
 * `watched` is the platform's announcement ESTABLISHED for a named execution
 * (the settlement it triggers is idempotent and goes through the one completion
 * bridge); `settled` is an execution this call itself resolved from a
 * `completed` read; `unwatched` is every execution this process cannot keep
 * observing, with the reason.
 */
export interface OutcomeHostWatchReport {
  /** `graph:attempt:executionId` for each execution the platform now watches. */
  readonly watched: readonly string[];
  /** `graph:attempt:report` for each execution settled from a terminal read. */
  readonly settled: readonly string[];
  readonly unwatched: readonly OutcomeHostUnwatchedExecution[];
}

/** Inputs to {@link OutcomeHost.retainAwaitingCompletions}. */
export interface OutcomeHostWatchOptions {
  /**
   * Called after a settlement this call performed — or the watch it
   * established — actually finished, so the entry can refresh its own views
   * (the web console, a log line). Optional: the settlement itself does not
   * depend on it.
   */
  readonly onSettled?: (graphId: string, attemptId: string) => void;
}

/**
 * WHAT THE ONE "THE EXECUTION ENDED" ENTRY ESTABLISHED (DEFECT 2).
 *
 * `already-settled` — an ACCEPTED event already exists for the attempt, so this
 * call is a no-op that names the settlement the ledger persisted. It writes
 * nothing, which is what makes the entry idempotent under a repeated
 * announcement or a second sweep of the same window.
 *
 * `settled` — a settlement RAN and the ledger accepted it. `channel` says which
 * one, and the two records are kept apart so neither can claim the other's
 * provenance: `completion` is the plan's OWN pinned authorization (the natural
 * completion the runtime authenticates from the host's confirmed execution),
 * `derived` is the outcome the WORKER'S OWN LAST TURN declared, carried through
 * the credential-free host-derived channel. (The report is a union of the two
 * pairings rather than one variant with a union settlement, so the channel and
 * the record it carries cannot disagree.)
 *
 * `unsettled` — NOTHING was written and the attempt is still open, with the
 * reason and — when a channel refused BY NAME — the runtime's own refusals. It
 * is the answer for every negative reading of the worker's last turn, for a
 * missing confirmed execution or reader, for a rejection by a declared gate and
 * for a refusal: reported, never fabricated into an outcome.
 */
export type HostFinishedAttemptReport =
  | {
    readonly kind: "already-settled";
    readonly attemptId: string;
    /** The submission key the persisted accepted event carries. */
    readonly submissionId: string;
  }
  | {
    readonly kind: "settled";
    readonly attemptId: string;
    readonly nodeId: string;
    readonly channel: "completion";
    readonly settlement: HostCompletionSettlement;
  }
  | {
    readonly kind: "settled";
    readonly attemptId: string;
    readonly nodeId: string;
    readonly channel: "derived";
    readonly settlement: HostDerivedSettlement;
  }
  | {
    readonly kind: "unsettled";
    readonly attemptId: string;
    readonly nodeId?: string;
    readonly reason: string;
    readonly refusals: readonly OutcomeRuntimeRefusal[];
  };

/** One host invocation's attribution, as the declaring tool call saw it. */
export interface OutcomeHostInvocation {
  readonly sessionId?: string;
  readonly agent?: string;
}

/**
 * One per-effect refusal a sweep reports.
 *
 * Mostly the run path's own refusals, each tagged with the graph it came from.
 * The sweep ALSO reports conditions the run path cannot name — an in-flight
 * attempt the platform could not be asked about, or one the platform reports
 * TERMINAL that the host could not settle — so the vocabulary carries one code
 * of the sweep's own: `completion-unsettled` says "this attempt is still
 * unsettled and here is why", which is exactly the observable block P2 item 6
 * requires where a silent strand would otherwise be.
 */
export interface OutcomeHostEffectRefusal {
  readonly code: OutcomeRuntimeRefusal["code"] | "completion-unsettled";
  readonly message: string;
  readonly path?: string;
  readonly graphId: string;
}

/**
 * ONE CONFIRMED HOST EXECUTION THE SWEEP IS STILL WAITING ON (P2 item 6).
 *
 * The execution id is the PLATFORM's own, read from the host's durable record —
 * never a caller-supplied value and never parsed out of an attempt id — so a
 * host adapter can re-subscribe to that execution or keep querying it.
 */
export interface OutcomeHostAwaitingCompletion {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /**
   * The platform's own id for the execution: the host's confirmed record when
   * it has one, and otherwise the execution the PLATFORM's query named for the
   * same stable effect id (F2 — the create whose confirmation never arrived).
   */
  readonly executionId: string;
  /** The platform's task id, when it names the execution and the task apart. */
  readonly taskId?: string;
  /**
   * What the platform said: `running` (it answered that the execution has not
   * finished) or `unknown` (it could not be asked, or did not answer). Never
   * `terminal`: a terminal execution is settled, not awaited.
   */
  readonly status: "running" | "unknown";
  /** Why it is still awaited — the platform's own reason for `unknown`. */
  readonly reason: string;
}

/**
 * ONE EXECUTION OF A CONTROLLED RUN THE HOST HAS NOT CONFIRMED (P3 item 1).
 *
 * `creating` is the case that matters: the create request was handed to the
 * platform and the result is unknown, so an external task may exist although no
 * execution id was ever bound. It is REPORTED, never hidden and never rounded
 * into "nothing is running": the plan forbids declaring convergence by dropping
 * the effects a stop left behind.
 */
export interface OutcomeHostUnconfirmedExecution {
  readonly graphId: string;
  /** The node the effect names, read from the effect's own target record. */
  readonly nodeId?: string;
  readonly attemptId: string;
  readonly effectId: string;
  readonly state: "pending" | "creating";
}

/**
 * ONE ATTEMPT'S CANCEL DELIVERY (P3 cancel).
 *
 * THE TWO FACTS, KEPT APART. `requested` means the host handed the cancel to the platform and the
 * platform has NOT confirmed it: the execution stays visible and unsettled, and a later window asks
 * again. `confirmed` means the platform SUBSTANTIATED the cancellation — and it is the only state
 * that may be read as a cancellation. `unsupported` means the platform offers no cancel surface for
 * that execution, and `blocked` means the host could not even record the intent. Neither of the
 * last two is a cancellation, and neither hides the execution.
 */
export interface OutcomeCancelDeliveryEntry {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /** The durable cancel effect this delivery recorded beside the intent. */
  readonly effectId: string;
  readonly state: "confirmed" | "requested" | "unsupported" | "blocked";
  /** The platform's own execution id, when the host could name one. */
  readonly executionId?: string;
  /** The platform's task id, when it names the task apart from the execution. */
  readonly taskId?: string;
  /** What happened, in the platform's or the store's own words. Never a credential. */
  readonly reason: string;
}

/** What delivering one graph's cancel intents did. */
export interface OutcomeCancelDeliveryReport {
  readonly graphId: string;
  /** The current run identity, when the store holds one. */
  readonly runId?: string;
  /** One entry per attempt the run's cancel decisions name, in decision order. */
  readonly entries: readonly OutcomeCancelDeliveryEntry[];
  /** Set when NOTHING could be delivered because the graph's run path is unreadable. */
  readonly blocked?: string;
}

/** Inputs to {@link OutcomeHost.deliverCancelIntents}. */
export interface OutcomeCancelDeliveryOptions {
  /** Epoch milliseconds the intent is recorded at; defaults to this host's clock. */
  readonly at?: number;
}

/**
 * One approval request the host's boot sweep EXPIRED (P3 item 3).
 *
 * CREDENTIAL-FREE and payload-free, like every other host report: it names the
 * graph, the node, the attempt and the deadline that passed, and nothing else —
 * the request row itself stays the authority.
 */
export interface OutcomeHostExpiredApproval {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /** The deadline that had passed when the sweep ran. */
  readonly expiresAt: number;
}

/**
 * What a boot sweep over the declared graphs did.
 *
 * A STARTED OR RESUMED GRAPH STILL CARRIES ITS PER-EFFECT DIAGNOSTICS. A
 * graph's own `resume` reports every effect it could not launch and every
 * effect whose persisted row contradicted the host's fact; the sweep is the
 * caller that owns those effects, so it AGGREGATES them instead of reporting
 * only that the graph was visited. `refused` stays what it always was — the
 * graphs the sweep could not open or run AT ALL.
 */
export interface OutcomeHostRecoveryReport {
  /** `graph:revision` for each graph this sweep gave a FIRST EXECUTION. */
  readonly started: readonly string[];
  /** `graph:phase` for each graph continued from persisted state. */
  readonly resumed: readonly string[];
  /** `graph:reason` for each protocol-2 record this sweep could not open. */
  readonly refused: readonly string[];
  /**
   * Every per-effect refusal the graphs' own resumes reported, each tagged with
   * the graph it came from: an effect the runtime would not launch (an
   * unreadable payload, a credential the host cannot produce, a create the
   * platform refused) stays `pending` and is named here rather than dropped.
   */
  readonly effectRefusals: readonly OutcomeHostEffectRefusal[];
  /**
   * Every restart DIVERGENCE the graphs' own resumes reported, each tagged with
   * its graph: the persisted local effect status and the host's fact about the
   * same stable id disagree, and the resolution says what the resume did about
   * it — never a blind re-dispatch and never a silent drop.
   */
  readonly divergences: readonly (OutcomeEffectDivergence & {
    readonly graphId: string;
  })[];
  /**
   * `graph:attempt:verdict` for each in-flight attempt this sweep settled from
   * a TERMINAL host execution (P2 item 6). `accepted` means the completion was
   * applied (or replayed) through the same acceptance core an announced
   * completion uses; `rejected` and `not-committed` mean the settlement ran
   * and the ledger decided — never that a completion was fabricated.
   */
  readonly completed: readonly string[];
  /**
   * EVERY HOST EXECUTION THIS SWEEP IS STILL WAITING ON (P2 item 6).
   *
   * A graph is resumed as soon as its own state is continued, but an attempt
   * whose platform execution has NOT finished cannot be settled from a terminal
   * read: it is settled by the platform's LATER announcement, through the
   * durable binding the resume re-established. That only works while the host
   * keeps listening — and after a restart the process that held the platform's
   * subscription is gone. This is the inventory such a host re-subscribes to,
   * or keeps re-querying, named by the platform's own execution id: item 6's
   * "rebuild the binding AND the listening" does not stop at the binding.
   *
   * THE EXECUTION MAY BE ONE THE LOCAL ROW NEVER CONFIRMED (F2). An attempt
   * whose create confirmation was lost is named here by the execution the
   * PLATFORM's query answered for the same stable effect id — the same
   * execution, found rather than created a second time. The durable row stays
   * exactly as the fence left it (`creating`), and the platform's name is what
   * the host observes and authenticates a completion against.
   *
   * IT IS NOT A CLAIM THAT A SUBSCRIPTION HAPPENED. The sweep asked and the
   * platform answered `running` (or could not answer), so the attempt stays in
   * flight and is named here. An attempt the platform reported TERMINAL that
   * the host could not settle is deliberately ABSENT — there is nothing left to
   * listen to; the `completion-unsettled` refusal names that one instead. So is
   * an attempt whose own host execution record could not be read: there is no
   * execution id to subscribe to, and the refusal names it.
   */
  readonly awaitingCompletion: readonly OutcomeHostAwaitingCompletion[];
  /**
   * `graph:command` for each graph a TRUSTED CONTROL COMMAND stopped (P3 item
   * 1), read from the run's durable control fact through the resume that visited
   * it. A controlled graph is still reported in `resumed` — it has a persisted
   * position — and this list is what says WHY it will not move: a restart never
   * clears a control stop, and a sweep that reported only "resumed" would let a
   * cancelled graph read as merely quiet.
   *
   * ONLY A RUN-WIDE COMMAND STANDS HERE (`cancel`, `budget-stop`), because only
   * those claim the run's control fact. A node-scoped `failure`/`timeout` ends
   * ONE ATTEMPT and leaves the run executing, so it is reported in
   * {@link OutcomeHostRecoveryReport.failedAttempts} instead: reporting it here
   * would tell every reader the whole run had stopped.
   */
  readonly controlled: readonly string[];
  /** `graph:reason` for each declaration-driven stop, independent of control commands. */
  readonly stopped: readonly string[];
  /**
   * EVERY EXECUTION OF A CONTROLLED GRAPH THE HOST HAS NOT CONFIRMED (P3 item 1):
   * the `pending` and `creating` rows behind the effects a control stop left
   * unsettled. A `creating` row may name a task the platform really started, so
   * hiding it would be exactly the false convergence the plan forbids.
   */
  readonly unconfirmedExecutions: readonly OutcomeHostUnconfirmedExecution[];
  /**
   * `graph:node:attempt:command` for every attempt this sweep ENDED through a
   * NODE-SCOPED stop — a `failure` (and, by the same predicate, a `timeout`) —
   * that claimed NO run control fact (DEFECT 2).
   *
   * WHY IT IS SEPARATE FROM `controlled`. A `failure` ends the attempt it names
   * and nothing else: the run keeps executing, its siblings stay in flight,
   * their results still settle and the successors they arm are still dispatched.
   * A sweep that folded it into `controlled` conflated "one attempt is over"
   * with "the run is stopped", which is exactly the report the plan forbids. So
   * the run's own fact is reported in `controlled` **exactly when one stands**
   * (an earlier run-wide `cancel`/`budget-stop`, which is never replaced), and
   * an attempt-scoped stop is named HERE — with the node, the attempt and the
   * command that ended it — so the fact is neither hidden nor promoted.
   */
  readonly failedAttempts: readonly string[];
  /**
   * WHAT THE SWEEP'S CANCEL DELIVERIES ESTABLISHED (P3 cancel), one entry per
   * attempt a run's trusted cancel intents name.
   *
   * The REPLAY half of the cancel capability: a process that died between the
   * durable decision and the platform call leaves a `pending` cancel effect
   * (the intent is visible), and this sweep is what hands it over — and a
   * `started` effect the platform has not confirmed is asked AGAIN, because a
   * cancel is idempotent and an unanswered request must not be presented as
   * done. Every entry states which of the two facts it established.
   */
  readonly cancellations: readonly OutcomeCancelDeliveryEntry[];
  /**
   * `graph:reason` for each graph whose cancel intents could NOT be delivered
   * at all — an unreadable run path, a store that refused the intent write. The
   * intent and every unconfirmed execution stay visible; nothing was confirmed.
   */
  readonly cancelBlocked: readonly string[];
  /**
   * `graph:node:attempt` for every approval request this sweep EXPIRED (P3 item
   * 3). THE BOOT IS ONE OF THE DRIVERS OF EXPIRY: a deadline is a durable fact,
   * and a workspace that restarts after a pause's deadline passed must record
   * that outcome instead of leaving the row `pending` until someone happens to
   * issue a control command. Each entry names the row whose status changed, so
   * the transition is reported rather than applied silently.
   */
  readonly expiredApprovals: readonly string[];
  /**
   * `graph:fromRunId->runId` for each graph this sweep RE-EXECUTED as a NEW RUN
   * (P3 item 2): a run-scoped `retry` recorded the trusted order, and this sweep
   * is one of the windows that honours it. The graph is NOT in `started`
   * (nothing was started for the first time) and not in `resumed` (the run that
   * was continued is a different one): a sweep that folded a re-execution into
   * either bucket would hide that the previous run is over and a new identity
   * carries the graph forward.
   */
  readonly reexecuted: readonly string[];
  /**
   * Set when the workspace's store could not be read AT ALL, so the sweep had no
   * inventory to visit. A store the format gate refuses must not read as "no
   * graphs exist" — that is the same disagreement between the boot sweep, the
   * audit and the status surface that G14 names, one level up. A store that
   * simply does not exist yet is an empty sweep and sets nothing.
   */
  readonly storeBlocked?: string;
}

type PreparedCancelDelivery =
  | { readonly kind: "reported"; readonly entry: OutcomeCancelDeliveryEntry }
  | {
    readonly kind: "ready";
    readonly decision: ControlDecisionRecord;
    readonly execution: HostExecutionIdentity | undefined;
    readonly step: OutcomeCancelRequestStep;
    readonly port: OutcomeExecutionCancellation;
  };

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
  private closed = false;

  private constructor(options: OutcomeHostOptions) {
    this.workspaceDir = options.workspaceDir;
    this.storeRoot = options.storeRoot;
    this.inputDelivery = Object.freeze({
      contentStoreRoot: options.storeRoot,
      deliveryRoot: options.inputDeliveryRoot ?? join(options.storeRoot, INPUT_DELIVERY_DIR),
    });
    this.clock = options.clock ?? (() => Date.now());
    const durability = options.durability ?? "file";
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
    this.reissueFence = Object.freeze({
      claim: (effect: OutcomeDispatchEffectKey) => {
        const claim = this.executions.claim(effect);
        if (claim.kind === "claimed") {
          return { kind: "claimed" as const, ownerId: claim.ownerId };
        }
        const reason =
          claim.state === "created"
            ? "a host execution for this effect already exists"
            : claim.state === "creating"
              ? "the create request was already handed to the platform and its result is unknown"
              : "another claim owns the create right for this effect";
        return {
          kind: "held" as const,
          reason: reason + " (claim " + String(claim.generation) + ")",
        };
      },
      abandon: (effect: OutcomeDispatchEffectKey, ownerId: string, reason: string) => {
        this.executions.release(effect, ownerId, hostExecutionNotCreated(reason));
      },
    });
    this.origins = HostInvocationOrigins.open({
      root: options.storeRoot,
      durability,
      ...(shared === undefined ? {} : { store: shared }),
    });
    this.holder = createHostInvocationHolder();
    this.workerSessions = createHostWorkerSessionHolder();
    this.credentialReading = Object.freeze({
      resolve: (identity: CredentialStoreIdentity): string | undefined =>
        this.credentialIsCallersToRead(identity) ? this.vault.resolve(identity) : undefined,
      has: (identity: CredentialStoreIdentity): boolean =>
        this.credentialIsCallersToRead(identity) && this.vault.has(identity),
      durableRecord: (identity: CredentialStoreIdentity) =>
        this.credentialIsCallersToRead(identity)
          ? this.vault.durableRecord(identity)
          : undefined,
    });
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
    this.completionAuthority = Object.freeze({
      executionFor: (attempt: HostCompletionAttemptRef) =>
        this.executionBindingOf(attempt),
    });
    this.workerCapability = hostWorkerIdentityCapability("host:worker-identity", {
      current: () => this.holder.current(),
      currentSession: () => this.workerSessions.currentSession(),
      bindingFor: (attempt) => this.workerBindingOf(attempt),
    });
    this.declareInvocationIdentity = options.declareInvocationIdentity ?? true;
    this.dispatchAdapter = new HostOutcomeDispatch({
      executions: this.executions,
      deliver: (request, effect, invocation, inputView) => {
        const tools = this.hostWorkerTools(invocation, request.agent, request.toolPresentation);
        options.deliver({ ...request, ...tools }, effect, invocation, inputView);
      },
      invocation: () => this.holder.current(),
      // The graph's own declaring invocation, not the ambient one: this is what
      // lets a successor armed out of band (and a boot sweep) name the same
      // parent as the entry attempt. The SAME value is what the platform query
      // port is asked with, so the child it correlates is the one this graph
      // dispatched under this parent.
      dispatchInvocation: (graphId) => this.originOf(graphId),
      // THE INPUT VIEW'S TWO ROOTS (D7): the content store the acceptance gate
      // deposited into (this host's own store root), and the tree each consumer's
      // isolated directory is published under.
      inputDelivery: this.inputDelivery,
      // THE PLATFORM'S OWN ANSWER, PLUMBED TO THE DISPATCH ADAPTER (F3): the
      // host's option is the one seam the entries install, and the adapter is
      // where the run path's crash-window questions are actually asked.
      ...(options.query === undefined ? {} : { query: options.query }),
      completions: {
        bind: (binding) => {
          this.bridgeFor(binding.graphId).bind(binding);
        },
      },
    });
    this.runtimes = new HostGraphRuntimes(this.storeRoot, {
      dispatch: this.dispatchAdapter,
      reissueFence: this.reissueFence,
      validators: options.validators ?? createValidatorRegistry([]),
      artifactRoot: options.artifactRoot ?? options.workspaceDir,
      clock: this.clock,
      credentialIsolation: this.credentialIsolation,
      ...(this.declareInvocationIdentity ? { hostIdentity: this.hostIdentity } : {}),
      ...(options.completionPolicies === undefined ? {} : { completionPolicies: options.completionPolicies }),
      hostCompletions: this.completionAuthority,
    });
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
    let runtime: OutcomeGraphRuntime;
    let ledger: SqliteAcceptanceLedger;
    try {
      const running = await this.runtimeFor(graphId);
      runtime = running.runtime;
      ledger = running.ledger;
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
    const { runtime, ledger } = await this.runtimeFor(graphId);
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
    const started: string[] = [];
    const resumed: string[] = [];
    const refused: string[] = [];
    const effectRefusals: OutcomeHostEffectRefusal[] = [];
    const divergences: (OutcomeEffectDivergence & { graphId: string })[] = [];
    const completed: string[] = [];
    const awaiting: OutcomeHostAwaitingCompletion[] = [];
    const controlled: string[] = [];
    const stoppedReasons = new Set<string>();
    const failedAttempts: string[] = [];
    const unconfirmed: OutcomeHostUnconfirmedExecution[] = [];
    const cancellations: OutcomeCancelDeliveryEntry[] = [];
    const cancelBlocked: string[] = [];
    const reexecuted: string[] = [];
    const inventory = this.declaredGraphInventory();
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
        if (result.kind === "refused") {
          refused.push(
            graphId + ": " + result.refusals.map((r) => r.code).join(","),
          );
          continue;
        }
        if (result.kind === "started") {
          started.push(graphId + ":" + result.state.planRevision);
        } else if (result.reexecuted !== undefined) {
          // A NEW RUN, minted from a durable trusted order (P3 item 2): the
          // previous run is untouched and still readable by its own id.
          reexecuted.push(
            graphId +
            ":" +
            result.reexecuted.fromRunId +
            "->" +
            result.reexecuted.runId,
          );
        } else {
          resumed.push(graphId + ":" + result.state.phase);
        }
        const stop = result.kind === "resumed" ? result.stop ?? result.state.stop : result.state.stop;
        if (stop !== undefined) stoppedReasons.add(graphId + ":" + stop.reason);
        // A VISITED GRAPH STILL OWES ITS PER-EFFECT FACTS. Every effect the
        // resume would not launch and every row that contradicted the host is
        // carried into the report (and the log below), so "resumed" never hides
        // work that is still pending.
        for (const refusal of result.refusals) {
          effectRefusals.push(Object.freeze({ graphId, ...refusal }));
        }
        for (const divergence of result.divergences) {
          divergences.push(Object.freeze({ graphId, ...divergence }));
        }
        // ── A RUN A TRUSTED CONTROL COMMAND STOPPED (P3 item 1) ─────────────
        //
        // The resume reported the run's durable control fact and dispatched
        // nothing, so this sweep does not re-dispatch, does not settle and does
        // not clear the stop. What it DOES do is name the stop and every
        // execution the stop left unconfirmed: the effects are still `pending`
        // or `started` in the ledger, and an execution row that is not
        // `created` may name a task the platform really started — so it stays
        // visible instead of being dropped to make the graph look converged.
        if (result.kind === "resumed" && result.control !== undefined) {
          controlled.push(graphId + ":" + result.control.command);
          for (const effect of result.unsettledEffects) {
            if (effect.kind !== "dispatch") continue;
            let row: HostDispatchExecution | undefined;
            try {
              row = this.executions.read(
                dispatchEffectKeyOf(graphId, effect.attemptId),
              );
            } catch {
              row = undefined;
            }
            if (row === undefined || row.state === "created") continue;
            const reading = readDispatchRequest(effect.payload, {
              graphId,
              planRevision: result.state.planRevision,
            });
            const nodeId =
              reading.kind === "ok" ? effectNodeIdOf(reading.target) : undefined;
            unconfirmed.push(
              Object.freeze({
                graphId,
                ...(nodeId === undefined ? {} : { nodeId }),
                attemptId: effect.attemptId,
                effectId: effect.effectId,
                state: row.state,
              }),
            );
          }
          // HAND THE CANCEL INTENTS OVER (P3 cancel). The stop is durable before any platform
          // call, and this is the window that replays what a dead process left `pending` — and
          // re-asks what it left `started` and unconfirmed. IT DISPATCHES NOTHING: the run is
          // controlled, the resume above armed nothing, and this call writes cancel effects and
          // asks the platform about the executions they name.
          const deliveries = await this.deliverCancelIntents(graphId);
          for (const entry of deliveries.entries) cancellations.push(entry);
          if (deliveries.blocked !== undefined) {
            cancelBlocked.push(graphId + ":" + deliveries.blocked);
          }
        } else if (result.kind === "resumed" && this.workerSessionOf !== undefined) {
          // Even when the parent run itself is still executing (e.g., an attempt-scoped
          // failure, timeout, or retry), reclaim any child graphs owned by ended/superseded
          // attempts whose cascade was interrupted before restart.
          await this.reclaimChildrenForGraph(graphId);
        }
        // ── RE-READ THE HOST'S TERMINAL STATE (P2 item 6) ───────────────────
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
        let settledDuringRecovery = false;
        for (const node of result.armed) {
          const attemptId = node.attemptId;
          let execution: HostExecutionIdentity | undefined;
          try {
            execution = this.executionBindingOf({ graphId, attemptId });
          } catch (error) {
            effectRefusals.push(
              Object.freeze({
                graphId,
                code: "completion-unsettled" as const,
                path: "$.attemptId",
                message:
                  "outcome-host: the host's execution record for node " +
                  JSON.stringify(node.nodeId) +
                  " attempt " +
                  JSON.stringify(attemptId) +
                  " could not be read (" +
                  errorText(error) +
                  "), so whether that execution finished cannot be established — the attempt " +
                  "stays in flight and is reported rather than silently stranded",
              }),
            );
            continue;
          }
          if (execution === undefined) {
            // NO EXECUTION ANYBODY CAN NAME. `executionBindingOf` already asked
            // the platform's query port for the same stable effect id (F2), so
            // this is the case where the row never got the confirmation AND the
            // platform did not name one either: the resume above already
            // reported the effect (unsettled, credential-missing, divergence …),
            // and an attempt no fact names cannot be observed, settled, or
            // guessed about. The attempt stays in flight and is reported.
            continue;
          }
          const observation = this.observeExecutionOf(execution);
          if (observation.kind === "failed") {
            // A FAILED END IS NOT A RUN-LEVEL STOP (P3 item 1 / DEFECT 2). The
            // durable failure decision is NODE-SCOPED: it ends ONE attempt. What
            // the RUN's control fact says afterwards is the store's own answer —
            // `runControl` is read back inside the write and reports whatever
            // fact STANDS (absent when this command claimed none) — so ONLY a
            // standing run fact may be reported in `controlled`. Pushing
            // `graph:failure` unconditionally told every reader the whole run had
            // stopped, which is the conflation this branch now ends: an
            // attempt-scoped stop is reported in `failedAttempts`, down to the
            // command that ended it.
            const failure = await this.failObservedExecution(graphId, node.nodeId, attemptId);
            if (failure?.kind === "applied") {
              const runControl = failure.runControl;
              if (runControl === undefined) {
                failedAttempts.push(
                  graphId + ":" + node.nodeId + ":" + attemptId + ":" + failure.command,
                );
              } else {
                controlled.push(graphId + ":" + runControl.command);
              }
            } else {
              effectRefusals.push({
                graphId, code: "completion-unsettled", path: "$.executionId",
                message: "The failed execution has no confirmed binding for a durable failure decision"
              });
            }
            continue;
          }
          if (observation.kind === "running") {
            // STILL RUNNING, SO STILL LISTENED FOR (P2 item 6). The durable
            // binding above survives the restart, but nothing subscribes to the
            // execution the dead process was watching: naming it here is what
            // lets a host adapter re-subscribe (or keep re-querying) the
            // platform's own execution instead of waiting for an announcement
            // this process can no longer receive.
            awaiting.push(
              Object.freeze({
                graphId,
                nodeId: node.nodeId,
                attemptId,
                executionId: execution.executionId,
                ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
                status: "running" as const,
                reason:
                  "the platform reports host execution " +
                  JSON.stringify(execution.executionId) +
                  " still running, so its completion is awaited rather than settled",
              }),
            );
            continue;
          }
          if (observation.kind === "unknown") {
            // The fate of a CONFIRMED execution is unknown: it is reported as
            // unsettled AND named for the host to re-subscribe to, because
            // "cannot tell now" must not be rounded into "nothing to watch".
            awaiting.push(
              Object.freeze({
                graphId,
                nodeId: node.nodeId,
                attemptId,
                executionId: execution.executionId,
                ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
                status: "unknown" as const,
                reason: observation.reason,
              }),
            );
            effectRefusals.push(
              Object.freeze({
                graphId,
                code: "completion-unsettled" as const,
                path: "$.executionId",
                message:
                  "outcome-host: confirmed host execution " +
                  JSON.stringify(execution.executionId) +
                  " for node " +
                  JSON.stringify(node.nodeId) +
                  " attempt " +
                  JSON.stringify(attemptId) +
                  " could not be observed (" +
                  observation.reason +
                  ") — whether it already finished is UNKNOWN, so the attempt stays in " +
                  "flight and is reported instead of being settled on a guess",
              }),
            );
            continue;
          }
          // THE ONE ENTRY FOR "THE EXECUTION ENDED" (DEFECT 2): the plan's own
          // pinned completion first, then the outcome the WORKER'S OWN LAST TURN
          // declared. A settlement that RAN and was accepted — through either
          // channel — names the attempt here; anything else is reported below
          // with the entry's own reason, which carries BOTH channels' answers (a
          // refusal, a rejection, a missing reader, a negative last-turn
          // reading), so the block is diagnosable without re-running the sweep.
          const settlement = await this.settleFinishedAttempt(graphId, attemptId);
          if (settlement.kind === "settled") {
            settledDuringRecovery = true;
            completed.push(
              graphId + ":" + attemptId + ":" + describeFinishedAttempt(settlement),
            );
            continue;
          }
          if (settlement.kind === "already-settled") {
            settledDuringRecovery = true;
            // The ledger already holds an accepted event for this attempt: the
            // attempt IS settled, so this is a settlement the sweep REPLAYED, not
            // a block. It is named as such instead of being reported unsettled.
            completed.push(graphId + ":" + attemptId + ":already-settled");
            continue;
          }
          effectRefusals.push(
            Object.freeze({
              graphId,
              code: "completion-unsettled" as const,
              path: "$.attemptId",
              message:
                "outcome-host: the platform reports host execution " +
                JSON.stringify(execution.executionId) +
                " of node " +
                JSON.stringify(node.nodeId) +
                " attempt " +
                JSON.stringify(attemptId) +
                " TERMINAL, but this host could not settle it (" +
                settlement.reason +
                (settlement.refusals.length === 0
                  ? ""
                  : " [refusals: " +
                  settlement.refusals.map((refusal) => refusal.code).join(",") +
                  "]") +
                ") — the attempt stays unsettled and is reported",
            }),
          );
        }
        if (settledDuringRecovery) {
          const { runtime } = await this.runtimeFor(graphId);
          const finalStop = runtime.state()?.stop;
          if (finalStop !== undefined) stoppedReasons.add(graphId + ":" + finalStop.reason);
        }
      } catch (err) {
        refused.push(graphId + ": " + errorText(err));
      }
    }
    if (inventory.blocked !== undefined) {
      logEvent("sweep.store-blocked", { reason: inventory.blocked });
    }
    const stopped = [...stoppedReasons];
    const needsAttention =
      stopped.length > 0 ||
      refused.length > 0 ||
      effectRefusals.some(refusal => refusal.code !== "control-stopped") ||
      divergences.length > 0 ||
      failedAttempts.length > 0 ||
      awaiting.some(entry => entry.status === "unknown") ||
      unconfirmed.length > 0 ||
      cancelBlocked.length > 0 ||
      cancellations.some(entry => entry.state !== "confirmed");
    if (
      started.length > 0 ||
      resumed.length > 0 ||
      refused.length > 0 ||
      effectRefusals.length > 0 ||
      divergences.length > 0 ||
      completed.length > 0 ||
      awaiting.length > 0 ||
      controlled.length > 0 ||
      stopped.length > 0 ||
      failedAttempts.length > 0 ||
      cancellations.length > 0 ||
      cancelBlocked.length > 0 ||
      unconfirmed.length > 0
    ) {
      logEvent(needsAttention ? "sweep.attention" : "sweep.summary", {
        started,
        resumed,
        refused,
        effectRefusals: effectRefusals.map((refusal) => refusal.graphId + ":" + refusal.code),
        divergences: divergences.map(
          (divergence) =>
            divergence.graphId +
            ":" +
            divergence.effectId +
            ":" +
            divergence.local +
            "->" +
            divergence.host,
        ),
        completed,
        awaiting: awaiting.map(
          (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.status,
        ),
        controlled,
        stopped,
        failedAttempts,
        cancellations: cancellations.map(
          (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.state,
        ),
        cancelBlocked,
        unconfirmed: unconfirmed.map(
          (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.state,
        ),
      });
    }
    return Object.freeze({
      started: Object.freeze(started),
      resumed: Object.freeze(resumed),
      refused: Object.freeze(refused),
      effectRefusals: Object.freeze(effectRefusals),
      divergences: Object.freeze(divergences),
      completed: Object.freeze(completed),
      // THE EXECUTIONS THE HOST MUST KEEP LISTENING TO (P2 item 6): confirmed
      // and named by the platform's own id, so a host adapter can re-subscribe
      // or re-query instead of waiting for an announcement a restarted process
      // can no longer receive.
      awaitingCompletion: Object.freeze(awaiting),
      // WHAT A TRUSTED CONTROL COMMAND STOPPED (P3 item 1), and the external
      // work that stop leaves unconfirmed: both are reported, so a restart
      // neither re-starts a cancelled graph nor presents it as quiet.
      controlled: Object.freeze(controlled),
      stopped: Object.freeze(stopped),
      // WHAT A NODE-SCOPED STOP ENDED (DEFECT 2): `graph:node:attempt:command`
      // for every attempt this sweep failed WITHOUT the run being stopped. The
      // run's own control fact is in `controlled`, exactly when one stands.
      failedAttempts: Object.freeze(failedAttempts),
      unconfirmedExecutions: Object.freeze(unconfirmed),
      // WHAT THE SWEEP'S CANCEL DELIVERIES ESTABLISHED (P3 cancel): confirmed /
      // requested / unsupported / blocked, per attempt. Nothing here is a
      // cancellation unless the platform substantiated it.
      cancellations: Object.freeze(cancellations),
      cancelBlocked: Object.freeze(cancelBlocked),
      expiredApprovals: Object.freeze(expiredReports),
      // WHAT THE SWEEP RE-EXECUTED AS A NEW RUN (P3 item 2). These graphs are in
      // neither `started` nor `resumed`: a NEW run identity carries them, and
      // the run it replaced is over and still readable by its own id.
      reexecuted: Object.freeze(reexecuted),
      // A store the format gate refuses is a BLOCK, never an empty sweep: the
      // audit and the status surface already refuse it, and the boot sweep must
      // not answer "nothing to do" for the same workspace. A store that simply
      // does not exist yet is an empty sweep and sets nothing.
      ...(inventory.blocked === undefined ? {} : { storeBlocked: inventory.blocked }),
    });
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
    let ledger: SqliteAcceptanceLedger;
    try {
      ledger = (await this.runtimeFor(graphId)).ledger;
    } catch (error) {
      return Object.freeze({
        graphId,
        entries: Object.freeze([]),
        blocked: errorText(error),
      });
    }
    let runId: string | undefined;
    let targets: readonly ControlDecisionRecord[];
    let childReclaimDecisions: readonly ControlDecisionRecord[];
    try {
      runId = ledger.runs.readRun(graphId)?.runId;
      // Platform cancel intents cover run stops and attempt timeouts; child-graph
      // reclamation additionally covers attempt failures and retries that supersede
      // a parent attempt and revoke its worker grant.
      const runDecisions = ledger.runs
        .controlDecisions(graphId)
        .filter((decision) => runId === undefined || decision.runId === runId);
      targets = runDecisions.filter(
        (decision) =>
          STOPPING_CONTROL_COMMANDS.includes(decision.command) &&
          decision.command !== "failure",
      );
      childReclaimDecisions = runDecisions.filter((decision) =>
        CHILD_RECLAIM_CONTROL_COMMANDS.includes(decision.command),
      );
    } catch (error) {
      return Object.freeze({
        graphId,
        entries: Object.freeze([]),
        blocked: errorText(error),
      });
    }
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
      return Object.freeze({
        graphId,
        ...(runId === undefined ? {} : { runId }),
        entries: Object.freeze([]),
      });
    }
    const port = this.cancelExecution;
    const prepared: PreparedCancelDelivery[] = [];
    for (const decision of targets) {
      const execution = this.executionBindingOf({
        graphId,
        attemptId: decision.attemptId,
      });
      // NO PORT, NO EFFECT ROW. A host that cannot hand the cancel to any platform records
      // nothing on the effect ledger: there is no delivery to resume, the trusted INTENT is
      // already durable as the control decision, and the execution stays visible through its
      // dispatch effect. The report says so per attempt.
      if (port === undefined) {
        prepared.push(
          Object.freeze({
            kind: "reported" as const,
            entry: cancelDeliveryEntry(
              graphId,
              decision,
              execution,
              "unsupported",
              "this host installs no platform cancel port " +
              "(OutcomeHostOptions.cancelExecution), so the cancel intent was NOT handed to " +
              "any platform and NO cancel effect was recorded: the execution stays visible " +
              "and is not reported as cancelled",
            ),
          }),
        );
        continue;
      }
      const intent: OutcomeCancelIntentInput = Object.freeze({
        graphId,
        nodeId: decision.nodeId,
        attemptId: decision.attemptId,
        reason: decision.reason,
        requestedAt: at,
        ...(execution === undefined ? {} : { execution }),
      });
      try {
        // STEP 1 — the durable intent, committed before any platform call.
        ledger.runInTransaction((tx) => {
          recordCancelIntent(tx, intent);
        });
      } catch (error) {
        prepared.push(
          Object.freeze({
            kind: "reported" as const,
            entry: cancelDeliveryEntry(
              graphId,
              decision,
              execution,
              "blocked",
              "the durable cancel intent could NOT be recorded, so nothing was handed to the " +
              "platform for this attempt and no cancellation was substantiated (" +
              errorText(error) +
              ")",
            ),
          }),
        );
        continue;
      }
      let step: OutcomeCancelRequestStep;
      try {
        // STEP 2 — the request transition, and the durable-state probe.
        step = ledger.runInTransaction((tx) =>
          markCancelRequested(tx, graphId, decision.attemptId),
        );
      } catch (error) {
        prepared.push(
          Object.freeze({
            kind: "reported" as const,
            entry: cancelDeliveryEntry(
              graphId,
              decision,
              execution,
              "blocked",
              "the cancel intent could not be moved to its request step, so the platform was " +
              "not asked and nothing was substantiated (" +
              errorText(error) +
              ")",
            ),
          }),
        );
        continue;
      }
      prepared.push(Object.freeze({ kind: "ready" as const, decision, execution, step, port }));
    }
    // STEPS 3/4 — ask the platform for every attempt whose cancel is not already confirmed, and
    // record ONLY a substantiated confirmation. The asks overlap; the entries keep decision order.
    const entries = await Promise.all(
      prepared.map(async (item): Promise<OutcomeCancelDeliveryEntry> => {
        if (item.kind === "reported") return item.entry;
        const ask = item.port;
        if (item.step.kind === "already-confirmed") {
          return cancelDeliveryEntry(
            graphId,
            item.decision,
            item.execution,
            "confirmed",
            "the durable cancel effect is done: a previous delivery recorded the platform's " +
            "confirmation for this attempt, so the platform was not asked again and the fact " +
            "was not rewound",
          );
        }
        const foreign =
          item.step.kind === "unexpected-terminal"
            ? " (the durable cancel effect is terminal '" +
            item.step.status +
            "', a state this build never writes for a cancel — it is NOT read as a confirmation)"
            : "";
        const invocation = this.originOf(graphId);
        const probe: OutcomeExecutionCancelProbe = Object.freeze({
          effect: dispatchEffectKeyOf(graphId, item.decision.attemptId),
          nodeId: item.decision.nodeId,
          reason: item.decision.reason,
          ...(invocation === undefined ? {} : { invocation }),
          ...(item.execution === undefined ? {} : { execution: item.execution }),
        });
        let answer: OutcomeExecutionCancelAnswer;
        try {
          answer = await ask.cancel(probe);
        } catch (error) {
          answer = Object.freeze({
            kind: "unsupported" as const,
            reason:
              "the platform cancel port threw, so nothing was substantiated and the execution " +
              "stays visible (" +
              errorText(error) +
              ")",
          });
        }
        if (answer.kind !== "confirmed") {
          return cancelDeliveryEntry(
            graphId,
            item.decision,
            item.execution,
            answer.kind,
            (answer.kind === "requested"
              ? "the platform was handed the cancel and has NOT confirmed it: "
              : "the platform offers no cancellation surface for this execution: ") +
            answer.reason +
            foreign +
            (answer.kind === "requested"
              ? "; the execution stays visible and unsettled"
              : ""),
          );
        }
        let durability = "";
        try {
          const verdict = ledger.runInTransaction((tx) =>
            confirmCancelIntent(tx, graphId, item.decision.attemptId),
          );
          if (verdict.kind === "refused" || verdict.kind === "missing") {
            durability =
              " (the durable cancel effect answered '" + verdict.kind + "' to the confirmation)";
          }
        } catch (error) {
          durability =
            " (recording the confirmation on the cancel effect failed: " +
            errorText(error) +
            ")";
        }
        return cancelDeliveryEntry(
          graphId,
          item.decision,
          item.execution,
          "confirmed",
          "the platform substantiated the cancellation: " + answer.reason + durability,
        );
      }),
    );
    await this.cascadeCancelForAttempts(
      graphId,
      childReclaimDecisions.map(decision => ({
        execution: this.executionBindingOf({ graphId, attemptId: decision.attemptId }),
        reason: decision.reason,
      })),
      options,
      visited,
    );
    return Object.freeze({
      graphId,
      ...(runId === undefined ? {} : { runId }),
      entries: Object.freeze(entries),
    });
  }

  private async reclaimChildrenForGraph(graphId: string): Promise<void> {
    if (this.closed || !this.workerSessionOf) return;
    let ledger: SqliteAcceptanceLedger;
    try {
      ledger = (await this.runtimeFor(graphId)).ledger;
    } catch {
      return;
    }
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
      await this.deliverCancelIntents(graphId);
      return result;
    } finally { if (store !== this.sharedStore) store.close(); }
  }

  async recordBudgetUsage(
    graphId: string,
    report: OutcomeBudgetUsageReport,
  ): Promise<OutcomeBudgetUsageOutcome> {
    this.assertOpen();
    try {
      const { runtime } = await this.runtimeFor(graphId);
      return runtime.recordUsage(report);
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
    try {
      const { runtime } = await this.runtimeFor(graphId);
      return runtime.budgetReport(runId);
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
    this.runtimes.close();
    this.bridges.clear();
    this.releaseWorkerReadStore();
    // The host is the ONLY owner of these three long-lived capabilities, and
    // EACH holds a borrow on the same GraphStore connection: the store's shared
    // connection map closes the database only when the LAST borrow returns, so
    // a host that released fewer than all three would leave the file open for
    // the life of the process. That is invisible where unlinking an open file
    // succeeds, and an observable leak where it does not (Windows: EBUSY on
    // every teardown), so releasing all three here is exactly this call's job.
    // No callee is reachable from anywhere else once the host is closed.
    //
    // One guard per capability, in the file's own style: a release failure
    // cannot replace the caller's own outcome, and closing an already-closed
    // store is not a host failure.
    try {
      this.vault.close();
    } catch {
      // The vault's borrow stays outstanding; that is not a close failure.
    }
    try {
      this.executions.close();
    } catch {
      // The index's borrow stays outstanding; that is not a close failure.
    }
    try {
      this.origins.close();
    } catch {
      // The origin record's borrow stays outstanding; not a close failure.
    }
    // The memory-mode capabilities share ONE private store; releasing it here
    // is what keeps the host's process-only records from outliving the host.
    // In file mode it is undefined and the three releases above are the whole job.
    try {
      this.sharedStore?.close();
    } catch {
      // Closing an already-closed store is not a host failure.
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

/**
 * One cancel delivery entry, shaped so no field is ever invented (P3 cancel).
 *
 * The execution id is the platform's own, present exactly when the host could name one; the reason
 * never quotes a credential (no cancel probe carries one).
 */
function cancelDeliveryEntry(
  graphId: string,
  decision: ControlDecisionRecord,
  execution: HostExecutionIdentity | undefined,
  state: OutcomeCancelDeliveryEntry["state"],
  reason: string,
): OutcomeCancelDeliveryEntry {
  return Object.freeze({
    graphId,
    nodeId: decision.nodeId,
    attemptId: decision.attemptId,
    effectId: cancelEffectIdOf(decision.attemptId),
    state,
    ...(execution === undefined ? {} : { executionId: execution.executionId }),
    ...(execution?.taskId === undefined ? {} : { taskId: execution.taskId }),
    reason,
  });
}

/**
 * The node one unsettled DISPATCH effect names, taken from the READ dispatch
 * TARGET the caller decoded with the runtime's own reader (P3 item 1, F-05).
 *
 * The parameter is the target, not the effect: a payload is read ONCE, by
 * `readDispatchRequest`, and everything downstream answers from that reading —
 * so no second, laxer parse of the same row can disagree with it. The sweep
 * only needs the node a controlled run's unconfirmed execution belongs to, and
 * a payload the reader refused contributes no node id — the attempt and the
 * effect still name the external work, so nothing is hidden by the absence. The
 * node is never inferred from an attempt id.
 */
function effectNodeIdOf(target: OutcomeDispatchTarget): string {
  return target.nodeId;
}

/**
 * Why one awaited execution could not be watched (F4), in the platform's own
 * words when it has any: a running execution has nothing more to say, a failed
 * one says how it ended, and an unanswerable one carries its reason.
 */
function describeUnwatched(
  entry: OutcomeHostAwaitingCompletion,
  observation: HostExecutionObservation,
): string {
  if (observation.kind === "failed") {
    return (
      "the platform reports this execution ENDED without reaching its authorized outcome (" +
      observation.reason +
      "), so there is nothing left to watch and the durable failure decision belongs to the " +
      "control path"
    );
  }
  if (observation.kind === "running") {
    return (
      "the platform reports this execution still running and offers no watch to re-establish " +
      "for it in this process, so it stays in the sweep's awaiting inventory"
    );
  }
  if (observation.kind === "completed") {
    // Unreachable through retainAwaitingCompletions (a completed read settles),
    // kept total so the wording never falls through to the unknown branch.
    return "the platform reports this execution COMPLETE";
  }
  return (
    "the platform cannot say whether this execution has ended (" +
    observation.reason +
    "), so no observation is established and the attempt stays unsettled"
  );
}

/**
 * A NEGATIVE finished-attempt report, shaped so no field is ever invented: the
 * attempt is named, the reason says what stands in the way, and the refusals
 * are the runtime's own words when a channel refused BY NAME (never a
 * synthesized code).
 */
function unfinishedAttempt(
  attemptId: string,
  input: {
    readonly nodeId?: string;
    readonly reason: string;
    readonly refusals?: readonly OutcomeRuntimeRefusal[];
  },
): HostFinishedAttemptReport {
  return Object.freeze({
    kind: "unsettled" as const,
    attemptId,
    ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
    reason: input.reason,
    refusals: Object.freeze([...(input.refusals ?? [])]),
  });
}

/**
 * The node the PLAN'S OWN channel got far enough to name, or `undefined`.
 *
 * A completion report names the node exactly when it resolved a binding
 * (`settled`) or resolved one and could not authenticate it
 * (`unauthenticated`); `unbound` deliberately names none, because there was no
 * record to read a node from and parsing one out of an attempt id is exactly
 * what that report refuses to do.
 */
function boundNodeIdOf(report: HostCompletionReport): string | undefined {
  return report.kind === "settled" || report.kind === "unauthenticated"
    ? report.nodeId
    : undefined;
}

/**
 * WHY THE PLAN'S OWN COMPLETION CHANNEL DID NOT SETTLE, in that channel's own
 * words — the reason a derived-channel report carries beside its own answer, so
 * a reader never sees "no outcome" without seeing why the pinned authorization
 * did not apply.
 */
function describeCompletionMiss(report: HostCompletionReport): string {
  if (report.kind === "unbound") {
    return (
      "the completion channel holds no delivery binding for the attempt: " +
      report.reason
    );
  }
  if (report.kind === "unauthenticated") {
    return "the completion could not be authenticated: " + report.reason;
  }
  switch (report.settlement.kind) {
    case "refused":
      return (
        "the completion was REFUSED before anything was written [" +
        report.settlement.refusals.map((refusal) => refusal.code).join(",") +
        "]"
      );
    case "rejected":
      return (
        "the completion of the pinned outcome " +
        JSON.stringify(report.settlement.completion.outcomeId) +
        " was REJECTED by a declared acceptance gate"
      );
    case "not-committed":
      return (
        "the completion was NOT COMMITTED (" + report.settlement.verdict + ")"
      );
    case "accepted":
      // Unreachable through the entry that asks (an accepted completion IS the
      // report), kept total so the wording never falls through.
      return "the completion was accepted";
  }
}

/**
 * Read the platform's last-turn answer TOTALLY: a port that THROWS has not
 * answered, so it becomes `unavailable` carrying the thrown text — never a
 * settlement, and never a repaired reading.
 */
function readDerivedOutcome(
  port: HostDerivedOutcomePort,
  execution: HostExecutionIdentity,
): HostDerivedOutcome {
  try {
    return port(execution);
  } catch (error) {
    return Object.freeze({
      kind: "unavailable" as const,
      reason:
        "the platform's last-turn reading port threw for execution " +
        JSON.stringify(execution.executionId) +
        " (" +
        errorText(error) +
        ")",
    });
  }
}

/**
 * WHAT ONE SETTLED "THE EXECUTION ENDED" REPORT ESTABLISHED, as the sweep's own
 * report word: the plan's completion channel keeps the decision word it always
 * had (`accepted`, the only completion outcome reported as settled), and the
 * worker-declared channel is named `derived` so a reader can tell WHICH channel
 * settled the attempt without reading the receipt.
 */
function describeFinishedAttempt(
  report: Extract<HostFinishedAttemptReport, { kind: "settled" }>,
): string {
  return report.channel === "completion" ? report.settlement.kind : "derived";
}

/**
 * One caught value from the watch channel, described without quoting a platform
 * message wholesale: the watch port is handed an execution id and no
 * credential, and its failure is a diagnostic — not a channel for arbitrary
 * host text.
 */
function describeWatchFailure(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}
