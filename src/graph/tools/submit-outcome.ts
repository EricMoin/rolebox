import { errorText } from "../../utils/error-text.ts";
import type { CompiledPlan } from "../compiler/plan.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";
import { engineStateDir } from "../persistence/paths.ts";
import {
  describeStoredReading,
  readStoredDefinition,
} from "../persistence/declared-record.ts";
import { SqliteAcceptanceLedger } from "../ledger/sqlite-ledger.ts";
import type { CommitResult } from "../ledger/types.ts";
import type {
  AcceptanceDecision,
  RequirementEvaluation,
} from "../outcome/acceptance.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchAdapter,
  type OutcomeRuntimeRefusal,
  type OutcomeSubmissionResult,
} from "../outcome/runtime.ts";
import type {
  OutcomeGraphState,
  OutcomeStop,
  OutcomeStopReason,
} from "../outcome/graph-state.ts";
import {
  credentialIsolationRefusal,
  readCredentialIsolationAdapter,
  type CredentialIsolationCapability,
} from "../outcome/credential-isolation.ts";
import {
  hostWorkerBindingRefusal,
  hostWorkerCallSessionRefusal,
  hostWorkerIdentityRefusal,
  readCurrentHostIdentity,
  readCurrentWorkerSession,
  readHostIdentityCapability,
  readHostWorkerBindingFor,
  readHostWorkerIdentityCapability,
  type HostIdentityCapability, type HostWorkerIdentityCapability,
  type HostWorkerSessionReading
} from "../outcome/host-identity.ts";
import { attemptEntryHoldingCredential } from "../outcome/attempt-credential.ts";
import {
  createValidatorRegistry,
  type ValidatorRegistry,
} from "../outcome/validators.ts";

// ── Args and result ─────────────────────────────────────────────────────────

/**
 * Arguments accepted by `graph_submit_outcome`.
 *
 * Deliberately the MINIMUM a worker may supply. There is no attempt id, no
 * submission id and no plan revision — those are runtime provenance — and the
 * payload the tool hands the runtime is built from these fields alone, so an
 * extra key on a caller's object is simply never read.
 */
export interface GraphSubmitOutcomeArgs {
  /** The declared (outcome-protocol) graph the submission belongs to. */
  readonly graph_id: string;
  /** The plan node whose outcome is claimed. */
  readonly node_id: string;
  /** The outcome id that node declares. */
  readonly outcome_id: string;
  /**
   * The attempt credential the outcome runtime issued to this worker in its
   * dispatch request, passed back verbatim.
   *
   * Optional here so a missing one is a STRUCTURED refusal
   * (`credential-missing`, path `$.credential`) rather than a schema error;
   * it is never defaulted, derived or accepted from anywhere else.
   */
  readonly credential?: string;
  /** Optional outcome payload; opaque to this boundary. */
  readonly data?: unknown;
  /** Optional artifact references the outcome's gates may require. */
  readonly evidence_refs?: readonly string[];
}

/** One acceptance requirement's outcome, as the tool reports it. */
export interface SubmitRequirementOutcome {
  readonly validator: string;
  readonly version: number;
  readonly outcome: "pass" | "fail" | "indeterminate";
  readonly reason?: string;
}

/** One structured repair diagnostic — a refusal or an unlaunchable effect. */
export interface SubmitOutcomeDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

/**
 * What `graph_submit_outcome` reports to the model.
 *
 * TWO DIFFERENT FACTS, NEVER CONFLATED: what this call EVALUATED, and what the
 * LEDGER committed. The answer is therefore a UNION OF TWO ARMS, and which arm
 * it is IS the fact:
 *
 * - {@link GraphSubmitOutcomeCommittedResult} — a decision was COMMITTED or
 *   REPLAYED (an accepted or rejected submission): `decision`, `verdict`, the
 *   attempt and submission identities and the gates' own `requirements` are all
 *   PRESENT, and `stop` (an accepted outcome that ended the run) may be; a
 *   replayed rejection also carries a stable `replayed-decision` diagnostic;
 * - {@link GraphSubmitOutcomeUnwrittenResult} — NOTHING was written: a proposal
 *   refused before any decision, or a not-committed verdict the ledger refused
 *   to settle. `refusals` is NON-EMPTY (there is always a reason to repair or a
 *   record that stands), `decision` is `never`, and the settled-run facts
 *   (`stop`, `phase`, `settled_nodes`) are absent.
 *
 * A `decision === undefined && refusals.length === 0` answer, and a `stop` with
 * no committed decision, are therefore UNREPRESENTABLE rather than forbidden by
 * a comment — while the emitted JSON keeps exactly the fields each arm writes.
 *
 * `requirements` carries the gates' own answers: the committed decision's gates
 * for an accepted or rejected submission, and this call's re-evaluation for a
 * not-committed verdict, which the ledger did not commit and which is therefore
 * evidence only, never a settlement.
 */
export interface GraphSubmitOutcomeAnswer {
  readonly graph_id: string;
  readonly node_id: string;
  readonly outcome_id: string;
  /** The plan revision resolved from the PERSISTED plan (never caller input). */
  readonly plan_revision: string;
  /** The attempt the runtime derived from its own state (never caller input). */
  readonly attempt_id?: string;
  /** The submission id the runtime derived from the proposal digest. */
  readonly submission_id?: string;
  /**
   * The ledger's verdict. `replayed` means this exact submission was already
   * committed and the PERSISTED receipt was returned; `committed` means this
   * call's decision is the one that landed; `controlled` means a trusted
   * control command had stopped the run and nothing was written (P3 item 1 —
   * the run path answers that fact as the named `control-stopped` refusal, so
   * this verdict is only ever rendered when a refusal was not the answer).
   */
  readonly verdict?: SubmitOutcomeVerdict;
  /** Why a conflict, settlement or control stop was refused, from the ledger. */
  readonly verdict_reason?: string;
  /**
   * The gates' own outcomes: the committed decision's gates for an accepted or
   * rejected submission, and this call's re-evaluation for a not-committed
   * verdict, which the ledger did not commit.
   */
  readonly requirements?: readonly SubmitRequirementOutcome[];
}

/**
 * The ledger's verdict vocabulary, as this projection renders it.
 *
 * The non-committing members are spelled here even though the RUN path answers
 * them by name before this projection is reached: the field renders the
 * LEDGER's own vocabulary, so the day one of them is answered through the
 * ledger rather than as a named refusal, the shape already carries it.
 */
export type SubmitOutcomeVerdict =
  | "committed"
  | "replayed"
  | "conflict"
  | "settled"
  | "controlled"
  // The attempt was SUPERSEDED by a trusted retry (P3 item 2): nothing was
  // written for it, and the successor attempt carries the node forward. The
  // run path answers this by name before it reaches this projection; the
  // verdict is spelled here because the ledger's own verdict vocabulary is
  // what this field renders.
  | "superseded"
  // The attempt belongs to a run a run-scoped retry SUPERSEDED (P3 item 2):
  // the closed run accepts nothing, so no receipt, accepted event, accepted
  // result or state advance was written. The run path answers this as the
  // named `run-superseded` refusal; the verdict is spelled here for the same
  // reason as the one above.
  | "run-superseded"
  // The attempt is PAUSED on a trusted approval request whose status is not
  // `approved` (P3 item 3): nothing was written. The run path answers this by
  // name before it reaches this projection (`approval-pending` /
  // `approval-rejected` / `approval-expired`), and the verdict is spelled here
  // because the ledger's own vocabulary is what this field renders.
  | "approval-blocked"
  // The attempt carries a STOPPING trusted control decision (P3 item 1): a
  // node-scoped `failure`/`timeout` (or the run-wide `cancel`/`budget-stop`)
  // ended it, so nothing was written for it while the RUN keeps executing. The
  // run path answers this as the named `attempt-stopped` refusal before it
  // reaches this projection; the verdict is spelled here for the same reason as
  // the ones above.
  | "attempt-stopped";

/**
 * The repair diagnostics of an answer that WROTE NOTHING, typed NON-EMPTY.
 *
 * "`refusals` is non-empty exactly when nothing was written" is the shape's own
 * contract, so the arm that wrote nothing carries it in the type: an empty
 * refusal list cannot be spelled here, which is what makes a successful-looking
 * answer with nothing committed unrepresentable.
 */
export type SubmitOutcomeRefusals = readonly [
  SubmitOutcomeDiagnostic,
  ...SubmitOutcomeDiagnostic[],
];

/**
 * The answer to a submission whose decision was COMMITTED, or REPLAYED from the
 * durable receipt.
 *
 * Every committed fact is REQUIRED: the attempt and submission the runtime
 * derived, the decision, the ledger's verdict and the gates' own answers. The
 * accepted-arm-only facts (`phase`, `settled_nodes`) and the stop stay optional
 * because a REJECTED decision commits a receipt and nothing else.
 */
export interface GraphSubmitOutcomeCommittedResult extends GraphSubmitOutcomeAnswer {
  /** The attempt the runtime derived from its own state (never caller input). */
  readonly attempt_id: string;
  /** The submission id the runtime derived from the proposal digest. */
  readonly submission_id: string;
  /** The decision this call COMMITTED: `accepted` or `rejected`. */
  readonly decision: "accepted" | "rejected";
  /** The ledger's verdict for a committed decision: first settlement or replay. */
  readonly verdict: SubmitOutcomeVerdict;
  /** The committed decision's gates, each with the exact identity it was run under. */
  readonly requirements: readonly SubmitRequirementOutcome[];
  /**
   * Empty for a fresh committed decision and for an accepted replay: nothing
   * was refused. A REPLAYED REJECTION carries one stable `replayed-decision`
   * diagnostic so the model can tell the persisted rejection from a fresh
   * evaluation (and this call wrote nothing).
   */
  readonly refusals: readonly SubmitOutcomeDiagnostic[];
  /** The graph phase after an accepted decision. */
  readonly phase?: string;
  /** Nodes settled in the resulting state. */
  readonly settled_nodes?: readonly string[];
  /**
   * Present exactly when the accepted outcome STOPPED the run: the declared hard
   * limit it hit, the round it had reached and the cap itself. The outcome was
   * still accepted (so `decision` is `accepted`) — the stop is why the graph can
   * go no further, and no successor was dispatched. A submission to a stopped
   * graph is refused with `graph-stopped` in `refusals` instead.
   */
  readonly stop?: SubmitOutcomeStop;
}

/**
 * The answer to a submission that WROTE NOTHING: a proposal refused before any
 * decision, or a not-committed verdict the ledger did not settle.
 *
 * `decision` is `never` and the run-settlement facts are absent, so the ledger's
 * evaluation can never be mistaken for a committed decision — the evaluation
 * stays visible through `requirements`, and the reason nothing landed is the
 * non-empty `refusals`.
 */
export interface GraphSubmitOutcomeUnwrittenResult extends GraphSubmitOutcomeAnswer {
  /**
   * ABSENT by this arm: a not-committed verdict and a pre-decision refusal both
   * wrote nothing, and rendering an evaluation here is exactly how a submission
   * refused as already settled once read as a newly accepted one.
   */
  readonly decision?: never;
  /** Structured repair diagnostics; NON-EMPTY, because nothing was written. */
  readonly refusals: SubmitOutcomeRefusals;
  /** Never on this arm: no accepted decision ran, so no state advanced. */
  readonly phase?: never;
  readonly settled_nodes?: never;
  readonly stop?: never;
}

/** What `graph_submit_outcome` reports to the model; see the two arms above. */
export type GraphSubmitOutcomeResult =
  | GraphSubmitOutcomeCommittedResult
  | GraphSubmitOutcomeUnwrittenResult;

/** One stranded pending node of an `unreachable-pending-node` stop. */
export interface SubmitOutcomeBlockedNode {
  /** The pending node that can never be dispatched. */
  readonly node_id: string;
  /** The feeder(s) its join waits for that can never arrive. */
  readonly blocked_feeders: readonly string[];
}

/**
 * One `loop-exhausted` stop as the tool reports it: the declared hard cap the
 * continuation would have exceeded, and the round it had reached.
 */
export interface SubmitOutcomeLoopExhaustedStop {
  readonly reason: "loop-exhausted";
  /** The declared loop group whose cap binds. */
  readonly loop_group_id: string;
  /** The node whose accepted outcome could not continue. */
  readonly node_id: string;
  /** The continuation outcome that asked for the refused round. */
  readonly outcome_id: string;
  /** The attempt of `node_id` that the outcome settled. */
  readonly attempt_id: string;
  /** Continuations the group took, equal to the cap. */
  readonly traversals: number;
  /** The declared hard cap the round would have exceeded. */
  readonly max_traversals: number;
  /** Epoch milliseconds the stop was committed at. */
  readonly stopped_at: number;
  /** A reason this one does not define carries NOTHING: `progress-stalled`'s baseline is absent here. */
  readonly blocked_nodes?: never;
  readonly unchanged?: never;
  readonly max_unchanged?: never;
  readonly evaluator?: never;
  readonly evaluator_version?: never;
  readonly subject?: never;
  readonly baseline?: never;
  readonly command?: never;
}

/**
 * One `progress-stalled` stop as the tool reports it: the bounded comparison the
 * run stood still on, and the threshold it reached.
 */
export interface SubmitOutcomeProgressStalledStop {
  readonly reason: "progress-stalled";
  readonly loop_group_id: string;
  readonly node_id: string;
  readonly outcome_id: string;
  readonly attempt_id: string;
  /** Consecutive unchanged comparisons, equal to the threshold. */
  readonly unchanged: number;
  /** The declared stagnation threshold. */
  readonly max_unchanged: number;
  /** The comparison semantics the baseline was recorded under. */
  readonly evaluator: string;
  /** The exact version of that evaluator. */
  readonly evaluator_version: number;
  /** The comparison object (an outcome-data field). */
  readonly subject: string;
  /** The bounded revision token the run stood still on. */
  readonly baseline: string;
  readonly stopped_at: number;
  /** A reason this one does not define carries NOTHING: a traversal count is absent here. */
  readonly blocked_nodes?: never;
  readonly traversals?: never;
  readonly max_traversals?: never;
  readonly command?: never;
}

/**
 * One `unreachable-pending-node` stop as the tool reports it: each stranded
 * pending node and the feeder(s) of it that can never arrive.
 *
 * It names no group, no outcome and no attempt — no round was refused and no
 * outcome is at fault — so those fields are `never` here rather than filled
 * with invented ids.
 */
export interface SubmitOutcomeUnreachablePendingNodeStop {
  readonly reason: "unreachable-pending-node";
  /** Each stranded PENDING node, and the feeder(s) of it that can never arrive. */
  readonly blocked_nodes: readonly SubmitOutcomeBlockedNode[];
  /** Epoch milliseconds the stop was committed at. */
  readonly stopped_at: number;
  readonly loop_group_id?: never;
  readonly node_id?: never;
  readonly outcome_id?: never;
  readonly attempt_id?: never;
  readonly traversals?: never;
  readonly max_traversals?: never;
  readonly unchanged?: never;
  readonly max_unchanged?: never;
  readonly evaluator?: never;
  readonly evaluator_version?: never;
  readonly subject?: never;
  readonly baseline?: never;
  readonly command?: never;
}

/**
 * A run-wide trusted control command stopped the run: the state names the
 * command and when it stopped. A submission never produces this stop (a
 * stopped run refuses submissions before any advance), so it is projected for
 * completeness of the closed vocabulary only.
 */
export interface SubmitOutcomeControlStoppedStop {
  readonly reason: "control-stopped";
  readonly command: "cancel" | "budget-stop";
  readonly stopped_at: number;
  readonly loop_group_id?: never;
  readonly node_id?: never;
  readonly outcome_id?: never;
  readonly attempt_id?: never;
  readonly traversals?: never;
  readonly max_traversals?: never;
  readonly unchanged?: never;
  readonly max_unchanged?: never;
  readonly evaluator?: never;
  readonly evaluator_version?: never;
  readonly subject?: never;
  readonly baseline?: never;
  readonly blocked_nodes?: never;
}

/**
 * One stop as the tool reports it, in the tool's snake_case surface,
 * discriminated on `reason`.
 *
 * It MIRRORS `OutcomeStop` (`state-model.ts`), the closed union the run state
 * itself persists: the fields a reason defines are REQUIRED on its arm, and the
 * ones it does not define are `never` — declared rather than omitted so a
 * consumer that reads one through the union still type-checks and answers
 * `undefined`, exactly as an absent field does — so a projection the tool never
 * produces cannot be written. `reason` comes from the closed vocabulary
 * `OUTCOME_STOP_REASONS` owns; the fields a reason does not define are ABSENT
 * rather than reported as zero, and the arms say so.
 */
export type SubmitOutcomeStop =
  | SubmitOutcomeLoopExhaustedStop
  | SubmitOutcomeProgressStalledStop
  | SubmitOutcomeUnreachablePendingNodeStop
  | SubmitOutcomeControlStoppedStop;

type AssertNever<T extends never> = T;
/** The projection and the persisted union cannot drift: every reason has an arm. */
type _EveryStopReasonHasAProjection = AssertNever<
  Exclude<OutcomeStopReason, SubmitOutcomeStop["reason"]>
>;
/** …and every arm's reason is one the persisted union defines. */
type _EveryProjectionIsAStopReason = AssertNever<
  Exclude<SubmitOutcomeStop["reason"], OutcomeStopReason>
>;

// ── Refusals at the tool boundary ───────────────────────────────────────────

/** Why the tool could not even address the submission. Stable identifiers. */
export type OutcomeSubmitRefusalReason =
  /** No declared graph holds the id — this ingress serves declared graphs only. */
  | "unknown-graph"
  /** The graph is declared in memory only: its plan never reached the store. */
  | "plan-not-persisted"
  /** The persisted record could not be read as this build's declared plan. */
  | "unreadable-plan"
  /** No state directory is configured, so the ledger has no place to live. */
  | "no-state-directory"
  /**
   * This process holds no readable HOST credential-isolation capability (D7):
   * the credential a submission is checked against has to be stored and
   * delivered by the host, so the ingress refuses before it opens a ledger
   * rather than resolving against a capability it does not have.
   */
  | "credential-isolation-unavailable"
  /**
   * This process holds NO dispatch adapter (D8). A dispatch intent has to go
   * somewhere, and a no-op dispatcher would let the run record an execution
   * nobody started (and hand no worker its attempt credential), so the ingress
   * refuses BEFORE it opens a ledger rather than simulating success.
   */
  | "dispatch-unavailable"
  /**
   * This process was handed an UNREADABLE host identity capability (D9). A
   * declared identity constraint is never downgraded to an unconstrained
   * submission, so the ingress refuses BEFORE it opens a ledger; a host that
   * declares no identity capability at all is unaffected (nothing is checked).
   */
  | "host-identity-unavailable";

/**
 * A submission the TOOL cannot address — as opposed to one the runtime refuses.
 *
 * This is a typed error rather than a result because it is not repairable by
 * editing the submission: the caller named a graph this ingress does not serve,
 * or the store is not configured. It is thrown BEFORE a ledger is opened, so a
 * refusal here writes nothing at all. The registered tool catches it and renders
 * it as `graph_submit_outcome failed: <message>`.
 */
export class OutcomeSubmissionRefusedError extends Error {
  readonly reason: OutcomeSubmitRefusalReason;
  readonly graphId: string;

  constructor(reason: OutcomeSubmitRefusalReason, graphId: string, message: string) {
    super(message);
    this.name = "OutcomeSubmissionRefusedError";
    this.reason = reason;
    this.graphId = graphId;
  }
}

// ── Target resolution ───────────────────────────────────────────────────────

/** Where a submission is addressed, as the toolset knows it. */
export interface SubmitOutcomeTarget {
  /** The workspace whose `.rolebox/state` holds the graph's records. */
  readonly workspaceDir: string | undefined;
  readonly graphId: string;
  /** Whether THIS toolset holds the id as a declared (outcome-protocol) graph. */
  readonly declaredInMemory: boolean;
}

/**
 * Resolve the STORED compiled plan of a declared graph, or refuse by name.
 *
 * Order is deliberate:
 * 1. the store's own verdict and the graph's definition are classified
 *    (absent / declared / unreadable) so each case gets its own reason;
 * 2. the stored definition is decoded through `persistence/declared-record.ts`
 *    — the strict v3 front end, the declaration digest, and the persisted-plan
 *    gate (executability, topology, contracts, node bindings, plan revision) —
 *    and a definition that fails any of them is refused rather than partially
 *    trusted.
 *
 * The plan comes from the STORE. The retired per-graph v2 container is never
 * read here, and a store this build may not read (`unsupported` / `corrupt`,
 * including a root that still holds a retired container) is refused by name
 * rather than answered as "no such graph" — which is what would let a
 * submission be judged against a plan nobody could verify.
 *
 * The declaration is never an input: there is no path here that compiles
 * anything.
 */
function resolvePersistedPlan(
  target: SubmitOutcomeTarget,
  storeDirectory: string | undefined,
): { readonly plan: CompiledPlan; readonly storeDirectory: string } {
  const { graphId } = target;
  if (storeDirectory === undefined) {
    throw new OutcomeSubmissionRefusedError(
      "no-state-directory",
      graphId,
      `graph_submit_outcome refused: no state directory is configured, so graph "${graphId}"` +
      " has no graph store to hold its compiled plan and no acceptance ledger to" +
      " commit an outcome into. Construct the toolset with a stateDir.",
    );
  }
  // ONE store read decides every branch: the store's own verdict, the definition
  // row and the plan all come from the same call, so two reads can never
  // disagree and a refusal names what is actually there.
  const reading = readStoredDefinition(storeDirectory, graphId);
  if (reading.kind === "blocked" && reading.verdict.kind === "absent") {
    // AN ABSENT STORE IS ABSENT: nothing was ever declared under this id here.
    // (No store and no retired record beside it is the one reading a caller may
    // start a graph from; every other verdict is a refusal below.)
    throw new OutcomeSubmissionRefusedError(
      target.declaredInMemory ? "plan-not-persisted" : "unknown-graph",
      graphId,
      target.declaredInMemory
        ? `graph_submit_outcome refused: graph "${graphId}" is declared in memory but its` +
        " definition never reached the graph store, so the outcome state has nowhere durable" +
        " to live. Declare it with a graph store configured and submit again."
        : `graph_submit_outcome refused: graph "${graphId}" is not a declared` +
        " (outcome-protocol) graph. This ingress serves declared graphs; call" +
        " graph_declare first.",
    );
  }
  if (reading.kind !== "ok") {
    throw new OutcomeSubmissionRefusedError(
      "unreadable-plan",
      graphId,
      `graph_submit_outcome refused: the stored record of graph "${graphId}" could not be` +
      ` read (${describeStoredReading(reading)}). A declared graph is the only kind this` +
      " ingress accepts, and it is never guessed at or overwritten.",
    );
  }
  return { plan: reading.declared.plan, storeDirectory };
}

// ── The submission ──────────────────────────────────────────────────────────

/** Everything the ingress needs besides the target and the args. */
export interface SubmitOutcomeDeps {
  /**
   * Where a launched successor dispatch goes — the HOST dispatch adapter (D8),
   * with the create channel and the execution query.
   *
   * REQUIRED IN PRACTICE: without one this ingress refuses
   * (`dispatch-unavailable`) before it opens a ledger. A bare seam is accepted
   * as the degenerate adapter (it can create but cannot be queried); a recovery
   * that needs the query reports the effect instead of re-issuing a create.
   */
  readonly dispatch?: OutcomeDispatchAdapter;
  /** The installed validator implementations the plan's gates resolve against. */
  readonly validators?: ValidatorRegistry;
  /**
   * The HOST-INSTALLED completion-policy capability (D6). A persisted plan
   * that pins a natural-completion authorization is corroborated against it
   * before the submission is judged; without it such a plan is refused with
   * `completion-policy-unavailable` and nothing is written. A plan that pins
   * none does not need it.
   */
  readonly completionPolicies?: CompletionPolicyRegistry;
  /**
   * The HOST's credential-isolation capability (D7) — the production
   * enablement condition of this ingress, exactly as it is of the runtime.
   *
   * WITHOUT it this ingress refuses (`credential-isolation-unavailable`)
   * BEFORE it opens a ledger: the compiled plan would still be read, but the
   * credential itself is the host's to store and deliver, so nothing is opened
   * and nothing is written. With it, the ledger is opened at the adapter's
   * declared `credentialStoreRoot` instead of the workspace default.
   */
  readonly credentialIsolation?: CredentialIsolationCapability;
  /**
   * The HOST's identity capability, in ONE of two readable shapes:
   *
   * - the WORKER-identity capability — what the shipped entries inject. The
   *   submission is authenticated HERE, before the acceptance core: the
   *   session the host attributes to THIS call must be the child session the
   *   platform created for the attempt's worker, and an attempt with no
   *   confirmed binding is refused rather than settled on its credential
   *   alone. The capability is NOT threaded to the runtime (the two shapes are
   *   told apart by the reader, and the declaring-invocation check is a
   *   different subject).
   * - the strict version-1 invocation identity (D9) — threaded to the runtime
   *   unchanged. It is the ADDITIONAL constraint on top of the bearer
   *   credential: an attempt dispatched under a host identity is settled only
   *   by a submission the host attributes to the same invocation.
   *
   * OMITTED is legal for both and is the pre-existing behavior — nothing is
   * recorded and nothing is checked — while a value this build CANNOT READ
   * refuses the ingress before a ledger is opened
   * (`host-identity-unavailable`), because dropping a declared constraint
   * silently is the one outcome this rule must not produce.
   */
  readonly hostIdentity?: HostIdentityCapability;
  /**
   * The session THIS call arrives from, as the tool facade captured it
   * SYNCHRONOUSLY from the platform's own invocation context
   * (`context.sessionID`), never from a tool argument and never from a value a
   * caller can name.
   *
   * THE CALL'S OWN CONTEXT IS THE AUTHENTICATION FACT (P2 item 2, §3.2). The
   * worker check compares this value with the child session the host confirmed
   * it dispatched the attempt AS. It deliberately does not read the host
   * capability's ambient `currentSession()` after an await: that holder is
   * moved per tool call, so a late read answers whichever concurrent call
   * wrote it last. The capability's answer is still consulted — ONCE,
   * synchronously, in this call's prologue — and must AGREE with this value
   * (see `invokingCallSession`).
   *
   * An absent or empty value is a call the host attributes no session to; a
   * submission from such a call is refused `host-worker-absent` rather than
   * settled on its credential alone.
   */
  readonly invokingSessionId?: string;
  /** Root every evidence reference must resolve inside. */
  readonly artifactRoot: string;
  /** The clock, in epoch milliseconds; omitted → the runtime reads `Date.now()`. */
  readonly now?: number;
}

/**
 * Submit one worker proposal to a declared graph's outcome run path.
 *
 * The proposal handed to the runtime is BUILT HERE from the args' own fields —
 * node, outcome, optional data and optional evidence references — so a caller's
 * extra keys cannot reach the proposal at all (the runtime's shape gate would
 * refuse them anyway; this boundary does not depend on that).
 *
 * The ledger is opened for the call and closed in a `finally`, so the ingress
 * neither leaks a handle nor keeps a connection alive between tool calls.
 */
export async function submitDeclaredOutcome(
  target: SubmitOutcomeTarget,
  args: GraphSubmitOutcomeArgs,
  deps: SubmitOutcomeDeps,
): Promise<GraphSubmitOutcomeResult> {
  const isolation = readCredentialIsolationAdapter(deps.credentialIsolation);
  // THE HOST CAPABILITY GATES RUN BEFORE ANY STORE IS READ OR OPENED (TC-P2-1).
  // Without a readable host credential-isolation capability (D7) this build
  // cannot keep the attempt credentials it persists out of another same-account
  // process's reach; without a host identity capability it can read (D9) it
  // must not silently drop a declared constraint; and without a dispatch
  // adapter (D8) an accepted outcome would record a dispatch nobody performed.
  // Each refusal is thrown BEFORE resolving the persisted plan or creating a
  // ledger, so it performs no store read and creates no directory or file, and
  // a deployment missing a host capability is refused by that capability even
  // for an unknown graph.
  const unprotected = credentialIsolationRefusal(deps.credentialIsolation);
  if (unprotected !== undefined) {
    throw new OutcomeSubmissionRefusedError(
      "credential-isolation-unavailable",
      target.graphId,
      "graph_submit_outcome refused [" +
      unprotected.code +
      "]: " +
      unprotected.message,
    );
  }
  // THE HOST IDENTITY GATE follows the credential gate and precedes any store
  // read. No capability at all is NOT a refusal — neither binding is then
  // enabled.
  //
  // TWO READABLE SHAPES, TWO DIFFERENT SUBJECTS: the worker-identity
  // capability (checked below, before the acceptance core) and the strict
  // D9 identity (threaded to the runtime). The reader — not a boolean, not a
  // flag — decides which one the host declared.
  const workerIdentity = readHostWorkerIdentityCapability(deps.hostIdentity);
  const unreadableHostIdentity = hostWorkerIdentityRefusal(deps.hostIdentity);
  if (unreadableHostIdentity !== undefined) {
    throw new OutcomeSubmissionRefusedError(
      "host-identity-unavailable",
      target.graphId,
      "graph_submit_outcome refused [" +
      unreadableHostIdentity.code +
      "]: " +
      unreadableHostIdentity.message,
    );
  }
  if (deps.dispatch === undefined) {
    throw new OutcomeSubmissionRefusedError(
      "dispatch-unavailable",
      target.graphId,
      "graph_submit_outcome refused [dispatch-unavailable]: no dispatch adapter is " +
      "installed for this process — a dispatch intent has to have a host that creates " +
      "the execution, and a no-op would record a dispatch nobody performed. Nothing " +
      "was submitted and no ledger was opened.",
    );
  }
  // The gate above admitted only an ABSENT or READABLE capability, so this
  // normalization only ever lifts a readable STRICT declaration: the
  // worker-identity shape has different keys and is never read as one, which
  // is what keeps the declaring-invocation check off the worker path.
  const hostIdentity = readHostIdentityCapability(deps.hostIdentity);
  // ── THE CALL'S OWN IDENTITY, CAPTURED BEFORE THE FIRST await (P2 item 2) ──
  //
  // Both facts below belong to THIS call and are read here, in its synchronous
  // prologue, before even the synchronous plan read and long before the first
  // await, so no concurrent call can move what they answer. Everything after
  // `SqliteAcceptanceLedger.create` may resume interleaved with another
  // submission, which is exactly why the checks that follow are handed the
  // captured values instead of re-reading an ambient holder:
  //
  // - `callIdentity` is the strict D9 identity this invocation is running
  //   under, read once from the host capability. The runtime records it on an
  //   attempt this submission arms and checks it against the identity an
  //   attempt recorded; without this snapshot the runtime would read the
  //   capability after the await and compare whichever invocation wrote the
  //   holder last (see `OutcomeGraphRuntime.submit`).
  // - `callScope` is the worker capability and the session this call arrives
  //   from (see `invokingCallSession`), checked against the attempt's confirmed
  //   worker binding by `workerContextRefusal`.
  //
  // Both are `undefined` when the host declared no capability of that shape,
  // and neither check then applies.
  const callIdentity =
    hostIdentity === undefined ? undefined : readCurrentHostIdentity(hostIdentity);
  const callScope =
    workerIdentity === undefined
      ? undefined
      : Object.freeze({
        capability: workerIdentity,
        session: invokingCallSession(deps.invokingSessionId, workerIdentity),
      });
  // ONE store root for the whole call: the same directory the ledger is opened
  // at is the one the definition is read from, so a plan and the acceptance it
  // licenses can never come from two different stores. Resolving the plan
  // reads the store, which is why it runs only after every capability gate
  // above has passed.
  const storeDirectory =
    isolation === undefined
      ? target.workspaceDir === undefined
        ? undefined
        : engineStateDir(target.workspaceDir)
      : isolation.credentialStoreRoot;
  const resolved = resolvePersistedPlan(target, storeDirectory);
  const plan = resolved.plan;
  const ledger = await SqliteAcceptanceLedger.create(resolved.storeDirectory);
  try {
    const runtime = new OutcomeGraphRuntime({
      plan,
      ledger,
      dispatch: deps.dispatch,
      validators: deps.validators ?? EMPTY_VALIDATORS,
      artifactRoot: deps.artifactRoot,
      ...(isolation === undefined ? {} : { credentialIsolation: isolation }),
      ...(hostIdentity === undefined ? {} : { hostIdentity }),
      ...(deps.completionPolicies === undefined
        ? {}
        : { completionPolicies: deps.completionPolicies }),
    });
    // THE WORKER-CONTEXT CHECK RUNS BEFORE THE ACCEPTANCE CORE (P2 item 2).
    // A submission must arrive from the invocation the platform created for
    // the attempt's worker; the credential, the capability scope and the
    // attempt's currency are the core's own checks and run after this. A
    // refusal here writes nothing — no receipt, no event, no state, no effect.
    if (callScope !== undefined) {
      const workerRefusal = workerContextRefusal(
        runtime,
        plan,
        args,
        callScope.capability,
        callScope.session,
      );
      if (workerRefusal !== undefined) {
        return refuseBeforeAcceptance(plan, args, workerRefusal);
      }
    }
    const proposal = {
      nodeId: args.node_id,
      outcomeId: args.outcome_id,
      ...(args.credential === undefined ? {} : { credential: args.credential }),
      ...(args.data === undefined ? {} : { data: args.data }),
      ...(args.evidence_refs === undefined
        ? {}
        : { evidenceRefs: [...args.evidence_refs] }),
    };
    // The acceptance transaction committed the run state to this store, and the
    // query paths read it from there: no second durable record is refreshed.
    // The identity is THIS call's own snapshot, not a fresh ambient read: the
    // ingress has awaited since it captured it, and a concurrent submission
    // may have moved the host holder in the meantime.
    const result = runtime.submit(proposal, deps.now, callIdentity);
    return renderResult(plan, args, result);
  } finally {
    ledger.close();
  }
}

// ── The worker-context authentication ───────────────────────────────────────

/**
 * Authenticate the invocation this submission actually arrives from against
 * what the host confirmed it dispatched the attempt AS.
 */
function workerContextRefusal(
  runtime: OutcomeGraphRuntime,
  plan: CompiledPlan,
  args: GraphSubmitOutcomeArgs,
  capability: HostWorkerIdentityCapability,
  session: HostWorkerSessionReading,
): SubmitOutcomeDiagnostic | undefined {
  if (args.credential === undefined) return undefined;
  let state: OutcomeGraphState | undefined;
  try {
    state = runtime.state();
  } catch {
    // An unreadable snapshot is the acceptance core's refusal to make, with
    // its own code and path; this check adds nothing by guessing one here.
    return undefined;
  }
  if (state === undefined) return undefined;
  const entry = attemptEntryHoldingCredential(state.nodes, args.credential);
  if (entry === undefined) return undefined;
  if (entry.nodeId !== args.node_id) return undefined;
  const attemptId = entry.attemptId;
  if (attemptId === undefined) return undefined;
  const binding = readHostWorkerBindingFor(capability, {
    graphId: plan.graphId,
    nodeId: entry.nodeId,
    attemptId,
  });
  // THE CALL'S OWN SESSION, captured before the ingress awaited. Reading the
  // capability's `currentSession()` HERE would answer whichever concurrent
  // call wrote the shared holder last, which is the cross-wiring §3.2 forbids.
  const refusal = hostWorkerBindingRefusal(binding, session);
  return refusal === undefined
    ? undefined
    : { code: refusal.code, message: refusal.message, path: refusal.path };
}

/**
 * The session ONE submission arrives from, established from the two host facts
 * that can name it — and only while they agree.
 *
 * WHY TWO FACTS. The call context carries the session the platform attributes
 * to this invocation (`SubmitOutcomeDeps.invokingSessionId`); the declared
 * worker-identity capability answers the same question through
 * `currentSession()`. They are one attribution, produced by the same host for
 * the same call, so:
 *
 * - BOTH present and equal → `identified`, and the worker binding is checked
 *   against it;
 * - the call context carries NO session → `none`, which the binding check
 *   answers `host-worker-absent` (never settled on the credential alone);
 * - the capability answers nothing, throws, is unreadable, or names a
 *   DIFFERENT session → `refused`: the host cannot say which invocation is
 *   running, and resolving that by preferring one of its two answers would
 *   pick an authentication factor instead of substantiating it.
 *
 * THE CAPABILITY IS READ SYNCHRONOUSLY, HERE, IN THE CALL'S OWN PROLOGUE.
 * The ingress calls this before its first `await`, so the holder the host moved
 * for this call is still the one in effect: a concurrent submission cannot have
 * overwritten it, and this call cannot have overwritten the other's. This is
 * the explicit threading §3.2 requires — the call's identity is captured once
 * and passed down, never re-read across an await.
 *
 * TOTAL: it never throws, and a call the host cannot place is refused by name
 * rather than guessed at.
 */
function invokingCallSession(
  fromCallContext: string | undefined,
  capability: HostWorkerIdentityCapability,
): HostWorkerSessionReading {
  const callSession =
    typeof fromCallContext === "string" && fromCallContext.length > 0
      ? fromCallContext
      : undefined;
  if (callSession === undefined) return Object.freeze({ kind: "none" as const });
  const answered = readCurrentWorkerSession(capability);
  if (answered.kind === "refused") return answered;
  if (answered.kind === "none") {
    return Object.freeze({
      kind: "refused" as const,
      refusal: hostWorkerCallSessionRefusal(callSession, undefined),
    });
  }
  if (answered.sessionId !== callSession) {
    return Object.freeze({
      kind: "refused" as const,
      refusal: hostWorkerCallSessionRefusal(callSession, answered.sessionId),
    });
  }
  return answered;
}

/**
 * The tool's answer when the ingress refuses BEFORE the acceptance core: the
 * same shape a runtime refusal renders as, with `refusals` non-empty and no
 * decision, attempt or submission — nothing ran and nothing was written.
 */
function refuseBeforeAcceptance(
  plan: CompiledPlan,
  args: GraphSubmitOutcomeArgs,
  refusal: SubmitOutcomeDiagnostic,
): GraphSubmitOutcomeResult {
  return {
    graph_id: plan.graphId,
    node_id: args.node_id,
    outcome_id: args.outcome_id,
    plan_revision: plan.planRevision,
    refusals: [refusal],
  };
}

/**
 * The validator capability used when the caller installs none: EMPTY.
 *
 * Not a silent pass — the acceptance core refuses a requirement whose exact
 * `{ validator, version }` has no registered implementation, so an empty
 * registry can only produce refusals, never an accepted gate nobody checked.
 */
const EMPTY_VALIDATORS: ValidatorRegistry = createValidatorRegistry([]);

/** Render one runtime result into the model-facing shape. */
function renderResult(
  plan: CompiledPlan,
  args: GraphSubmitOutcomeArgs,
  result: OutcomeSubmissionResult,
): GraphSubmitOutcomeResult {
  const base = {
    graph_id: plan.graphId,
    node_id: args.node_id,
    outcome_id: args.outcome_id,
    plan_revision: plan.planRevision,
  };
  if (result.kind === "refused") {
    // THE RUNTIME NEVER REFUSES WITHOUT A REASON, so the list is non-empty by
    // construction: every `refused(...)` construction names one refusal, and the
    // one that forwards a dispatch-input block forwards a list the block reader
    // only produces once it has collected one (`inputs.ts`). The head is split
    // off so the NON-EMPTY arm of the answer is built from the list itself,
    // with the same members in the same order.
    //
    // THE INVARIANT IS CHECKED AT RUNTIME (TC-P2-2), not left to the comment:
    // the runtime contract types `refusals` as a plain array, so an empty one
    // would make `first` undefined and emit a `[null]` diagnostic through JSON
    // instead of a refusable reason. The boundary renders a structured internal
    // diagnostic instead, keeping the unwritten arm genuinely non-empty.
    const diagnostics = result.refusals.map(toDiagnostic);
    if (diagnostics.length === 0) {
      return {
        ...base,
        refusals: [
          {
            code: "internal-empty-refusal",
            message:
              "graph_submit_outcome: the outcome runtime returned a refusal with no " +
              "reason, violating the non-empty refusal invariant; nothing was written " +
              "and no diagnostic was fabricated by the runtime result",
          },
        ],
      };
    }
    const [first, ...rest] = diagnostics;
    return {
      ...base,
      refusals: [first, ...rest],
    };
  }
  const decision = result.decision;
  const identity = {
    attempt_id: decision.identity.attemptId,
    submission_id: decision.identity.submissionId,
  };
  const requirements = requirementOutcomes(decision.requirements);
  if (result.kind === "not-committed") {
    // A NOT-COMMITTED VERDICT WROTE NOTHING, SO THE REPORT SAYS SO. The ledger
    // narrowed this result to a `conflict`, a `settled` or a `controlled`:
    // nothing was written for this submission — no receipt, no accepted event,
    // no accepted result, no input binding and no dispatch effect — and the
    // record already in the store stands unchanged.
    //
    // `decision` is deliberately ABSENT. It is this call's EVALUATION, not a
    // committed decision, and rendering it beside an empty `refusals` made a
    // submission refused as already settled read as a newly accepted one —
    // contradicting this shape's own contract that `refusals` is non-empty
    // exactly when nothing was written. The evaluation stays visible through
    // `requirements`, which nothing persisted.
    const verdict = result.verdict.kind;
    const reason = notCommittedReason(result.verdict);
    return {
      ...base,
      ...identity,
      verdict,
      ...(reason === undefined ? {} : { verdict_reason: reason }),
      requirements,
      refusals: [notCommittedRefusal(verdict, decision, reason)],
    };
  }
  if (result.kind === "rejected") {
    // A REPLAYED REJECTION IS NOT A COMMIT. The persisted receipt already held
    // `rejected`, so this call wrote nothing; rendering "committed" hid that
    // replay behind a fresh-looking requirements list. Carry the ledger verdict
    // and emit a stable `replayed-decision` diagnostic naming the durable
    // decision slot this call replayed.
    return {
      ...base,
      ...identity,
      decision: "rejected",
      verdict: result.replayed ? "replayed" : "committed",
      requirements,
      refusals: result.replayed
        ? [
          {
            code: "replayed-decision",
            path: "$.decision",
            message:
              "graph_submit_outcome: the durable receipt already records decision " +
              "\"rejected\" for this attempt and submission; this call replayed that " +
              "persisted decision and wrote nothing. The requirements above are this " +
              "call's fresh evaluation evidence, not a newly committed rejection — " +
              "repair the failing gate or proposal before resubmitting",
          },
        ]
        : [],
    };
  }
  return {
    ...base,
    ...identity,
    decision: "accepted",
    verdict: result.replayed ? "replayed" : "committed",
    requirements,
    refusals: [],
    phase: result.state.phase,
    settled_nodes: settledNodesOf(result.state),
    ...(result.stop === undefined ? {} : { stop: stopOf(result.stop) }),
  };
}

/** Project one persisted stop into the model-facing shape, per reason. */
function stopOf(stop: OutcomeStop): SubmitOutcomeStop {
  // A stop about a declared limit names the group, the outcome and the attempt
  // that asked for the refused round; a stop about STRANDED WORK names none of
  // them (no round was refused, no outcome is at fault), so its fields are
  // absent rather than filled with invented ids.
  if (stop.reason === "control-stopped") {
    return Object.freeze({
      reason: stop.reason,
      command: stop.command,
      stopped_at: stop.stoppedAt,
    });
  }
  if (stop.reason === "unreachable-pending-node") {
    const blocked_nodes = Object.freeze(
      Object.keys(stop.blockedNodes)
        .sort()
        .map((nodeId) =>
          Object.freeze({
            node_id: nodeId,
            blocked_feeders: stop.blockedNodes[nodeId] ?? Object.freeze([]),
          }),
        ),
    );
    return Object.freeze({
      reason: stop.reason,
      blocked_nodes,
      stopped_at: stop.stoppedAt,
    });
  }
  const base = {
    loop_group_id: stop.loopGroupId,
    node_id: stop.nodeId,
    outcome_id: stop.outcomeId,
    attempt_id: stop.attemptId,
    stopped_at: stop.stoppedAt,
  };
  if (stop.reason === "loop-exhausted") {
    return Object.freeze({
      ...base,
      reason: stop.reason,
      traversals: stop.traversals,
      max_traversals: stop.maxTraversals,
    });
  }
  return Object.freeze({
    ...base,
    reason: stop.reason,
    unchanged: stop.unchanged,
    max_unchanged: stop.maxUnchanged,
    evaluator: stop.evaluator,
    evaluator_version: stop.evaluatorVersion,
    subject: stop.subject,
    baseline: stop.baseline,
  });
}

/** Project every requirement evaluation into the model-facing shape. */
function requirementOutcomes(
  evaluations: readonly RequirementEvaluation[],
): readonly SubmitRequirementOutcome[] {
  return evaluations.map((entry) =>
    Object.freeze({
      validator: entry.requirement.id,
      version: entry.requirement.version,
      outcome: entry.outcome.kind,
      ...(entry.outcome.kind === "pass" ? {} : { reason: entry.outcome.reason }),
    }),
  );
}

/** The settled node ids of one state, in plan order. */
function settledNodesOf(state: OutcomeGraphState): readonly string[] {
  return Object.freeze(
    state.nodes.filter((node) => node.status === "settled").map((node) => node.nodeId),
  );
}

/**
 * The ledger's own reason for a NOT-COMMITTED verdict, when it carries one.
 *
 * EVERY member is named, and the `default` arm is the guard that makes a NEW
 * verdict kind a compile error here instead of a silently dropped reason: the
 * not-committed branch carries `conflict` and `settled` (`runtime.ts`), and
 * every other non-writing verdict carries the ledger's own recorded reason.
 */
function notCommittedReason(verdict: CommitResult): string | undefined {
  switch (verdict.kind) {
    case "conflict":
    case "settled":
    case "controlled":
    case "attempt-stopped":
    case "superseded":
    case "run-superseded":
    case "approval-blocked":
      return verdict.reason;
    case "committed":
    case "replayed":
      // A WRITING verdict is never NOT-COMMITTED: `committed` and `replayed`
      // are exactly the two answers that mean something was written, so this
      // projection cannot be reached with one.
      return undefined;
    default: {
      const never: never = verdict;
      return never;
    }
  }
}

/**
 * The refusal code a NOT-COMMITTED verdict renders as, in the ledger's
 * vocabulary.
 *
 * EVERY member is named, so a new verdict kind fails to compile here instead of
 * rendering as a code that names none of them.
 */
function notCommittedCode(verdict: CommitResult["kind"]): string {
  switch (verdict) {
    case "conflict":
      return "submission-conflict";
    case "settled":
      return "submission-settled";
    case "controlled":
      return "submission-controlled";
    case "attempt-stopped":
      return "submission-attempt-stopped";
    case "superseded":
      return "submission-superseded";
    case "run-superseded":
      return "submission-run-superseded";
    case "approval-blocked":
      return "submission-approval-blocked";
    case "committed":
    case "replayed":
      // A WRITING verdict is never NOT-COMMITTED, so no caller reaches this
      // code with one; the generic code is what this projection answered for
      // every other verdict before the vocabulary was enumerated.
      return "submission-not-committed";
    default: {
      const never: never = verdict;
      return never;
    }
  }
}

/**
 * The structured refusal one NOT-COMMITTED verdict renders as.
 *
 * `refusals` is non-empty exactly when nothing was written, and a not-committed
 * verdict wrote nothing. The code names the ledger's own answer so a caller can
 * branch on it exactly like any other refusal, and the message states what
 * happened to THIS call's evaluation — it was not committed, and nothing about
 * the record in the store moved.
 */
function notCommittedRefusal(
  verdict: CommitResult["kind"],
  decision: AcceptanceDecision,
  reason: string | undefined,
): SubmitOutcomeDiagnostic {
  return {
    code: notCommittedCode(verdict),
    message:
      "graph_submit_outcome: the submission for node " +
      JSON.stringify(decision.nodeId) +
      " and outcome " +
      JSON.stringify(decision.outcomeId) +
      " was NOT committed (ledger verdict " +
      JSON.stringify(verdict) +
      "). The ledger's own reason: " +
      (reason ?? "no reason was recorded") +
      ". This call's re-evaluation answered " +
      decision.kind +
      ", and the ledger did not commit that decision — nothing was written for it: no receipt, no accepted event, no accepted result, no input binding and no dispatch effect, so the record already in the store stands unchanged",
  };
}

/** Map a runtime refusal onto a tool diagnostic verbatim. */
function toDiagnostic(refusal: OutcomeRuntimeRefusal): SubmitOutcomeDiagnostic {
  return {
    code: refusal.code,
    message: refusal.message,
    ...(refusal.path === undefined ? {} : { path: refusal.path }),
  };
}
