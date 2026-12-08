import type { ApprovalGrant } from "../policy/approval-policy.ts";
import type {
  BudgetLimitKind,
  BudgetUsageAmounts,
  NodeBudgetLimits,
} from "../domain/budget.ts";
import type { AcceptedArtifact, AcceptedData } from "../domain/model.ts";

// ── Format identity ─────────────────────────────────────────────────────────

/**
 * The ledger layout this build writes.
 */
/** Format 8 adds storage identity and the approval authority pinned to each request. */
export const LEDGER_FORMAT_VERSION = 9;

// ── Records ─────────────────────────────────────────────────────────────────

/**
 * One committed decision for one logical submission.
 *
 * The triple `(graphId, attemptId, submissionId)` is the submission's stable
 * idempotency key. `proposalDigest` is the digest of the normalized proposal
 * as the protocol computed it; a repeated key with the SAME digest is a replay,
 * with a DIFFERENT digest a conflict. `decision` is terminal for the
 * submission: a rejected proposal writes its receipt but does not enter the
 * accepted-event stream and does not settle the attempt.
 */
export interface ReceiptRecord {
  readonly graphId: string;
  readonly attemptId: string;
  readonly submissionId: string;
  /** The plan revision the attempt is bound to. */
  readonly planRevision: string;
  /** Digest of the normalized proposal this decision was taken over. */
  readonly proposalDigest: string;
  readonly decision: "accepted" | "rejected";
  /** Epoch milliseconds, supplied by the caller. */
  readonly committedAt: number;
}

/**
 * One accepted outcome, appended to the accepted-event stream.
 *
 * At most ONE event may exist per `(graphId, attemptId)`: settlement is
 * single-shot, so a later submission can never overwrite the accepted result.
 * A rejected decision produces no event at all.
 */
export interface AcceptedEventRecord {
  readonly graphId: string;
  readonly attemptId: string;
  readonly submissionId: string;
  readonly planRevision: string;
  /** The accepted outcome identifier the plan routes on. */
  readonly outcomeId: string;
  /** Epoch milliseconds, supplied by the caller. */
  readonly acceptedAt: number;
}

/**
 * The lifecycle status of one effect.
 *
 * `pending` and `started` are UNSETTLED — a restart lists both, because an
 * effect a dead process left `started` still needs reconciliation. `done` and
 * `failed` are TERMINAL: a settled effect is never listed for resume and is
 * never rewound.
 */
export type EffectStatus = "pending" | "started" | "done" | "failed";

/**
 * One durable effect, keyed by `(graphId, effectId)`.
 *
 * The id is STABLE across processes (docs § "State, storage, and effects":
 * dispatch creation must support lookup/reconciliation by effect ID across the
 * crash-after-launch window). `payload` is opaque to the store, which persists
 * its JSON projection so an effect written by one process is readable by the
 * next.
 */
export interface PendingEffectRecord {
  readonly graphId: string;
  /**
   * The RUN this effect belongs to (P3 item 2, G3). Every effect is work one
   * run's state authorized, so a re-executed graph's successor run can never be
   * answered with the superseded run's rows — the run-scoped reads
   * ({@link AcceptanceLedgerTx.pendingEffects}) filter by exactly this value.
   *
   * ABSENT MEANS "THE RUN THAT IS CURRENT WHEN THIS ROW IS WRITTEN", and that is
   * a resolution the STORE performs inside the writing transaction, never a
   * default that invents a run: a write whose graph has no run identity, or
   * whose resolved run is not the graph's current run, is REFUSED by name
   * rather than filed under a run nobody can address. A reader always finds a
   * value here, because every committed row was resolved before it was written.
   */
  readonly runId?: string;
  readonly effectId: string;
  readonly attemptId: string;
  readonly kind: string;
  readonly payload: unknown;
  /** Epoch milliseconds, supplied by the caller. */
  readonly createdAt: number;
  readonly status: EffectStatus;
}

// ── Graph state ─────────────────────────────────────────────────────────────

/**
 * The largest graph-state body this ledger stores, in UTF-8 bytes.
 *
 * A state snapshot that cannot be stored must fail the transaction that would
 * have committed it rather than be truncated into a smaller, dishonest one. The
 * bound is checked BEFORE a row is written, so an oversized body rolls the
 * whole acceptance transaction back — receipt, accepted event and pending
 * effects included — and never leaves a half-committed batch.
 */
export const GRAPH_STATE_MAX_BYTES = 4_194_304;

/**
 * The persisted state snapshot of one outcome-protocol graph.
 *
 * This is the state half of the protocol's single atomic boundary
 * (docs/graph-outcome-protocol.md § "State, storage, and effects"): the runtime
 * holds a state, hands it here, and the caller's acceptance transaction writes
 * it together with the receipt, the accepted event and the pending effects.
 * There is deliberately no separate JSON file for such a graph — a state that
 * commits beside its acceptance instead of with it is exactly the failure mode
 * this record exists to remove.
 *
 * `body` is the state as the runtime holds it and the store persists its JSON
 * text; `planRevision` pins the snapshot to the compiled plan it belongs to, so
 * a state can never be read as the state of another revision. `updatedAt` is
 * epoch milliseconds supplied by the CALLER — time is an explicit input, so the
 * store never reads a clock.
 *
 * ONE row per `(graph, run)`: writing a snapshot REPLACES that run's previous
 * one (a run's current position is a value, not a log), and the replacement is
 * as atomic as the insert. A RE-EXECUTION does not replace anything: it mints a
 * NEW run whose own row is written, so the superseded run's last position stays
 * readable under its own id (P3 item 2, G3).
 */
export interface GraphStateRecord {
  readonly graphId: string;
  /**
   * The RUN whose position this snapshot records (P3 item 2, G3). A run's state
   * is written once per step and NEVER rewritten after the run is superseded:
   * re-executing a terminal graph mints a NEW run with its OWN snapshot, so the
   * superseded run's last position stays readable
   * ({@link RunControlLedger.readGraphStateOf}) instead of being overwritten by
   * the successor.
   *
   * ABSENT MEANS "THE RUN THAT IS CURRENT WHEN THIS ROW IS WRITTEN", resolved by
   * the store inside the writing transaction exactly like
   * {@link PendingEffectRecord.runId}: a graph with no run identity, or a write
   * aimed at a run that is no longer current, is REFUSED by name rather than
   * filed against a run the graph does not address any more.
   */
  readonly runId?: string;
  /** The compiled-plan revision this snapshot belongs to. */
  readonly planRevision: string;
  /** The state body; the store persists its JSON text verbatim. */
  readonly body: unknown;
  /** Epoch milliseconds, supplied by the caller. */
  readonly updatedAt: number;
}

// ── Run identity and trusted control (P3 item 1) ────────────────────────────

/**
 * The lifecycle/control commands this format can RECORD.
 *
 * The durable vocabulary is closed and spelled here (a SQL CHECK cannot import
 * a TypeScript union), and it is the same eight commands the domain's
 * `ControlCommand` names (`src/graph/domain/model.ts`). None of them is a
 * business outcome: a failure, a cancellation, a timeout, a retry, a budget
 * stop, an approval request and the two approval decisions are decided by the
 * trusted control path, never derived from a submitted payload (plan §3.4).
 *
 * WHY THE APPROVAL COMMANDS ARE PART OF THIS VOCABULARY (P3 item 3). Approval
 * is a TRUSTED LIFECYCLE FACT — a pause and the decision that answers it — and
 * the alternative (a second table with its own permission rule, its own
 * idempotency rule and its own writer) is exactly the second authority §3.1
 * forbids. Keeping them here means one permission model, one decision stream
 * and one transaction: the pause is recorded beside the run it pauses, and the
 * decision is a conditional transition of the request row.
 *
 * A command being SPELLABLE is not a promise that this build applies it: the
 * control application refuses a command whose own semantics have not been
 * implemented yet, by name, instead of recording an intent nothing will honour.
 */
export type ControlCommandName =
  | "failure"
  | "cancel"
  | "timeout"
  | "retry"
  | "budget-stop"
  /** Raise a durable approval request: the pause on one node's attempt. */
  | "approval-request"
  /** Resolve a pending request in the affirmative: the only status that opens the gate. */
  | "approve"
  /** Resolve a pending request in the negative: a terminal refusal. */
  | "reject";

/**
 * The control commands this format records, as CLOSED LITERALS — the source the
 * widened view below and the completeness assertion under it are derived from.
 *
 * It is kept apart from the export because the export's consumers ask
 * `includes(aControlCommand)`, which a literal tuple would narrow to these
 * members; the tuple is the SOURCE and the export is the widened view of it.
 */
const CONTROL_COMMAND_LITERALS = [
  "failure",
  "cancel",
  "timeout",
  "retry",
  "budget-stop",
  "approval-request",
  "approve",
  "reject",
] as const satisfies readonly ControlCommandName[];

/**
 * COMPLETENESS: every command of the control vocabulary appears in the list
 * above, so a command dropped from it fails to compile instead of silently
 * answering `false` in `isControlCommandName`.
 */
type _EveryControlCommandIsRecorded = AssertNever<
  Exclude<ControlCommandName, (typeof CONTROL_COMMAND_LITERALS)[number]>
>;

/** The control commands this format records, in canonical order. */
export const CONTROL_COMMAND_NAMES: readonly ControlCommandName[] = Object.freeze([
  ...CONTROL_COMMAND_LITERALS,
]);

/**
 * The control commands that STOP one ATTEMPT — the single owner of the
 * classification (P3 item 1).
 *
 * WHY IT IS A SET AND NOT A SCOPE. A `failure`, a `timeout`, a `cancel` and a
 * `budget-stop` are the four commands that end the attempt they name: the
 * attempt accepts nothing afterwards, because its execution was already
 * declared over. `retry` is deliberately ABSENT — it is a SUCCESSOR command
 * recorded BESIDE a stopping decision, never a competitor — and so are the
 * approval commands, which pause and resolve an attempt rather than end it.
 *
 * WHY ONE OWNER. The store's own conditional INSERT refuses a second STOPPING
 * command on one attempt with exactly this set (the store's SQL list is
 * GENERATED from this constant, so the two cannot drift), the acceptance guard
 * refuses a
 * batch for an attempt the set names, and the launch decision refuses to
 * (re-)create a stopped attempt's execution. Three readers of one rule, so the
 * classification is stated once and cannot drift: an attempt carries at most
 * one stopping fact, whichever of a command and an acceptance commits first.
 */
/**
 * The STOPPING commands as CLOSED LITERALS — the one list both the export below
 * and the completeness assertion under it are derived from.
 *
 * It is kept apart from the export because the export's consumers ask
 * `includes(aControlCommand)`, which a literal tuple would narrow to these four
 * members; the tuple is the SOURCE and the export is the widened view of it.
 */
const STOPPING_CONTROL_COMMAND_LITERALS = [
  "failure",
  "timeout",
  "cancel",
  "budget-stop",
] as const satisfies readonly ControlCommandName[];

/** One command that stops an attempt, derived from the literals above. */
export type StoppingControlCommand =
  (typeof STOPPING_CONTROL_COMMAND_LITERALS)[number];

/**
 * COMPLETENESS: every command the list carries is a member of the control
 * vocabulary. The `satisfies` above rejects a member the union does not define,
 * and this assertion names the link so a future edit that widens one without
 * the other fails at the declaration instead of in a store guard.
 */
type AssertNever<T extends never> = T;
type _EveryStoppingCommandIsAControlCommand = AssertNever<
  Exclude<StoppingControlCommand, ControlCommandName>
>;

export const STOPPING_CONTROL_COMMANDS: readonly ControlCommandName[] = Object.freeze([
  ...STOPPING_CONTROL_COMMAND_LITERALS,
]);

/**
 * The trusted invocation that decided, as the host attributed it.
 *
 * `sessionId` is what the permission rule compares (the declaring principal's
 * session); `agentId` is recorded when the host attributes one. Both are
 * non-secret attribution, never a credential.
 */
export interface ControlPrincipalRecord {
  readonly sessionId: string;
  readonly agentId?: string;
}

/**
 * One run's IDENTITY: the execution of one logical graph the run path began.
 *
 * `runId` is minted once when the run's first state snapshot is committed,
 * inside the SAME transaction, so a run identity without the state it names is
 * unrepresentable. The key is `(graph_id, run_id)` — ONE row per RUN, not per
 * graph — and `run_seq` orders a graph's runs: the greatest sequence is the
 * CURRENT run (what {@link RunControlLedger.readRun} answers), while a
 * re-executed graph's earlier runs stay addressable by their own id with their
 * own plan revision, state, effects and receipts (P3 item 2, G3).
 */
export interface RunIdentityRecord {
  readonly graphId: string;
  readonly runId: string;
  /** Epoch milliseconds the run's first snapshot was committed at. */
  readonly startedAt: number;
  /**
   * The compiled-plan revision this run executes (P3 item 2). Recorded WITH the
   * run identity, so a superseded run's receipts and state keep addressing the
   * revision they were accepted under even after a later run executes a
   * different one. `planRevision` is therefore part of a run's identity, not a
   * property of the graph.
   */
  readonly planRevision: string;
}

/**
 * One run identity as the STORE holds it: the caller's record plus the
 * graph-local sequence the store allocated.
 *
 * `runSeq` orders the runs of one graph (the CURRENT run is the one with the
 * greatest sequence) and makes re-execution deterministic without reading a
 * clock: a successor is `runSeq + 1`, and the unique key `(graphId, runSeq)`
 * makes two racing successors unrepresentable.
 */
export interface StoredRunIdentity extends RunIdentityRecord {
  readonly runSeq: number;
}

/**
 * The durable TRUSTED DECISION that one terminal run is to be re-executed as a
 * new run (P3 item 2; plan §4 "终态图重新执行：创建新 run，保留旧 run 和回执").
 *
 * Owns: which run the trusted principal ordered re-executed, why, when, who
 * decided, and — once the re-execution has run — WHICH run succeeded it. The
 * row is a DECISION, not a run: it names no attempt, mints no attempt and
 * carries no plan, so it can never be read as a second run table. The successor
 * run row is the run; this row is the authorization the successor was created
 * under, which is why the successor link is written exactly once, inside the
 * transaction that mints the successor.
 *
 * WHY IT EXISTS AT ALL. The order and the execution are two commits (the order
 * is durable before any run is minted, exactly as a dispatch intent is durable
 * before any create), so a process that dies between them leaves a row a later
 * window — the boot sweep, the next `startDeclaredGraph` — can HONOUR instead
 * of a command nothing would ever finish.
 */
export interface RunReexecutionRecord {
  readonly graphId: string;
  /** The TERMINAL run this decision orders re-executed. */
  readonly runId: string;
  readonly reason: string;
  /** Epoch milliseconds the trusted decision was taken at. */
  readonly decidedAt: number;
  readonly decidedBy?: ControlPrincipalRecord;
  /**
   * The run minted to succeed {@link runId}, present exactly once the
   * re-execution committed. Absent means the order is still OWED.
   */
  readonly successorRunId?: string;
  /** Epoch milliseconds the successor run's first snapshot was committed at. */
  readonly successorStartedAt?: number;
}

/** The verdict of recording one re-execution decision. */
export type RunReexecutionWriteResult =
  | { readonly kind: "recorded"; readonly reexecution: RunReexecutionRecord }
  | {
    /** The same order is already recorded; nothing was written. */
    readonly kind: "replayed";
    readonly reexecution: RunReexecutionRecord;
  };

/**
 * The fields every control decision carries, whatever command recorded it.
 *
 * A decision is either a RETRY — the one command that MINTS a successor attempt
 * — or one of the other commands, which mint none. {@link ControlDecisionRecord}
 * discriminates on `command` so the successor link exists on exactly the arm
 * that has one, which is what the store's own CHECK already makes
 * unrepresentable in any other shape.
 */
export interface ControlDecisionRecordBase {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly reason: string;
  /** Epoch milliseconds, supplied by the caller. */
  readonly decidedAt: number;
  /** The trusted invocation that decided, when the host attributes one. */
  readonly decidedBy?: ControlPrincipalRecord;
}

/**
 * A `retry` decision: the attempt it MINTED in place of the superseded one
 * (P3 item 2).
 *
 * The decision is recorded against the attempt it SUPERSEDES (which is what
 * makes a repeated retry of that attempt a replay instead of a second attempt),
 * so `successorAttemptId` is the durable link from the superseded attempt to its
 * successor. It is the identity a replay answers with, and the reason a retried
 * attempt can be named after the fact without reading the run state. REQUIRED
 * here, because a retry without it could never answer which attempt it minted.
 */
export interface RetryControlDecisionRecord extends ControlDecisionRecordBase {
  readonly command: "retry";
  readonly successorAttemptId: string;
}

/**
 * Every other control decision: a command that mints no successor attempt.
 *
 * `successorAttemptId` is declared `undefined` rather than omitted so it stays
 * ADDRESSABLE (and `undefined`) across the union — which is what every existing
 * reader sees — while a value that CARRIES one is a compile error: a successor
 * on another command would name an attempt that command never created.
 */
export interface NonRetryControlDecisionRecord extends ControlDecisionRecordBase {
  readonly command: Exclude<ControlCommandName, "retry">;
  readonly successorAttemptId?: undefined;
}

/**
 * One durable TRUSTED CONTROL DECISION for one attempt (P3 item 1).
 *
 * Owns: which {@link ControlCommandName} a trusted principal applied to one
 * attempt of one run, why, when, and who decided. An ATTEMPT carries at most
 * one control decision — the primary key is the attempt — exactly as it
 * carries at most one accepted event: two competing terminal facts for one
 * execution are unrepresentable rather than merely refused.
 * Writers: the control application service and ONLY it. A worker's submission
 * cannot reach this record: control is never derived from a submitted payload.
 *
 * DISCRIMINATED ON `command` (F-17, C-08): {@link RetryControlDecisionRecord}
 * carries the successor link it mints, and {@link NonRetryControlDecisionRecord}
 * cannot carry one. The persisted shape, the DDL's CHECK and the row reader are
 * unchanged — the type states the relation the store already enforces.
 */
export type ControlDecisionRecord =
  | RetryControlDecisionRecord
  | NonRetryControlDecisionRecord;

/**
 * The RUN-level control fact: the FIRST trusted command recorded for a run.
 *
 * ONLY A RUN-WIDE COMMAND CLAIMS IT. `cancel` and `budget-stop` end the run
 * itself, so they record the run's control fact; a run-scoped `retry` claims it
 * too, because closing the run it replaces IS what that command orders. A
 * NODE-SCOPED command never claims it: a `failure` or a `timeout` ends ONE
 * attempt — its siblings stay in flight and the run keeps executing — and a
 * node-scoped `retry` supersedes one attempt, so claiming the run would make
 * every sibling unsettleable for a stop nobody issued.
 *
 * It is written with the decision that produced it, in ONE transaction, and it
 * is never replaced — a later command for a DIFFERENT attempt (a second node's
 * failure; a cancel issued after a failure, which records its intent on every
 * in-flight attempt that carries no decision yet) is still recorded per
 * attempt, while an attempt that ALREADY carries a command is never
 * re-labelled and the run keeps the command that stopped it first. That is the
 * deterministic rule a repeated or racing command is resolved by, and it is
 * what a status/recovery reader asks instead of re-deriving a stop from
 * whichever decision happens to be read last.
 */
export interface RunControlRecord {
  readonly graphId: string;
  readonly runId: string;
  readonly command: ControlCommandName;
  readonly reason: string;
  /** Epoch milliseconds the stopping command was decided at. */
  readonly decidedAt: number;
  readonly decidedBy?: ControlPrincipalRecord;
}

/** One control write: the decision, plus the run state to set when unclaimed. */
export interface RunControlWrite {
  readonly decision: ControlDecisionRecord;
  /**
   * The run's control to SET when the run has none. The write is conditional on
   * the run still being unclaimed, so a racing second command never replaces
   * the first — it is told which command already stopped the run instead.
   *
   * ABSENT MEANS "THIS DECISION DOES NOT CLAIM THE RUN". Only the RUN-WIDE
   * commands claim it — `cancel` and `budget-stop`, which end the run itself —
   * and a NODE-SCOPED command never does: a `failure` and a `timeout` end ONE
   * attempt (their siblings keep running and still settle), and a node-scoped
   * `retry` supersedes one attempt instead of ending the run. Omitting it
   * records the decision and leaves the run's own control fact exactly as it
   * stands, so a node-scoped stop never turns a live run into a controlled one.
   */
  readonly runControl?: RunControlRecord;
}

/**
 * The verdict of one control-decision write.
 *
 * - `recorded` — the attempt carried no control decision: the decision row and
 *   (when the run was unclaimed) the run's control fact were written.
 * - `replayed` — the SAME command is already recorded for this attempt:
 *   nothing was written and the PERSISTED decision is returned.
 * - `conflict` — this attempt already carries a DIFFERENT command: nothing was
 *   written and the existing decision is returned. One attempt, one control
 *   fact.
 * - `settled` — the attempt has an ACCEPTED EVENT: nothing was written, because
 *   a settled attempt is never re-labelled by a control command. This check is
 *   part of the INSERT itself (a conditional `INSERT ... WHERE NOT EXISTS`), so
 *   it decides against the committed store rather than against a value read
 *   earlier in the transaction. The acceptance side carries the SYMMETRIC rule
 *   in the same shape: the FIRST statement of its batch write is a receipt
 *   INSERT conditioned on the run having no control fact, so NEITHER side
 *   decides from a read that precedes its write. Whichever of an acceptance and
 *   a control decision commits FIRST is therefore the fact that stands, at any
 *   concurrency, and the loser writes NOTHING.
 */
export type RunControlWriteResult =
  | {
    readonly kind: "recorded";
    readonly decision: ControlDecisionRecord;
    /**
     * The run's control fact AFTER the write — the one that stands, which is
     * the FIRST command recorded and therefore not necessarily this call's.
     * `undefined` when the run has none and this call did not claim one (a
     * retry), and when the graph holds no run row at all.
     */
    readonly runControl: RunControlRecord | undefined;
  }
  | {
    readonly kind: "replayed";
    readonly decision: ControlDecisionRecord;
    readonly runControl: RunControlRecord | undefined;
  }
  | {
    readonly kind: "conflict";
    readonly existing: ControlDecisionRecord;
    readonly runControl: RunControlRecord | undefined;
  }
  | {
    readonly kind: "settled";
    /** The attempt that had already settled when the write was attempted. */
    readonly attemptId: string;
    readonly runControl: RunControlRecord | undefined;
  };

// ── Trusted approval (P3 item 3) ────────────────────────────────────────────

/**
 * The lifecycle status of one durable approval request.
 *
 * `pending` is the ONLY non-terminal status: the node's attempt is paused and
 * nothing but a recorded decision moves it. `approved` is the only status that
 * OPENS the gate (an accepted submission may settle the attempt afterwards);
 * `rejected` and `expired` are terminal refusals — the pause was answered, and
 * the answer was no — so a late approval can never rewrite one of them.
 */
export type ApprovalRequestStatus = "pending" | "approved" | "rejected" | "expired";

/**
 * One durable principal-approval request and its trusted decision (P3 item 3).
 *
 * Owns: the paused node, run and ATTEMPT, the time the pause was raised, the
 * ONLY session whose decision resolves it, the deadline it expires at, and the
 * terminal decision with its approver, time and reason. Keyed by the attempt,
 * so ONE attempt carries at most one approval fact — a second request for the
 * same attempt replays the first, and a decided request is never re-decided.
 *
 * WHY THE APPROVER IS NAMED HERE. The subject that may RAISE a request (the
 * graph's declaring principal) is not thereby the subject that may DECIDE it:
 * the requester names the approver session explicitly, and a decision that
 * arrives from any other session is refused by name. A worker's own `approved`
 * field, a claim in `data`, and any other submitted content are not read at
 * all — the gate reads THIS row, and the row carries no field a submission can
 * reach (plan §3.4).
 *
 * WHY A DEADLINE IS PART OF THE RECORD. A pause with no deadline is a strand:
 * the plan requires expiry to be a real, deterministically recorded outcome, and
 * the only way it can be deterministic is for the record itself to say WHEN the
 * request stops being answerable. Expiry is measured against `expiresAt` and an
 * explicit `at` input, never a clock read inside the protocol, so the same
 * store replays the same transitions.
 */
export interface ApprovalRequestBase {
  readonly authority: ApprovalGrant;
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /** Why the pause was raised. Never overwritten by the decision. */
  readonly reason: string;
  /** Epoch milliseconds the pause was recorded at. */
  readonly requestedAt: number;
  /** The trusted principal that raised it, when the host attributed one. */
  readonly requestedBy?: ControlPrincipalRecord;
  /**
   * The ONE session whose decision resolves this request. The requester names
   * it; the control path compares the PLATFORM-attributed session of the
   * deciding call against it and refuses every other session by name.
   */
  readonly approverSessionId: string;
  /** Epoch milliseconds this request stops being answerable at. */
  readonly expiresAt: number;
}

/**
 * One durable principal-approval request and its trusted decision (P3 item 3),
 * discriminated by {@link ApprovalRequestStatus} so the DECIDED FACTS live only
 * on the arms that own them.
 *
 * - `pending` — the pause is live and NOTHING decided it: the DDL's CHECKs
 *   relate the status to the decision time and reason, so this arm declares all
 *   three decided fields `never`. A pending row that carries one is refused by
 *   the store's reader, not read approximately;
 * - `approved` / `rejected` — a trusted decision resolved the pause, so it names
 *   the approver that took it AND the time and reason of the decision. The
 *   approver is REQUIRED because a decision nobody took is not a decision: the
 *   DDL's CHECK and the store's reader both refuse one without a principal;
 * - `expired` — the DEADLINE ended the request, so it carries the time and
 *   reason but names no approver: `expireDueApprovals` and `expireRunApprovals`
 *   write the status, the instant and the reason, and deliberately not
 *   `decided_by_session`.
 *
 * WHY THE APPROVER IS NAMED HERE. The subject that may RAISE a request (the
 * graph's declaring principal) is not thereby the subject that may DECIDE it:
 * the requester names the approver session explicitly, and a decision that
 * arrives from any other session is refused by name. A worker's own `approved`
 * field, a claim in `data`, and any other submitted content are not read at
 * all — the gate reads THIS row, and the row carries no field a submission can
 * reach (plan §3.4).
 *
 * WHY A DEADLINE IS PART OF THE RECORD. A pause with no deadline is a strand:
 * the plan requires expiry to be a real, deterministically recorded outcome, and
 * the only way it can be deterministic is for the record itself to say WHEN the
 * request stops being answerable. Expiry is measured against `expiresAt` and an
 * explicit `at` input, never a clock read inside the protocol, so the same
 * store replays the same transitions.
 *
 * Keyed by the attempt, so ONE attempt carries at most one approval fact — a
 * second request for the same attempt replays the first, and a decided request
 * is never re-decided.
 */
export type ApprovalRequestRecord =
  | (ApprovalRequestBase & {
    readonly status: "pending";
    /** ABSENT: a pending pause has not been decided. */
    readonly decidedBy?: never;
    readonly decidedAt?: never;
    readonly decisionReason?: never;
  })
  | (ApprovalRequestBase & {
    readonly status: "approved" | "rejected";
    /** The approver that decided it. A decision nobody took is refused. */
    readonly decidedBy: ControlPrincipalRecord;
    /** Epoch milliseconds the decision was taken at. */
    readonly decidedAt: number;
    /** Why the request was approved or rejected. */
    readonly decisionReason: string;
  })
  | (ApprovalRequestBase & {
    readonly status: "expired";
    /**
     * ABSENT in every expiry this build writes: both the deadline sweep and a
     * decision that arrives after the deadline record the status, the instant
     * and the reason and no approver, because nobody decided it. Optional here
     * because the DDL relates `decided_by_session` only to the `approved` and
     * `rejected` statuses, so the store's reader accepts a row that carries one
     * — and this union may not be stricter than what the store writes.
     */
    readonly decidedBy?: ControlPrincipalRecord;
    /** Epoch milliseconds the deadline expired it at. */
    readonly decidedAt: number;
    /** Why the request expired. */
    readonly decisionReason: string;
  });

/** The verdict of raising one approval request. */
export type ApprovalRaiseResult =
  | { readonly kind: "raised"; readonly request: ApprovalRequestRecord }
  /** The same request is already recorded; nothing was written. */
  | { readonly kind: "replayed"; readonly request: ApprovalRequestRecord }
  /**
   * The attempt already has an ACCEPTED EVENT, so it cannot be paused: the
   * check is part of the raising INSERT itself (a conditional `INSERT ... WHERE
   * NOT EXISTS (accepted event)`), so a request and an acceptance can never both
   * land for one attempt, whichever commits first.
   */
  | { readonly kind: "settled"; readonly attemptId: string };

/** The two commands that RESOLVE an approval request. */
export type ApprovalDecisionCommand = "approve" | "reject";

/** One trusted decision a named approver asks to record. */
export interface ApprovalDecisionWrite {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly command: ApprovalDecisionCommand;
  readonly reason: string;
  /** Epoch milliseconds, supplied by the caller. */
  readonly decidedAt: number;
  /** The approver, as the platform attributed the deciding call. */
  readonly decidedBy: ControlPrincipalRecord;
}

/**
 * The verdict of one approval decision.
 *
 * - `decided` — the request was `pending` and this call's decision is what now
 *   stands.
 * - `replayed` — the request already carries EXACTLY this decision: nothing was
 *   written, and the persisted row is returned. A repeated approval is a no-op,
 *   never a second decision.
 * - `expired` — the request was still `pending` but its deadline had passed:
 *   THIS call materialized the expiry durably (status `expired`, decided at the
 *   call's own `at`) and the approval or rejection is refused. Expiry is the
 *   fact that stands, and an expired request is never approved afterwards.
 * - `conflict` — the request already carries a DIFFERENT terminal status
 *   (rejected vs approved, or either after an expiry): nothing was written and
 *   the standing decision is returned.
 * - `absent` — no request exists for that attempt: there is nothing to decide.
 */
export type ApprovalDecideResult =
  | { readonly kind: "decided"; readonly request: ApprovalRequestRecord }
  | { readonly kind: "replayed"; readonly request: ApprovalRequestRecord }
  | { readonly kind: "expired"; readonly request: ApprovalRequestRecord }
  | { readonly kind: "conflict"; readonly request: ApprovalRequestRecord }
  | { readonly kind: "absent" };

/**
 * The TRUSTED-APPROVAL surface of a substrate.
 *
 * OPTIONAL on the transaction surface (`approvals` below) for the same reason
 * the control surface is: a substrate that cannot hold an approval request
 * cannot have one, and the run path reads NO pause from it — while the control
 * entry refuses by name, because a command it cannot record must not look
 * applied. The shipped store implements it.
 */
export interface ApprovalLedger {
  /** One attempt's request, or `undefined`. Inside a tx, its own uncommitted row. */
  readApprovalRequest(graphId: string, attemptId: string): ApprovalRequestRecord | undefined;
  /**
   * Every request of ONE RUN (the graph's current run when `runId` is
   * omitted), in raise order.
   */
  approvalRequestsOf(graphId: string, runId?: string): readonly ApprovalRequestRecord[];
  /**
   * The request that BLOCKS one attempt's acceptance, or `undefined` when the
   * attempt may settle. Exactly one status opens the gate (`approved`); a
   * `pending`, `rejected` or `expired` row is a block, and an attempt with no
   * row at all is not gated — the shipped behavior for every graph that raises
   * no request.
   */
  blockingApproval(graphId: string, attemptId: string): ApprovalRequestRecord | undefined;
  /** Raise one pending request; see {@link ApprovalRaiseResult}. */
  raiseApprovalRequest(record: ApprovalRequestRecord): ApprovalRaiseResult;
  /** Apply one trusted decision to a `pending` request; see {@link ApprovalDecideResult}. */
  decideApprovalRequest(write: ApprovalDecisionWrite): ApprovalDecideResult;
  /**
   * Materialize the expiry of every `pending` request of one graph whose
   * deadline has passed at `at`, and return the rows this call expired.
   *
   * IDEMPOTENT and terminal: a request is expired at most once, and a request
   * whose deadline has not passed is untouched. Time is the caller's explicit
   * input, so a test drives expiry by passing an `at` past the deadline instead
   * of waiting on a clock.
   */
  expireDueApprovals(graphId: string, at: number, reason: string): readonly ApprovalRequestRecord[];
  /**
   * Expire every still-`pending` request of ONE RUN, whatever its deadline.
   *
   * Called INSIDE the transaction that records a run-stopping command: a stopped
   * run's pause is moot, and leaving it `pending` would let a later approval
   * read as a live decision about a run that can no longer settle anything.
   */
  expireRunApprovals(
    graphId: string,
    runId: string,
    at: number,
    reason: string,
  ): readonly ApprovalRequestRecord[];
}

/**
 * The RUN-IDENTITY and TRUSTED-CONTROL surface of a substrate.
 *
 * It is OPTIONAL on the transaction surface (`runs` below) for one reason:
 * the ledger port is implemented by substrates that predate control (a test
 * double, a read-only reader), and a substrate that cannot hold a control
 * record cannot have one — the run path reports no control stop for it rather
 * than inventing one, and the control entry refuses by name with no store to
 * write. A substrate that DOES implement it owns the uniqueness rules above.
 */
export interface RunControlLedger {
  /** The CURRENT run identity of one graph, or `undefined`. */
  readRun(graphId: string): StoredRunIdentity | undefined;
  /** Record a run identity, or return the one already recorded (idempotent). */
  mintRun(record: RunIdentityRecord): StoredRunIdentity;
  /**
   * ONE SUPERSEDED RUN, BY ITS OWN ID (P3 item 2).
   *
   * `readRun` answers the run a graph is executing NOW; this answers any run the
   * graph EVER executed, which is what makes an old run's receipts and state
   * addressable after a re-execution instead of merely "not the current one".
   */
  readRunOf(graphId: string, runId: string): StoredRunIdentity | undefined;
  /** Every run of one graph, oldest first (ascending `runSeq`). */
  runsOf(graphId: string): readonly StoredRunIdentity[];
  /**
   * Mint the SUCCESSOR of one run, conditional on that run still being the
   * graph's current one.
   *
   * This is the ONLY way a graph gets a second run, and it is deliberately a
   * separate operation from {@link mintRun}: `mintRun` is the idempotent
   * first-execution mint (a racing second caller is answered the first run), so
   * folding re-execution into it would make every repeated first-execution mint
   * a new run. `afterRunId` is the CURRENT run this successor supersedes: the
   * insert lands only while that run is still current, so two racers cannot both
   * mint a successor, and `undefined` means the graph moved on and NOTHING was
   * written.
   */
  mintNextRun(
    record: RunIdentityRecord,
    afterRunId: string,
  ): StoredRunIdentity | undefined;
  /** The run-level control fact of one graph's current run, or `undefined`. */
  readRunControl(graphId: string): RunControlRecord | undefined;
  /** The run-level control fact of ONE named run, or `undefined`. */
  readRunControlOf(graphId: string, runId: string): RunControlRecord | undefined;
  /** One run's re-execution decision, or `undefined`. */
  readReexecution(graphId: string, runId: string): RunReexecutionRecord | undefined;
  /**
   * Record the trusted order to re-execute one run. IDEMPOTENT on
   * `(graphId, runId)`: a repeated order REPLAYS the persisted decision (with
   * the successor it already minted, if any) and writes nothing.
   */
  recordReexecution(record: RunReexecutionRecord): RunReexecutionWriteResult;
  /**
   * Link the successor run to the order that authorized it, ONCE.
   *
   * Conditional on the order still being owed (`successor_run_id IS NULL`), so
   * a racing second executor loses and writes nothing. Called INSIDE the
   * transaction that mints the successor, so an order is never marked executed
   * without the run it names.
   */
  markReexecutionExecuted(
    graphId: string,
    runId: string,
    successorRunId: string,
    successorStartedAt: number,
  ): boolean;
  /** The control decision one attempt carries, or `undefined`. */
  readControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined;
  /**
   * The decision one attempt carries FOR ONE COMMAND, or `undefined`.
   *
   * The retry's idempotency key (P3 item 2): a retry is identified by the
   * attempt it SUPERSEDES, so the read that decides "record or replay" is
   * exactly this triple — and a repeated retry of that attempt must replay the
   * decision that minted its successor rather than minting another.
   */
  readControlCommandDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    command: ControlCommandName,
  ): ControlDecisionRecord | undefined;
  /**
   * The STOPPING control decision one attempt carries, or `undefined`.
   *
   * The attempt-level half of the acceptance rule, and the symmetric twin of
   * {@link RunControlLedger.readSupersedingRetry}: an attempt a trusted
   * `failure`, `timeout`, `cancel` or `budget-stop` ended accepts nothing, so
   * the acceptance core asks this inside the transaction that would otherwise
   * settle it. One attempt carries at most one stopping decision (the store
   * refuses a competing one), and the decision is never cleared, so a value
   * read here cannot go stale into an acceptance.
   */
  readStoppingDecision(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined;
  /**
   * The control decisions of ONE run, in decision order.
   *
   * RUN-SCOPED (G3). A command is a fact about one run's attempt, and a graph
   * that has been re-executed has more than one run: answering with every
   * decision of the GRAPH would hand a later run's reader the earlier run's
   * cancellations, retries and failures as if they belonged to the run it is
   * asking about. `runId` omitted means the graph's CURRENT run. A graph with
   * no run row at all has exactly one implicit run, so its decisions are
   * answered in full — that case is not a second run, it is the same run before
   * its identity was minted.
   */
  controlDecisions(
    graphId: string,
    runId?: string,
  ): readonly ControlDecisionRecord[];
  /** Record one decision and, when the run is unclaimed, its control fact. */
  writeControlDecision(write: RunControlWrite): RunControlWriteResult;
  /**
   * Take the store's WRITE LOCK for one graph's control path, inside the
   * caller's transaction, WITHOUT recording anything.
   *
   * WHY A LOCK IS AN OPERATION. A control command reads the graph definition,
   * the run, the state and the accepted events before it writes, and SQLite
   * refuses a shared-to-reserved lock PROMOTION immediately (`database is
   * locked`) when another connection already holds the write lock — it does not
   * wait on `busy_timeout`. Making the transaction's FIRST statement a write
   * turns that failure into a WAIT, so two commands racing for one attempt
   * serialize and the loser reads the winner's committed row and answers
   * `conflict`/`settled` rather than dying on a driver error. The statement
   * changes no value, so a surrounding transaction that rolls back leaves no
   * trace of it. A substrate without the control surface needs no lock.
   */
  lockControlWrite(graphId: string): void;
  /**
   * Claim one run's control fact with no attempt decision beside it.
   *
   * The run-wide case a cancel reaches when NOTHING is in flight: the run fact
   * IS the whole decision (a graph with every entry dispatch refused has no
   * attempt to name and still must be stoppable). Conditional on the run being
   * unclaimed, exactly like {@link RunControlLedger.writeControlDecision}, and
   * it answers with the fact that stands — this call's claim, or the first one.
   */
  claimRunControl(control: RunControlRecord): RunControlRecord | undefined;
}

// ── Budget (P3 item 3, the third increment) ─────────────────────────────────

/**
 * What one dispatch's budget reservation claimed, in the store's own words.
 *
 * OWNERSHIP. Exactly one row exists per ARMED DISPATCH, keyed
 * `(graphId, runId, nodeId, attemptId)` — the attempt's own identity is the
 * idempotency key, so a repeated reservation for the same attempt REPLAYS and a
 * second dispatch of the same node claims what is LEFT rather than claiming the
 * ceiling twice. The row is written INSIDE the transaction that arms the
 * attempt, so a dispatch that committed without a reservation does not exist.
 *
 * WHY THE ROW CARRIES BOTH THE CEILING AND THE CLAIM. `checked` records the
 * declared ceilings the claim was granted against (absent = the declaration
 * declared none), `reserved` records how much of each dimension this dispatch
 * claimed, and `used` records the real usage once it is known. A reader can
 * therefore tell three different facts apart — "the node declared 1000 input
 * tokens", "this dispatch claimed the 700 that were left", "it actually used
 * 900" — and the LAST one exceeding the first is the recorded overrun plan §4
 * P3 requires to be reported instead of clamped away.
 */
export type BudgetReservationStatus =
  /** Outstanding: the dispatch is authorized and its usage is not known yet. */
  | "reserved"
  /** The attempt ended and its REAL usage was reported: `used` is the fact. */
  | "reconciled"
  /**
   * The attempt ended and NO usage was ever reported for it. The claim is
   * WITHDRAWN so the node's remaining budget is not held by a finished
   * dispatch, and the usage is recorded as UNKNOWN — `used` stays absent
   * rather than becoming a fabricated zero. A late report still transitions
   * the row to `reconciled`.
   */
  | "released";

/**
 * The fields every reservation carries, in whatever state it stands.
 *
 * The three states below differ in exactly two facts — whether the REAL usage
 * is known yet, and whether the claim has been settled — so those two live on
 * the arms and the rest lives here.
 */
export interface BudgetReservationRecordBase {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /** The dispatch effect this reservation authorized. */
  readonly effectId: string;
  /** The DECLARED ceilings the claim was checked against; absent = undeclared. */
  readonly checked: NodeBudgetLimits;
  /** What this dispatch claimed of each dimension when it was armed. */
  readonly reserved: BudgetUsageAmounts;
  readonly reservedAt: number;
}

/**
 * An OUTSTANDING claim: the dispatch is authorized and its usage is not known.
 *
 * Neither `used` nor `settledAt` exists yet — declaring them `undefined` keeps
 * them addressable (and `undefined`) across the union while making a value on
 * this arm a compile error, exactly as the DDL's
 * `CHECK ((status = 'reserved') = (settled_at IS NULL))` makes it
 * unrepresentable in the store.
 */
export interface ReservedBudgetReservationRecord extends BudgetReservationRecordBase {
  readonly status: "reserved";
  readonly used?: undefined;
  readonly settledAt?: undefined;
}

/**
 * A RECONCILED claim: the REAL usage was reported and IS the fact.
 *
 * `used` is REQUIRED here, because a reconciled row without it could not say
 * what the dispatch spent; the DDL's
 * `CHECK ((status = 'reconciled') = (used_executions IS NOT NULL))` says the
 * same for every used column.
 */
export interface ReconciledBudgetReservationRecord extends BudgetReservationRecordBase {
  readonly status: "reconciled";
  readonly used: BudgetUsageAmounts;
  /** Epoch milliseconds the claim was reconciled at. */
  readonly settledAt: number;
}

/**
 * A RELEASED claim: the attempt ended with NO usage report, so the claim is
 * WITHDRAWN and the usage stays UNKNOWN rather than becoming a fabricated zero.
 * A late report still transitions the row to `reconciled`.
 */
export interface ReleasedBudgetReservationRecord extends BudgetReservationRecordBase {
  readonly status: "released";
  readonly used?: undefined;
  /** Epoch milliseconds the claim was released at. */
  readonly settledAt: number;
}

/**
 * One dispatch's durable budget reservation and, later, its real usage.
 *
 * DISCRIMINATED ON `status` (F-17, C-08): each arm carries exactly the fields
 * its status defines, so a reconciled reservation always has its usage and only
 * a reconciled one does. The persisted shape, the DDL and the row reader are
 * unchanged — the type states the relations the store already enforces.
 */
export type BudgetReservationRecord =
  | ReservedBudgetReservationRecord
  | ReconciledBudgetReservationRecord
  | ReleasedBudgetReservationRecord;

/** One dimension that had no room left for a dispatch, with the numbers. */
export interface BudgetExhaustion {
  readonly kind: BudgetLimitKind | "executions";
  /** The declared ceiling. */
  readonly limit: number;
  /** Recorded usage PLUS outstanding reservations at the refusal. */
  readonly committed: number;
  readonly message: string;
}

/** One reservation request: the attempt about to be armed and its ceilings. */
export interface BudgetReserveInput {
  readonly maxExecutions?: number;
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly effectId: string;
  /** The node's declared ceilings, read from the run's compiled plan. */
  readonly limits: NodeBudgetLimits;
  /** Epoch milliseconds, supplied by the caller: time is an explicit input. */
  readonly at: number;
}

/**
 * What reserving one dispatch produced.
 *
 * `exhausted` is the OVER-LIMIT verdict (plan §4 P3 "超限停止新派发"): at least
 * one declared dimension has no remaining budget, so this dispatch is NOT
 * authorized. The caller must not arm the attempt — nothing was written.
 */
export type BudgetReserveResult =
  | { readonly kind: "reserved"; readonly reservation: BudgetReservationRecord }
  /** This attempt already holds a reservation; nothing was written. */
  | { readonly kind: "replayed"; readonly reservation: BudgetReservationRecord }
  | { readonly kind: "exhausted"; readonly exhausted: readonly BudgetExhaustion[] };

/** One attempt's REAL usage, as the trusted host path reports it. */
export interface BudgetUsageInput {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /**
   * The dispatch effect the usage belongs to. Callers that hold no binding may
   * pass the attempt's own dispatch-effect id; the field exists so a usage row
   * is addressable by the same key every other dispatch fact uses.
   */
  readonly effectId: string;
  /** The measured amounts. `executions` defaults to the dispatch itself (1). */
  readonly usage: Omit<BudgetUsageAmounts, "executions"> & {
    readonly executions?: number;
  };
  readonly at: number;
}

/**
 * What recording one usage report produced.
 *
 * ONE ATTEMPT, ONE USAGE FACT. A row that is already `reconciled` with the SAME
 * numbers is the REPLAY of the fact that stands; with DIFFERENT numbers it is
 * `ignored` and the standing fact is returned, because summing two reports for
 * one attempt is exactly the double count plan §5 A13 forbids. A report for an
 * attempt the store never reserved is `recorded-late`: DELAYED BILLING is a
 * usage fact like any other and is APPENDED, never dropped.
 */
export type BudgetUsageResult =
  | {
    readonly kind: "reconciled" | "replayed" | "recorded-late";
    readonly reservation: BudgetReservationRecord;
  }
  | {
    readonly kind: "ignored";
    readonly reservation: BudgetReservationRecord;
    readonly reason: string;
  };

/** One reservation's release: the attempt is over and no usage was reported. */
export interface BudgetReleaseInput {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly at: number;
}

/**
 * What releasing one reservation produced. `absent` means there was nothing to
 * release — a lease this store never granted — and is reported rather than
 * fabricated into a row.
 */
export type BudgetReleaseResult =
  | { readonly kind: "released" | "replayed"; readonly reservation: BudgetReservationRecord }
  | { readonly kind: "absent" };

/**
 * One node's accumulated budget facts for one run, as the store answers them.
 *
 * EVERY FIELD IS A SUM OF ROWS, never a counter stored beside them: the store
 * owns per-dispatch FACTS and this is the read that adds them up, so a restart
 * cannot lose a counter that was never kept separately and no two counters can
 * disagree.
 *
 * `used` and `reserved` are what the ceiling comparison consumes;
 * `unknownUsageAttempts` are dispatches that ended without a usage report —
 * their consumption is UNKNOWN and is deliberately NOT counted as zero, which is
 * why a run can be reported complete while some of its usage is unaccounted for.
 */
export interface BudgetNodeUsage {
  readonly nodeId: string;
  /** Every dispatch of this node authorized in this run. */
  readonly executions: number;
  /** Recorded usage of the attempts whose usage was reported. */
  readonly used: BudgetUsageAmounts;
  /** Outstanding claims of dispatches that have not ended yet. */
  readonly reserved: BudgetUsageAmounts;
  /** Dispatches that ENDED with no usage report: usage unknown, not zero. */
  readonly unknownUsageAttempts: number;
}

/**
 * The budget surface of a substrate.
 *
 * OPTIONAL on the transaction surface (`budget` below) for the same reason the
 * run and approval surfaces are: a focused test double need not hold budget
 * rows. ABSENT IS NOT NEUTRAL FOR A PLAN THAT DECLARES A CEILING — the runtime
 * refuses such a plan by name rather than dispatching ungated, because a ceiling
 * the substrate cannot record a claim against is a ceiling nothing enforces.
 */
export interface BudgetLedger {
  /**
   * Claim this dispatch's share of its node's declared ceilings — the
   * CONDITIONAL WRITE that is the enforcement point.
   *
   * THE CHECK AND THE INSERT ARE ONE STATEMENT, evaluated against the committed
   * store inside the caller's transaction: a dimension with no remaining budget
   * yields NO row (`exhausted`), so two dispatches racing for the last unit
   * cannot both be authorized. A check-then-write in a caller would leave
   * exactly that window open, which is why the port has no "read the remaining
   * budget" method for a caller to decide from.
   */
  reserveDispatch(input: BudgetReserveInput): BudgetReserveResult;
  /**
   * Reconcile one attempt against its REAL usage — or append the fact when the
   * attempt was never reserved (delayed billing).
   *
   * The transition is conditional on the row still being `reserved` or
   * `released`, so the FIRST report stands and a second, different report is
   * `ignored` rather than added. WHEN THE ATTEMPT ALREADY HOLDS A ROW, THAT ROW'S
   * RUN WINS over the `runId` the caller addressed: a delayed bill for an attempt
   * of a superseded run settles the claim that run made — against the ceiling the
   * claim was checked against — instead of being filed under whichever run is
   * current when the bill arrives.
   */
  reconcileUsage(input: BudgetUsageInput): BudgetUsageResult;
  /**
   * Withdraw one attempt's claim because it ENDED with no usage report.
   *
   * Conditional on the row still being `reserved`: a reconciled row keeps its
   * real usage, and a released row stays released. A late report may still
   * reconcile a released row.
   */
  releaseReservation(input: BudgetReleaseInput): BudgetReleaseResult;
  /** One attempt's reservation, or `undefined`. */
  readReservation(
    graphId: string,
    attemptId: string,
    runId?: string,
  ): BudgetReservationRecord | undefined;
  /** Every reservation of one run, in reservation order. */
  reservationsOf(graphId: string, runId?: string): readonly BudgetReservationRecord[];
  /**
   * The per-node accumulation of one run's reservation facts, in node order.
   *
   * A node with no row at all is absent from the answer — the caller joins the
   * plan's node list, so "no dispatch yet" is the caller's own fact rather than
   * a fabricated zero row.
   */
  budgetUsageOf(graphId: string, runId?: string): readonly BudgetNodeUsage[];
}

// ── Commit surface ──────────────────────────────────────────────────────────

/** The idempotency key of one logical submission. */
export interface SubmissionKey {
  readonly graphId: string;
  readonly attemptId: string;
  readonly submissionId: string;
}

/**
 * One atomic acceptance batch: the receipt, its accepted event, and the pending
 * effects the acceptance produces.
 *
 * `acceptedEvent` is REQUIRED for an `accepted` decision and FORBIDDEN for a
 * `rejected` one — a rejected proposal does not enter the accepted-event stream
 * or settle the attempt. THE DISCRIMINANT IS THE RECEIPT'S OWN
 * {@link ReceiptRecord.decision}, and the correlation is enforced at the WRITE
 * BOUNDARY (`ledger-tables.ts` refuses a batch whose event disagrees with the
 * decision it records) rather than by a union of two batch arms: this type is
 * the port's own parameter type, and the boundary must be handable a malformed
 * batch by an untyped caller — which is exactly what the store's tests do to
 * prove the refusal. A union here would make those batches unspellable in typed
 * code and push an assertion into the tests that check the refusal.
 *
 * Every effect enters the batch `pending`: a started or terminal effect is a
 * transition, not part of the acceptance commit.
 */
export interface AcceptanceBatch {
  readonly receipt: ReceiptRecord;
  readonly acceptedEvent?: AcceptedEventRecord;
  readonly effects?: readonly PendingEffectRecord[];
}

/**
 * The verdict of one `commitAccepted`, encoding the protocol's idempotency
 * rules verbatim:
 */
export type CommitResult =
  | { readonly kind: "committed"; readonly receipt: ReceiptRecord }
  | { readonly kind: "replayed"; readonly receipt: ReceiptRecord }
  | { readonly kind: "conflict"; readonly reason: string }
  | { readonly kind: "settled"; readonly reason: string }
  | {
    readonly kind: "controlled";
    /** The run-level control fact that refused this acceptance. */
    readonly control: RunControlRecord;
    readonly reason: string;
  }
  | {
    /**
     * The ATTEMPT was SUPERSEDED by a trusted `retry`: nothing was written.
     *
     * The check is part of the FIRST statement of the batch write (a receipt
     * INSERT conditioned on no `retry` decision existing for this attempt), so
     * it decides against the COMMITTED store, not against a value read before
     * the write. A retry therefore can never race an acceptance into "both
     * facts landed": whichever commits first stands, and a retried attempt
     * accepts nothing afterwards — its result would belong to an execution the
     * node no longer holds, and the successor attempt carries the node
     * forward.
     */
    readonly kind: "superseded";
    /** The retry decision that superseded this attempt. */
    readonly decision: ControlDecisionRecord;
    readonly reason: string;
  }
  | {
    /**
     * The ATTEMPT carries a STOPPING trusted control decision — a `failure`, a
     * `timeout`, a `cancel` or a `budget-stop` (P3 item 1): nothing was
     * written.
     *
     * THE STOP ENDS THE ATTEMPT, NOT THE RUN. A node-scoped stopping command
     * names one attempt, so the run keeps executing: its siblings stay in
     * flight, their results still settle and the successors they arm are still
     * dispatched. What ends with the decision is the named attempt alone —
     * accepting a result for it would report a business success for an
     * execution a trusted principal already declared over, and the run would
     * carry two contradictory terminal facts about it. The attempt is carried
     * forward only by a node-scoped `retry` (which mints a SUCCESSOR attempt) or
     * closed by a run-wide `cancel`/`budget-stop`.
     *
     * The check is part of the FIRST statement of the batch write (a receipt
     * INSERT conditioned on no {@link STOPPING_CONTROL_COMMANDS} decision
     * existing for this attempt), so it decides against the COMMITTED store,
     * not against a value read before the write. Whichever of a stopping
     * command and an acceptance commits first therefore stands, and the loser
     * writes NOTHING — the same "whichever commits first stands" rule
     * {@link CommitResult} states for `superseded` and `controlled`.
     */
    readonly kind: "attempt-stopped";
    /** The stopping decision that ended this attempt. */
    readonly decision: ControlDecisionRecord;
    readonly reason: string;
  }
  | {
    /**
     * The attempt belongs to a run the graph has SUPERSEDED (P3 item 2,
     * re-execution): nothing was written.
     *
     * A run-scoped retry closes the run it replaces and mints a successor, so
     * the closed run's attempts can never settle afterwards — their results
     * would be new terminal facts about a run whose receipts are already the
     * record of what it accepted. The check is part of the FIRST statement of
     * the batch write (a receipt INSERT conditioned on the attempt's own
     * dispatch effect being filed under the graph's CURRENT run), so it decides
     * against the COMMITTED store and a re-execution and a late acceptance can
     * never both land for one attempt, in either order.
     *
     * The attempt is bound to its run by the dispatch effect rows the
     * acceptance core itself settles: an attempt is armed by writing its effect
     * in the same transaction that records it, so an attempt that reached a
     * real acceptance always has one. An attempt with no effect row anywhere is
     * not attributable to a closed run by this store and is not refused here.
     *
     * A row filed under the reserved PRE-RUN generation (the implicit run of a
     * substrate that never minted one) IS attributable once the graph holds a
     * run identity: the graph has replaced the generation that row belonged
     * to, and `runId` reports the reserved id rather than inventing a run.
     */
    readonly kind: "run-superseded";
    /**
     * The run the attempt belongs to — no longer the graph's current run; the
     * reserved pre-run id when the attempt's effect was filed before the graph
     * had a run identity.
     */
    readonly runId: string;
    readonly reason: string;
  }
  | {
    /**
     * The ATTEMPT is PAUSED on a trusted approval request that is not
     * `approved` (P3 item 3): nothing was written.
     *
     * APPROVAL IS CONTROL, NOT OUTCOME (§3.4). A worker's submitted payload
     * cannot satisfy this gate — no field of a submission is read here; the
     * check reads the durable request row, which only the trusted control path
     * writes. The check is part of the FIRST statement of the batch write (a
     * receipt INSERT conditioned on no non-approved request existing for this
     * attempt), so it decides against the COMMITTED store: a request that
     * commits while a submission is being validated still wins, and whichever
     * of a raising command and an acceptance commits first is the fact that
     * stands. An `approved` row opens the gate; `pending`, `rejected` and
     * `expired` rows do not, and an attempt with no request at all is not
     * gated.
     */
    readonly kind: "approval-blocked";
    /** The request that refused this acceptance. */
    readonly request: ApprovalRequestRecord;
    readonly reason: string;
  };

/**
 * The verdict of one effect status transition.
 *
 * - `transitioned` — the row moved to the requested status. The transition and
 *   the run/terminal fences are ONE conditional statement, so this verdict is
 *   reported only when that statement really changed a row.
 * - `unchanged` — the row already had that status; nothing was written.
 * - `refused` — nothing was written, for one of two reasons: the row is
 *   TERMINAL and the request would rewind it (a settled effect is never
 *   restarted — new work gets a new effect id), or the row belongs to a run —
 *   or to the reserved pre-run generation — the graph has SUPERSEDED, whose
 *   effects are immutable. `effect` is the row as it stands, with the status it
 *   kept; the reason names which fence refused it.
 * - `missing` — no such effect in that graph; nothing was written.
 */
export type EffectTransition =
  | { readonly kind: "transitioned"; readonly effect: PendingEffectRecord }
  | { readonly kind: "unchanged"; readonly effect: PendingEffectRecord }
  | {
    readonly kind: "refused";
    readonly reason: string;
    readonly effect: PendingEffectRecord;
  }
  | { readonly kind: "missing"; readonly reason: string };

// ── Port ────────────────────────────────────────────────────────────────────

/**
 * The ledger's write surface, as seen INSIDE a transaction.
 *
 * A caller's `runInTransaction` callback receives this object instead of the
 * ledger itself, and it deliberately exposes every read and write the port
 * has — reads see the transaction's own uncommitted writes, and the engine
 * state write that lands with the reducer joins the same transaction through
 * this surface.
 */
/**
 * One artifact revision an acceptance RETAINED, as a consumer sees it.
 *
 * AN ALIAS OF THE DOMAIN'S ONE DECLARATION (F-08): `AcceptedArtifact` in
 * ../domain/model.ts owns the shape, so a substrate answers what it retained
 * without the port growing a second spelling that could drift.
 */
export type RetainedArtifactRef = AcceptedArtifact;

/**
 * One settled attempt's accepted result, as a consumer asks the ledger for it.
 *
 * It is the two things a downstream consumer needs and cannot derive: WHAT the
 * acceptance accepted, with its presence made explicit ({@link AcceptedData}),
 * and WHICH artifact revisions it retained. The settled OUTCOME is deliberately
 * not here — that is the accepted event's identity — so a caller that needs it
 * reads the event stream it already has rather than this record growing a
 * second copy of a routing fact.
 */
export interface AcceptedResultEvidence {
  readonly payload: AcceptedData;
  readonly artifacts?: readonly RetainedArtifactRef[];
}

export interface AcceptanceLedgerTx {
  /** Commit one batch atomically; see {@link CommitResult}. */
  commitAccepted(batch: AcceptanceBatch): CommitResult;
  /**
   * The persisted state snapshot of one graph's CURRENT RUN, or `undefined`
   * when the graph has never written one. Inside a transaction this reads the
   * transaction's own uncommitted snapshot, which is what makes a reducer's
   * transition a function of the state the acceptance is actually committing
   * against.
   *
   * RUN-SCOPED (G3). A graph that has been re-executed has more than one
   * snapshot, and the run path always acts on the run the graph is executing
   * NOW; a superseded run's snapshot stays readable through the control
   * surface's own `readGraphStateOf`, never through this one.
   */
  readGraphState(graphId: string): GraphStateRecord | undefined;
  /**
   * Write (or replace) one graph's state snapshot.
   *
   * Called INSIDE the caller's transaction so the state and the acceptance share
   * one boundary. A body that cannot be stored — unrepresentable as JSON, or
   * beyond {@link GRAPH_STATE_MAX_BYTES} — throws and fails the WHOLE
   * transaction: the batch that already wrote its receipt and event rolls back
   * with it, and no half-committed batch survives.
   */
  writeGraphState(record: GraphStateRecord): void;
  /** The persisted receipt for a submission key, or `undefined`. */
  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined;
  /** Every accepted event of one graph, in accepted order. */
  acceptedEvents(graphId: string): readonly AcceptedEventRecord[];
  /**
   * The artifact revisions an acceptance RETAINED for one attempt, or
   * `undefined` when it retained none (or the substrate keeps no accepted
   * results at all).
   *
   * OPTIONAL: a substrate without accepted-result storage simply answers
   * nothing, and a consumer that needs a revision REFUSES rather than falling
   * back to the mutable path the reference names (P4 item 5 / A17).
   */
  retainedArtifacts?(
    graphId: string,
    attemptId: string,
  ): readonly RetainedArtifactRef[] | undefined;
  /**
   * The accepted result one attempt's acceptance recorded, or `undefined` when
   * the substrate holds none for that attempt (D6's input binding).
   *
   * WHY THE DATA, NOT ONLY THE ARTIFACTS. {@link retainedArtifacts} answers
   * which revisions an acceptance retained, which is enough for a consumer that
   * only needs bytes; a consumer of a business VALUE also has to be handed what
   * was accepted, with a submission that carried no `data` at all kept distinct
   * from one that accepted JSON `null` (D1). A consumer that is handed the
   * artifact list alone can answer "which bytes" and never "what did it say".
   *
   * OPTIONAL, AND ABSENT IS NOT AN EMPTY VALUE. A substrate that keeps no
   * accepted results answers nothing, and a node that declares an input is then
   * BLOCKED by name rather than dispatched with a hole where its input should
   * be — the runtime never synthesizes a value for a read that did not happen.
   */
  readAcceptedResult?(
    graphId: string,
    attemptId: string,
  ): AcceptedResultEvidence | undefined;
  /**
   * The UNSETTLED effects of ONE RUN — rows still `pending` or `started`.
   * Terminal effects are never listed; that stream IS the resume set.
   *
   * RUN-SCOPED (G3). An effect is work one run's state authorized, and a graph
   * that has been re-executed has more than one run: answering with every
   * unsettled effect of the GRAPH would offer a later run's recovery the earlier
   * run's dispatches, and — because a superseded attempt's effect is
   * deliberately never rewound — could report the older run's abandoned work as
   * this run's. `runId` omitted means the graph's CURRENT run. A graph with no
   * run row has one implicit run and is answered in full.
   */
  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[];
  /**
   * The attempts of one RUN whose cancellation the PLATFORM CONFIRMED — the
   * `done` cancel effects, which are terminal and therefore absent from
   * {@link pendingEffects}.
   *
   * WHY A SEPARATE READ. A confirmed cancellation is the one fact that accounts
   * for an external execution the run abandoned: the dispatch effect stays
   * unsettled (a cancel never rewinds it), so the only evidence that the
   * execution is over is this row. A run may be re-executed when every
   * unsettled dispatch is either superseded, settled, or covered here — and a
   * caller that had to infer it from the unsettled set alone would never see it.
   * `runId` omitted means the graph's current run.
   */
  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[];
  /**
   * Write one NEW effect as the durable INTENT of work the transaction is
   * about to do — the atomic half of the outcome protocol's dispatch window.
   *
   * Called inside the SAME transaction as the state change the effect belongs
   * to, so a run that records a successor cannot commit the state without the
   * intent to start it (or the intent without the state that corroborates it).
   *
   * AN INTENT WRITE NEVER REWINDS A ROW. A row that already exists under
   * `(graphId, effectId)` is left EXACTLY as it is, whatever its status: a
   * second writer that raced this one must not move a `started` or terminal
   * effect back to `pending` and turn its settled history into a fresh
   * launch. The caller that needs a transition uses `markEffectStarted` /
   * `markEffectDone` / `markEffectFailed`, which carry their own terminal
   * guard.
   */
  writeEffect(record: PendingEffectRecord): void;
  markEffectStarted(graphId: string, effectId: string): EffectTransition;
  markEffectDone(graphId: string, effectId: string): EffectTransition;
  markEffectFailed(graphId: string, effectId: string): EffectTransition;
  /**
   * The run identity and trusted-control records of this substrate, or
   * `undefined` when it holds none.
   *
   * OPTIONAL, AND ABSENT IS NOT NEUTRAL. A substrate without this surface
   * cannot hold a control decision, so the run path reads NO control stop from
   * it (there is nothing to read) — while the control ENTRY refuses by name,
   * because a command it cannot record must not look applied. The shipped
   * store implements it; a focused test double need not.
   */
  readonly runs?: RunControlLedger;
  /**
   * The trusted-approval records of this substrate, or `undefined` when it
   * holds none.
   *
   * OPTIONAL, AND ABSENT IS NOT NEUTRAL — the same rule as {@link runs}. A
   * substrate without this surface cannot hold an approval request, so the
   * acceptance core reads NO pause from it (there is nothing to read); the
   * shipped store implements it, and the control entry refuses a command it
   * cannot record rather than treating a missing surface as "no request".
   */
  readonly approvals?: ApprovalLedger;
  /**
   * The dispatch budget reservations of this substrate, or `undefined` when it
   * holds none.
   *
   * OPTIONAL, AND ABSENT IS NOT NEUTRAL FOR A BUDGETED PLAN: a substrate
   * without this surface cannot hold a claim, so the runtime REFUSES to
   * dispatch a plan that declares a ceiling (`budget-unavailable`) rather than
   * arming attempts nothing gates. A plan that declares no ceiling needs no
   * claim, and dispatching it is not refused.
   */
  readonly budget?: BudgetLedger;
}

/**
 * The durable acceptance ledger PORT.
 *
 * Implementations own a durable substrate and must provide:
 * - ATOMIC commit: every write of a batch commits together or not at all, and
 *   `committed` is never returned for an uncommitted batch.
 * - IDEMPOTENT replay, conflict and settlement rules exactly as
 *   {@link CommitResult} states them.
 * - RESTART SEMANTICS: a new instance over the same store sees the same rows,
 *   and `pendingEffects` answers what a previous process left unsettled.
 * - A FORMAT GATE: a store whose format version is unknown, newer or older —
 *   or that is not this ledger at all, down to the columns of its tables — is
 *   refused, never recreated or downgraded.
 * - A CLOSED ledger refuses further use with a clear error, and `close` is
 *   idempotent.
 */
export interface AcceptanceLedger extends AcceptanceLedgerTx {
  /** The ledger layout this implementation writes. */
  readonly ledgerFormatVersion: number;
  /**
   * Run `fn` inside ONE transaction and return its result after COMMIT.
   *
   * This is the protocol's single atomic boundary: the receipt, the accepted
   * event, the graph state change and the pending effects commit together, and
   * the callback receives the same write surface so `writeGraphState` joins the
   * acceptance batch rather than landing beside it. The callback MUST be
   * synchronous — a callback that returns a promise would run its writes outside
   * the transaction — and a nested call is refused rather than silently becoming
   * a savepoint.
   *
   * A rejection inside the callback rolls EVERYTHING back, including a batch the
   * callback already committed, so a state that cannot be stored can never leave
   * a receipt, an event or an effect behind.
   */
  runInTransaction<R>(fn: (tx: AcceptanceLedgerTx) => R, mode?: "immediate"): R;
  /** Close the substrate. Idempotent; a closed ledger refuses further use. */
  close(): void;
}
