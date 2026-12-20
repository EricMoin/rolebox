import type { GraphToolName } from "./tool-binding.ts";
import type { OutcomeCancelDeliveryEntry } from "./cancel-types.ts";
import type { WorkerToolPresentation } from "../domain/worker-tools.ts";
import type { HostDispatchDelivery, HostDispatchInvocation } from "./dispatch-host.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { HostCompletionSettlement } from "./completion-bridge.ts";
import type { HostDerivedSettlement } from "../outcome/host-derived.ts";
import type { CredentialStoreIdentity, DurableCredentialStore } from "../outcome/credential-isolation.ts";
import type { OutcomeRuntimeRefusal } from "../outcome/runtime.ts";
import type { OutcomeEffectDivergence } from "../outcome/runtime.ts";
import type { OutcomeExecutionQuery } from "../outcome/dispatch-effects.ts";
import type { OutcomeExecutionCancellation, OutcomeCancelRequestStep } from "../outcome/cancel.ts";
import type { ControlDecisionRecord } from "../ledger/types.ts";
import type { ValidatorRegistry } from "../outcome/validators.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";

// ── Options and result shapes ───────────────────────────────────────────────

/** How long the host's vault, execution index and invocation origins outlive the process. */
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
   * The workspace root. Used only as the default {@link artifactRoot} when
   * that option is omitted; it is NOT where the graph store lives (see
   * {@link storeRoot}).
   */
  readonly workspaceDir: string;
  /**
   * The HOST-owned root holding the single graph store: declared definitions
   * and plans, acceptance/ledger state, and the credential-vault, execution
   * index and invocation-origin records. Deliberately NOT the workspace by
   * default — see `credential-vault.ts` for the boundary this root can and
   * cannot give.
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
   * Where a dispatch publishes the input files its worker reads. Defaults to
   * `<storeRoot>/input-deliveries`.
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
  /**
   * Durability of the host's capability records (credential vault, execution
   * index and invocation origins). Defaults to `"file"` (restart-recoverable);
   * `"memory"` keeps those records in one private in-memory store. The graph
   * store under {@link storeRoot} is unaffected.
   */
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
   * Whether this host DECLARES the invocation-identity capability to the run
   * path. Defaults to `true`.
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
   * leaves the worker binding unenabled.
   */
  readonly workerSessionOf?: (execution: HostExecutionIdentity) => string | undefined;
  /**
   * THE PLATFORM'S OWN ANSWER ABOUT A CONFIRMED EXECUTION.
   *
   * A restart rebuilds the completion binding from the persisted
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
   * A FAILED END IS NOT A COMPLETION. An execution the platform reports over
   * WITHOUT reaching its authorized outcome (`failed`) is NEVER settled on this
   * channel: inventing a successful outcome for a run that crashed would be
   * exactly the fabrication the plan forbids. The attempt is reported unsettled
   * instead.
   *
   * INSTALLED BY BOTH SHIPPED ENTRIES. dsh cannot read a run's outcome
   * after the process that held it exited (its child listing encodes no durable
   * outcome), so the dsh port answers `unknown` with that reason; Pi reads the
   * dispatch manager's own task record. A host that installs no port at all
   * still gets the honest `unknown` and a per-effect refusal — never
   * "resumed-and-fine" while an execution's fate is unknown.
   */
  readonly observeExecution?: HostExecutionObservationPort;
  /**
   * THE PLATFORM'S READING OF A FINISHED EXECUTION'S OWN LAST TURN.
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
   * THE PLATFORM'S OWN ANSWER ABOUT ONE DISPATCH EFFECT.
   *
   * The question the runtime's crash-window reconciliation asks: whether an
   * execution exists for a stable effect id whose create outcome was never
   * confirmed — and, when one does, WHICH execution. The port is reached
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
   * WHERE THE HOST RE-SUBSCRIBES TO AN EXECUTION IT IS STILL WAITING ON.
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
   * THE PLATFORM'S CANCEL SURFACE.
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
   * window — an unconfirmed external task must stay visible.
   */
  readonly cancelExecution?: OutcomeExecutionCancellation;
}

/** Optional filters for the boot recovery sweep. */
export interface OutcomeHostRecoveryOptions {
  /**
   * When provided, only graphs whose recorded invocation origin belongs to
   * this session-id set are recovered. Omitted keeps the unfiltered sweep.
   */
  readonly sessionIds?: ReadonlySet<string>;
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
 *   unsettled attempt and is NEVER settled as a completion: fabricating a
 *   successful outcome would claim an end the execution never reached;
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
 * WHAT THE PLATFORM READ FROM ONE FINISHED EXECUTION'S OWN LAST TURN.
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
 * waiting on.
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

/** How the host re-subscribes to one awaited execution. */
export type HostCompletionWatchPort = (
  entry: OutcomeHostAwaitingCompletion,
  onEnded: () => void,
) => HostCompletionWatchVerdict;

/**
 * One confirmed execution the host could NOT re-establish a watch on.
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
 * inventory did.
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
 * WHAT THE ONE "THE EXECUTION ENDED" ENTRY ESTABLISHED.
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
 * unsettled and here is why", making an otherwise silent strand observable.
 */
export interface OutcomeHostEffectRefusal {
  readonly code: OutcomeRuntimeRefusal["code"] | "completion-unsettled";
  readonly message: string;
  readonly path?: string;
  readonly graphId: string;
}

/**
 * ONE CONFIRMED HOST EXECUTION THE SWEEP IS STILL WAITING ON.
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
   * same stable effect id (the create whose confirmation never arrived).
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
 * ONE EXECUTION OF A CONTROLLED RUN THE HOST HAS NOT CONFIRMED.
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

/** Inputs to {@link OutcomeHost.deliverCancelIntents}. */
export interface OutcomeCancelDeliveryOptions {
  /** Epoch milliseconds the intent is recorded at; defaults to this host's clock. */
  readonly at?: number;
}

/**
 * One approval request the host's boot sweep EXPIRED.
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
   * a TERMINAL host execution. `accepted` means the completion was
   * applied (or replayed) through the same acceptance core an announced
   * completion uses; `rejected` and `not-committed` mean the settlement ran
   * and the ledger decided — never that a completion was fabricated.
   */
  readonly completed: readonly string[];
  /**
   * EVERY HOST EXECUTION THIS SWEEP IS STILL WAITING ON.
   *
   * A graph is resumed as soon as its own state is continued, but an attempt
   * whose platform execution has NOT finished cannot be settled from a terminal
   * read: it is settled by the platform's LATER announcement, through the
   * durable binding the resume re-established. That only works while the host
   * keeps listening — and after a restart the process that held the platform's
   * subscription is gone. This is the inventory such a host re-subscribes to,
   * or keeps re-querying, named by the platform's own execution id: rebuilding
   * the binding must also restore the listening.
   *
   * THE EXECUTION MAY BE ONE THE LOCAL ROW NEVER CONFIRMED. An attempt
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
   * `graph:command` for each graph a TRUSTED CONTROL COMMAND stopped, read
   * from the run's durable control fact through the resume that visited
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
   * EVERY EXECUTION OF A CONTROLLED GRAPH THE HOST HAS NOT CONFIRMED:
   * the `pending` and `creating` rows behind the effects a control stop left
   * unsettled. A `creating` row may name a task the platform really started, so
   * hiding it would be exactly the false convergence the plan forbids.
   */
  readonly unconfirmedExecutions: readonly OutcomeHostUnconfirmedExecution[];
  /**
   * `graph:node:attempt:command` for every attempt this sweep ENDED through a
   * NODE-SCOPED stop — a `failure` (and, by the same predicate, a `timeout`) —
   * that claimed NO run control fact.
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
   * WHAT THE SWEEP'S CANCEL DELIVERIES ESTABLISHED, one entry per attempt a
   * run's trusted cancel intents name.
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
   * `graph:node:attempt` for every approval request this sweep EXPIRED. THE
   * BOOT IS ONE OF THE DRIVERS OF EXPIRY: a deadline is a durable fact, and a
   * workspace that restarts after a pause's deadline passed must record
   * that outcome instead of leaving the row `pending` until someone happens to
   * issue a control command. Each entry names the row whose status changed, so
   * the transition is reported rather than applied silently.
   */
  readonly expiredApprovals: readonly string[];
  /**
   * `graph:fromRunId->runId` for each graph this sweep RE-EXECUTED as a NEW RUN:
   * a run-scoped `retry` recorded the trusted order, and this sweep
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
   * graphs exist" — that is the same disagreement the boot sweep, the audit and
   * the status surface must all avoid. A store that
   * simply does not exist yet is an empty sweep and sets nothing.
   */
  readonly storeBlocked?: string;
}

export type PreparedCancelDelivery =
  | { readonly kind: "reported"; readonly entry: OutcomeCancelDeliveryEntry }
  | {
    readonly kind: "ready";
    readonly decision: ControlDecisionRecord;
    readonly execution: HostExecutionIdentity | undefined;
    readonly step: OutcomeCancelRequestStep;
    readonly port: OutcomeExecutionCancellation;
  };
