import { join } from "node:path";

import { readGraphView, type GraphView } from "../query/graph-query.ts";

import { errorText } from "../../utils/error-text.ts";
import {
  describeOutcomeStop, type OutcomeGraphPhase, type OutcomeStop, type OutcomeStopReason
} from "../outcome/graph-state.ts";
import { OutcomeStateError } from "../outcome/state-errors.ts";
import { ledgerFilePath } from "../ledger/sqlite-ledger.ts";
import type {
  ControlCommandName,
  EffectStatus,
  PendingEffectRecord,
  RunControlRecord,
} from "../ledger/types.ts";
import { engineStateDir } from "../persistence/paths.ts";
import {
  decodeStoredDefinition,
  describeStoreVerdict,
  type StoredDeclaredGraph,
} from "../persistence/declared-record.ts";
import { retiredEngineStateFiles } from "../store/format.ts";
import type { GraphStore } from "../store/graph-store.ts";
import { loadGraphStoreSync, type GraphStoreLoadResult } from "../store/load.ts";

// ── Blocker vocabulary ──────────────────────────────────────────────────────

/**
 * Everything that makes one graph unusable as drain evidence. A CLOSED
 * vocabulary: each code names one condition the audit decided from the store
 * itself, so a caller branches on the code instead of parsing a message.
 */
export type DrainAuditBlockerCode =
  | "state-store-unreadable"
  | "retired-state-record"
  | "corrupt-record"
  | "unsupported-version"
  | "unrunnable-definition"
  | "ledger-refused"
  | "ledger-unreadable"
  | "state-plan-mismatch"
  | "state-version-unsupported"
  | "state-malformed"
  | "state-unreadable";

/**
 * The blocker codes ONE graph's own classification can decide — the per-entry
 * subset of {@link DrainAuditBlockerCode}.
 *
 * The four store-level codes are decided ONCE for the whole store, before any
 * definition is classified, and the store path is what names their axis
 * (`storage`) and their detail. No per-entry projection receives one, and
 * spelling that as a type is what lets {@link blockerDimensionFor} and
 * {@link describeEntryBlocker} place every remaining member explicitly.
 */
export type DrainAuditEntryBlockerCode = Exclude<
  DrainAuditBlockerCode,
  "state-store-unreadable" | "retired-state-record" | "corrupt-record" | "unsupported-version"
>;

/** The axis a blocker belongs to, when one owns it. */
export type DrainAuditBlockerDimension =
  | "storage"
  | "contract"
  | "ledger"
  | "outcome-state";

/** One reason a graph cannot be used as drain evidence. */
export interface DrainAuditBlocker {
  readonly code: DrainAuditBlockerCode;
  /** The axis that owns the condition; absent when none does. */
  readonly dimension?: DrainAuditBlockerDimension;
  /** What was found. Wording is not API; the code is. */
  readonly detail: string;
  /** The graph id the blocker belongs to, when one was readable. */
  readonly graphId?: string;
  /** The retired container file the blocker names, when it is one. */
  readonly file?: string;
}

// ── Report model ────────────────────────────────────────────────────────────

/** The protocol an entry is bound to, as far as the audit could read it. */
export type DrainAuditProtocol = "outcome" | "unknown";

/** The three-way classification the drain decision reads. */
export type DrainAuditClassification = "terminal" | "in-flight" | "blocked";

/**
 * How long a readable in-flight record must have gone without a state update
 * before the audit will call it a STALE LOCK rather than work that may still be
 * moving. It is the whole threshold — nothing else in this module hard-codes an
 * idle duration — and every entry reports the value that was applied
 * ({@link DrainAuditStalenessFacts.staleAfterMs}), so a reader can recompute the
 * classification by hand instead of trusting it.
 *
 * THE BASIS, stated so it can be argued with rather than guessed at:
 *
 * - A live run commits its run state SYNCHRONOUSLY with every acceptance, so the
 *   only window in which a running graph produces no state update is while a
 *   dispatched task is executing. Silence is therefore evidence, not noise.
 * - The build's own liveness rule is that a `running` node past its
 *   staleness deadline is dead: `DEFAULT_NODE_STALE_TIMEOUT_MS` is 15
 *   minutes and the tool surface configures it on every engine it builds,
 *   persisting a `timeout` transition when it fires. A record older than
 *   that deadline, with nothing queued, is one whose own watchdog never fired —
 *   which is what a process that is no longer alive looks like.
 * - 24 hours is 96x that default deadline. The multiple is deliberate: a node
 *   may declare a `budget.timeout_ms` longer than the default, and a
 *   single long dispatch is the one legitimate reason for silence, so the
 *   threshold is set far above any plausible single task rather than just above
 *   the default.
 * - It is a JUDGEMENT, not a protocol invariant, and it is not derived from the
 *   store it is applied to. For the reading that motivated it — records 9 to 13
 *   days old — it is decisive with two orders of magnitude to spare, and a
 *   caller that disagrees passes its own value through
 *   {@link DrainAuditOptions.staleAfterMs} rather than editing this module.
 */
export const STALE_LOCK_IDLE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a readable in-flight record looks dead or may still be moving.
 *
 * This is an INFERENCE from the facts below, never a rewrite: the audit reads
 * the store and changes nothing, so a `stale-lock` verdict resolves no
 * lock, re-dispatches nothing and deletes nothing. It answers one question and
 * only that one — "is any live process plausibly advancing this record?":
 *
 * - `stale-lock` — nothing is queued (no armed attempt and no unsettled
 *   effect) AND the last state update is at least
 *   {@link STALE_LOCK_IDLE_THRESHOLD_MS} old. No live run is advancing it.
 * - `actively-executing` — something is queued OR the last update is
 *   inside the threshold. The audit REFUSES to call this dead; that is not the
 *   same as observing a live process, and the facts that decided it stay on the
 *   entry.
 */
export type DrainAuditStaleness = "stale-lock" | "actively-executing";

/**
 * The staleness reading for one readable in-flight record: the inference, the
 * threshold applied, and every fact it was drawn from.
 *
 * Present exactly on a readable `in-flight` entry — never on a
 * `terminal` one (it takes no further step, so there is no lock to judge)
 * and never on a `blocked` one (nothing about it is known well enough to
 * infer anything; the blocker is the answer).
 */
export interface DrainAuditStalenessFacts {
  /** Epoch ms of the record's own last state update, as persisted. */
  readonly lastUpdatedAt: number;
  /**
   * How long ago that was, in ms. Clamped at 0: a timestamp in the future
   * (clock skew between the writing and reading process) is reported as "just
   * now", never as a negative age that would read as ancient.
   */
  readonly idleMs: number;
  /** The threshold this entry was classified against. */
  readonly staleAfterMs: number;
  readonly staleness: DrainAuditStaleness;
  /** Whether the record holds work the engine has not consumed. */
  readonly hasQueuedWork: boolean;
}

/** One node the run state records as in flight. */
export interface DrainAuditArmedNode {
  readonly nodeId: string;
  /** The attempt a submission must settle (never the credential). */
  readonly attemptId: string;
}

/** One effect the store still records `pending` or `started`. */
export interface DrainAuditEffect {
  readonly effectId: string;
  readonly attemptId: string;
  readonly kind: string;
  readonly status: EffectStatus;
}

/** The persisted stop an outcome run ended on. */
export interface DrainAuditStop {
  readonly reason: OutcomeStopReason;
  /** The one shared formatter's description of the stop. */
  readonly summary: string;
}

/**
 * The TRUSTED CONTROL FACT that stopped one run.
 *
 * A controlled run stays `in-flight` for the verdict below — the stop leaves
 * unsettled effects, and possibly an external task nobody confirmed, behind —
 * but the entry NAMES the stop, its reason and the instant it was decided, so
 * "in flight" is never read as "still advancing": every write refuses and
 * nothing moves the record again without a new command.
 */
export interface DrainAuditControl {
  readonly command: ControlCommandName;
  readonly reason: string;
  /** Epoch milliseconds the stopping command was decided at. */
  readonly decidedAt: number;
  readonly decidedBySession?: string;
  readonly decidedByAgent?: string;
}

/** One graph's audited record. */
export interface DrainAuditEntry {
  readonly graph?: GraphView;
  /** The graph id this entry was read from — the store's own key. */
  readonly graphId: string;
  readonly protocol: DrainAuditProtocol;
  readonly classification: DrainAuditClassification;
  /** The persisted phase, exactly as recorded. */
  readonly phase?: OutcomeGraphPhase;
  /** The definition's own content-addressed plan revision. */
  readonly planRevision?: string;
  /** Outcome only: nodes the run state records as in flight. */
  readonly armed?: readonly DrainAuditArmedNode[];
  /** Outcome only: effects still `pending` or `started`. */
  readonly unsettledEffects?: readonly DrainAuditEffect[];
  /** Outcome only: present exactly when the run ended on a declared stop. */
  readonly stop?: DrainAuditStop;
  /**
   * Outcome only: the durable control fact when a trusted command STOPPED the
   * run. Read from the same store as the rest of the entry, and present only
   * when the run carries one — a control row this build cannot
   * read is a `state-unreadable` blocker, never an entry that silently looks
   * uncontrolled.
   */
  readonly control?: DrainAuditControl;
  /**
   * Outcome only: whether the store holds a run-state row for this graph.
   * `false` means the first execution is still owed, not that the state
   * was lost and not that it is unreadable — a state this build cannot read is
   * a blocker.
   */
  readonly hasState?: boolean;
  /**
   * In-flight only: the stale-lock inference and the facts behind it. Absent on
   * a terminal entry (quiescent, so no lock exists) and on a blocked one
   * (unreadable, so nothing may be inferred).
   */
  readonly staleness?: DrainAuditStalenessFacts;
  /** Every blocker code observed for this entry, in report order. */
  readonly blockerCodes: readonly DrainAuditEntryBlockerCode[];
}

/** The store-level reading the report is built on. */
export type DrainAuditLedgerStatus = "opened" | "absent" | "refused" | "unreadable";

/** Counts, including the ones the three-way partition does NOT carry. */
export interface DrainAuditTotals {
  /** Definitions found in the store. */
  readonly graphs: number;
  /** Readable and quiescent. */
  readonly terminal: number;
  /** Readable with work still owed. */
  readonly inFlight: number;
  /** Unreadable or refused by a gate. */
  readonly blocked: number;
  /** Of the in-flight entries, those bound to the outcome protocol. */
  readonly outcomeInFlight: number;
  /**
   * Of the in-flight entries, those the staleness inference calls
   * `stale-lock`: nothing queued and no state update for at least the
   * applied threshold. A count of READABLE records, not a write: the audit
   * resolves no lock and retires nothing.
   */
  readonly staleLocks: number;
  /**
   * Of the in-flight entries, those it refuses to call dead — something is
   * queued or the last update is inside the threshold. `staleLocks` and
   * this field always sum to {@link inFlight}, which is what makes the pair
   * checkable rather than merely informative.
   */
  readonly activelyExecuting: number;
  /** Unsettled effects across every outcome entry, terminal included. */
  readonly unsettledEffects: number;
  /** Blocker count per code, over the whole report. */
  readonly blockersByCode: Readonly<Partial<Record<DrainAuditBlockerCode, number>>>;
}

/**
 * The drain verdict.
 *
 * `drained` requires all three: no blocker, no in-flight graph and no
 * unsettled effect. `blocked` wins over `in-flight`: an unreadable
 * record could be anything, and the drain decision must resolve it before it can
 * be called safe.
 */
export type DrainAuditVerdict = "drained" | "in-flight" | "blocked";

/** The whole audit. Every array is in deterministic store order. */
export interface DrainAuditReport {
  /** The workspace directory the audit was addressed to. */
  readonly directory: string;
  /** The store directory actually read. */
  readonly storeDirectory: string;
  /** The authoritative store file path (reported even when it is absent). */
  readonly ledgerFilePath: string;
  readonly ledger: DrainAuditLedgerStatus;
  /** One entry per stored definition, sorted by graph id. */
  readonly entries: readonly DrainAuditEntry[];
  /** Every blocker, store-level and per-entry, in report order. */
  readonly blockers: readonly DrainAuditBlocker[];
  readonly totals: DrainAuditTotals;
  /**
   * THE ONE AUTHORITY for the drain decision. `drained` used to be a second
   * encoding of this fact on the same object, so the two could disagree; the
   * public `graph_audit` JSON still carries `drained`, projected from this field
   * at the tool edge where a reader expects it.
   */
  readonly verdict: DrainAuditVerdict;
}

/** Inputs for {@link auditGraphStore}. */
export interface DrainAuditOptions {
  /** Workspace directory the audit is addressed to (names the report). */
  readonly directory: string;
  /** Host-attributed caller; absent/empty retains the administrative store-wide audit. */
  readonly sessionId?: string;
  /**
   * The directory the graph store is opened from. Defaults to the workspace
   * state directory (`engineStateDir(directory)`).
   *
   * A host that keeps its store at its OWN declared root — the same root the
   * submission ingress opens its ledger at — passes that root here, so the audit
   * reads the store the run actually wrote instead of reporting a healthy graph
   * as "store absent".
   */
  readonly ledgerDirectory?: string;
  /**
   * Where the RETIRED per-graph v2 containers would be, when that is a different
   * directory from the store. Defaults to the workspace state directory. This
   * build does not read them, but it must report them: an operator cannot call a
   * workspace drained while records it cannot decode are still on disk.
   */
  readonly retiredRecordDirectory?: string;
  /**
   * Read "now" for the staleness inference; defaults to `Date.now`.
   * Injected by a caller (or a test) that must classify against a fixed instant
   * instead of the wall clock — the audit is read-only either way.
   *
   * Must return a safe-integer epoch in milliseconds. A non-finite or
   * non-integer answer is refused with a RangeError rather than silently
   * classifying live work as a stale lock.
   */
  readonly now?: () => number;
  /**
   * Override the idle threshold the staleness inference applies; defaults to
   * {@link STALE_LOCK_IDLE_THRESHOLD_MS}. The value actually used is reported on
   * every classified entry, so an override is visible in the report and a
   * reviewer can recompute the classification.
   *
   * Must be a finite non-negative number; an invalid override is refused with a
   * RangeError rather than misclassifying in-flight records.
   */
  readonly staleAfterMs?: number;
}

// ── Small helpers ───────────────────────────────────────────────────────────

/** One blocker, with the graph (and file, when it is one) it belongs to. */
function blocker(
  code: DrainAuditBlockerCode,
  detail: string,
  where: { readonly graphId?: string; readonly file?: string },
  dimension?: DrainAuditBlockerDimension,
): DrainAuditBlocker {
  return Object.freeze({
    code,
    ...(dimension === undefined ? {} : { dimension }),
    detail,
    ...(where.graphId === undefined ? {} : { graphId: where.graphId }),
    ...(where.file === undefined ? {} : { file: where.file }),
  });
}

/** A blocked entry: a definition the audit could not classify. */
function blockedEntry(
  graphId: string,
  codes: readonly DrainAuditEntryBlockerCode[],
): DrainAuditEntry {
  return Object.freeze({
    graphId,
    protocol: "unknown" as const,
    classification: "blocked" as const,
    blockerCodes: Object.freeze([...codes]),
  });
}

/** Project one effect row into the report's own shape. */
function toAuditEffect(effect: Omit<PendingEffectRecord, "payload">): DrainAuditEffect {
  return Object.freeze({
    effectId: effect.effectId,
    attemptId: effect.attemptId,
    kind: effect.kind,
    status: effect.status,
  });
}

/** Project one persisted stop into the report's own shape. */
function toAuditStop(stop: OutcomeStop): DrainAuditStop {
  return Object.freeze({
    reason: stop.reason,
    summary: describeOutcomeStop(stop),
  });
}

/** Project one stored run-control record into the report's own shape. */
function toAuditControl(control: RunControlRecord): DrainAuditControl {
  return Object.freeze({
    command: control.command,
    reason: control.reason,
    decidedAt: control.decidedAt,
    ...(control.decidedBy === undefined
      ? {}
      : {
        decidedBySession: control.decidedBy.sessionId,
        ...(control.decidedBy.agentId === undefined
          ? {}
          : { decidedByAgent: control.decidedBy.agentId }),
      }),
  });
}

// ── Entry classification ────────────────────────────────────────────────────

/**
 * One record's queue. Internal: the report exposes the fact through
 * {@link DrainAuditStalenessFacts} and the entry's own work fields, never as
 * this alias.
 */
interface EntryQueue {
  /** Whether the record holds work the engine has not consumed. */
  readonly hasQueuedWork: boolean;
}

/** Everything a classification pass may add to an entry. */
interface EntryBody {
  readonly graph?: GraphView;
  readonly protocol: DrainAuditProtocol;
  readonly classification: DrainAuditClassification;
  readonly phase?: OutcomeGraphPhase;
  readonly planRevision?: string;
  readonly armed?: readonly DrainAuditArmedNode[];
  readonly unsettledEffects?: readonly DrainAuditEffect[];
  readonly stop?: DrainAuditStop;
  /** The run's durable control fact, when the store holds a readable one. */
  readonly control?: DrainAuditControl;
  readonly hasState?: boolean;
  /** The record's own last state-update timestamp, when it holds one. */
  readonly lastUpdatedAt?: number;
  /** The record's queue, when it holds one. Internal — never reported as-is. */
  readonly queue?: EntryQueue;
  readonly blockerCodes: readonly DrainAuditEntryBlockerCode[];
  /**
   * Per-code detail that OVERRIDES the generic sentence, for a blocker whose
   * concrete cause (a contained error's text, say) is evidence the caller
   * should see. Absent codes fall back to {@link describeEntryBlocker}.
   */
  readonly blockerDetails?: Readonly<
    Partial<Record<DrainAuditBlockerCode, string>>
  >;
}

/** The outcome protocol's queue: armed attempts and unsettled effects. */
function outcomeQueue(armedCount: number, effectCount: number): EntryQueue {
  return Object.freeze({ hasQueuedWork: armedCount > 0 || effectCount > 0 });
}

/**
 * The queue of a graph that was declared but never started. Its queue is the
 * FIRST EXECUTION ITSELF: the run path starts the graph from the stored plan at
 * any time, so the record is not a dead lock and must never be reported as one.
 * No frontier exists to report — there is no run state yet — so only
 * `hasQueuedWork` is carried.
 */
const UNSTARTED_OUTCOME_QUEUE: EntryQueue = Object.freeze({
  hasQueuedWork: true,
});

/**
 * Decide one in-flight record's staleness — the SINGLE owner of the rule.
 *
 * `stale-lock` requires BOTH halves: nothing queued and no state update
 * for at least the threshold. Either half alone keeps the entry
 * `actively-executing`, because the audit must not call a record dead on
 * evidence that does not support it.
 */
function stalenessFacts(
  lastUpdatedAt: number,
  queue: EntryQueue,
  now: number,
  staleAfterMs: number,
): DrainAuditStalenessFacts {
  const idleMs = Number.isFinite(now) && Number.isFinite(lastUpdatedAt)
    ? Math.max(0, now - lastUpdatedAt)
    : 0;
  const staleness: DrainAuditStaleness =
    !Number.isFinite(idleMs) ||
    !Number.isFinite(staleAfterMs) ||
    queue.hasQueuedWork ||
    idleMs < staleAfterMs
      ? "actively-executing"
      : "stale-lock";
  return Object.freeze({
    lastUpdatedAt,
    idleMs,
    staleAfterMs,
    staleness,
    hasQueuedWork: queue.hasQueuedWork,
  });
}

/**
 * Classify one DECODED definition against the store's run state.
 *
 * The definition's own gates have already run (`decodeStoredDefinition`),
 * so this pass only reads the run: the state row through the strict versioned
 * reader, against the SAVED plan. A state this build cannot read is a BLOCKER,
 * never a clean start and never a guess.
 */
function outcomeStateBlockerOf(
  error: unknown,
): { readonly code: DrainAuditEntryBlockerCode; readonly detail: string } {
  if (error instanceof OutcomeStateError) {
    switch (error.problem) {
      case "state-plan-mismatch":
        return { code: "state-plan-mismatch", detail: errorText(error) };
      case "unsupported-state-version":
        return { code: "state-version-unsupported", detail: errorText(error) };
      case "malformed-state":
        return { code: "state-malformed", detail: errorText(error) };
      default:
        break;
    }
  }
  // Any other contained failure is NOT evidence that the body shape is wrong;
  // report it as unreadable rather than folding every error into state-malformed.
  return { code: "state-unreadable", detail: errorText(error) };
}

function classifyOutcome(declared: StoredDeclaredGraph, store: GraphStore): EntryBody {
  let graph: GraphView;
  try { graph = store.transaction(() => readGraphView(store, declared.graphId)); }
  catch (error) {
    const stateBlocker = outcomeStateBlockerOf(error);
    return {
      protocol: "outcome",
      classification: "blocked",
      planRevision: declared.plan.planRevision,
      blockerCodes: [stateBlocker.code],
      blockerDetails: { [stateBlocker.code]: stateBlocker.detail },
    };
  }
  const run = graph.current;
  const effects = graph.runs.flatMap((entry) => entry.unsettledEffects).map(toAuditEffect);
  const armed = graph.nodes.flatMap((node) => node.status === "dispatched" && node.attemptId !== undefined
    ? [{ nodeId: node.nodeId, attemptId: node.attemptId }] : []);
  return {
    graph, protocol: "outcome", classification: graph.phase === "complete" || graph.phase === "stopped" ? "terminal" : "in-flight",
    phase: graph.phase, planRevision: graph.planRevision, hasState: run !== undefined,
    armed, unsettledEffects: effects, lastUpdatedAt: graph.updatedAt,
    queue: run === undefined ? UNSTARTED_OUTCOME_QUEUE : outcomeQueue(armed.length, effects.length),
    ...(run?.control === undefined ? {} : { control: toAuditControl(run.control) }),
    ...(run?.stop === undefined ? {} : { stop: toAuditStop(run.stop) }),
    blockerCodes: [],
  };
}

function entryForDefinition(
  graphId: string,
  decoded: ReturnType<typeof decodeStoredDefinition>,
  store: GraphStore | undefined,
  storeBlocker: DrainAuditEntryBlockerCode | undefined,
  now: number,
  staleAfterMs: number,
): {
  readonly entry: DrainAuditEntry;
  readonly blockers: readonly DrainAuditBlocker[];
} {
  if (decoded.kind === "refused") {
    const detail = decoded.issues
      .map((issue) => "[" + issue.code + "] " + issue.path + ": " + issue.message)
      .join("; ");
    return {
      entry: blockedEntry(graphId, ["unrunnable-definition"]),
      blockers: [
        blocker("unrunnable-definition", detail, { graphId }, "contract"),
      ],
    };
  }
  if (store === undefined) {
    // The store could not be opened, so this definition was never reached; the
    // store-level blocker is the answer and every graph inherits it.
    return {
      entry: blockedEntry(graphId, [storeBlocker ?? "ledger-unreadable"]),
      blockers: [],
    };
  }

  const body = classifyOutcome(decoded.declared, store);
  // The queue is an INPUT to the staleness inference and `blockerDetails` is
  // the per-blocker evidence channel used to build the BLOCKER objects below;
  // neither is part of the public entry model. Both are dropped here so a
  // blocked entry cannot leak internal fields into `graph_audit` JSON.
  const { lastUpdatedAt, queue, blockerDetails, ...reportable } = body;
  const staleness =
    body.classification === "in-flight" &&
      lastUpdatedAt !== undefined &&
      queue !== undefined
      ? stalenessFacts(lastUpdatedAt, queue, now, staleAfterMs)
      : undefined;
  const entry: DrainAuditEntry = Object.freeze({
    graphId,
    ...reportable,
    ...(staleness === undefined ? {} : { staleness }),
    blockerCodes: Object.freeze([...body.blockerCodes]),
  });
  return {
    entry,
    blockers: body.blockerCodes.map((code) =>
      blocker(
        code,
        blockerDetails?.[code] ?? describeEntryBlocker(code, graphId),
        { graphId },
        blockerDimensionFor(code),
      ),
    ),
  };
}

/**
 * The axis a per-entry blocker code belongs to.
 *
 * EVERY member owns one, and the `default` arm is the guard that makes a code
 * added to the entry vocabulary a compile error here until it is placed — the
 * store-level codes carry `storage` in the store path and are not members of
 * this function's parameter.
 */
function blockerDimensionFor(
  code: DrainAuditEntryBlockerCode,
): DrainAuditBlockerDimension {
  switch (code) {
    case "ledger-refused":
    case "ledger-unreadable":
      return "ledger";
    case "unrunnable-definition":
      return "contract";
    case "state-plan-mismatch":
    case "state-version-unsupported":
    case "state-malformed":
    case "state-unreadable":
      return "outcome-state";
    default: {
      const never: never = code;
      return never;
    }
  }
}

/** One honest sentence for a per-entry blocker, derived from its code. */
function describeEntryBlocker(
  code: DrainAuditEntryBlockerCode,
  graphId: string,
): string {
  switch (code) {
    case "unrunnable-definition":
      return (
        "graph " + JSON.stringify(graphId) +
        " has a stored definition this build cannot run"
      );
    case "ledger-refused":
      return (
        "graph " + JSON.stringify(graphId) +
        " keeps its run state in the graph store, which exists but is not a " +
        "store this build may read"
      );
    case "ledger-unreadable":
      return (
        "graph " + JSON.stringify(graphId) +
        " keeps its run state in the graph store, which could not be opened " +
        "for reading"
      );
    case "state-plan-mismatch":
      return (
        "graph " + JSON.stringify(graphId) +
        " has a run-state row bound to a different graph or plan revision than " +
        "the definition it belongs to"
      );
    case "state-version-unsupported":
      return (
        "graph " + JSON.stringify(graphId) +
        " has a run-state row written in a body version this build has no " +
        "reader for — refusing it rather than reading it partially"
      );
    case "state-malformed":
      return (
        "graph " + JSON.stringify(graphId) +
        " has a run-state row that is not the shape its declared body version " +
        "defines"
      );
    case "state-unreadable":
      return (
        "graph " + JSON.stringify(graphId) +
        " has a run-state row the strict reader could not process (an " +
        "unexpected error was contained)"
      );
    default: {
      // EVERY entry-level code has its sentence above; the store-level codes
      // carry their own verdict text and `storage` dimension in the store path
      // and are not members of this function's parameter, so a code that
      // reaches this arm is one the entry vocabulary gained without a sentence.
      const never: never = code;
      return never;
    }
  }
}

// ── Retired records ─────────────────────────────────────────────────────────

// ── The audit ───────────────────────────────────────────────────────────────

/**
 * Audit one workspace's graph store, READ-ONLY.
 *
 * TOTAL: a missing store is an empty report, an unreadable store is one
 * store-level blocker, and every per-graph failure is contained as its own
 * entry. Nothing is thrown for a state of the store; a thrown exception here
 * would be a bug in the audit, not a fact about a graph.
 */
function auditNowOf(now: (() => number) | undefined): number {
  const instant = (now ?? Date.now)();
  if (typeof instant !== "number" || !Number.isSafeInteger(instant)) {
    throw new RangeError(
      "auditGraphStore: now() must return a safe-integer epoch in milliseconds",
    );
  }
  return instant;
}

function auditStaleAfterMsOf(value: number | undefined): number {
  const threshold = value ?? STALE_LOCK_IDLE_THRESHOLD_MS;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) {
    throw new RangeError(
      "auditGraphStore: staleAfterMs must be a finite non-negative number",
    );
  }
  return threshold;
}

export async function auditGraphStore(
  options: DrainAuditOptions,
): Promise<DrainAuditReport> {
  const defaultStateDirectory = engineStateDir(options.directory);
  const storeDirectory = options.ledgerDirectory ?? defaultStateDirectory;
  const retiredDirectory = options.retiredRecordDirectory ?? defaultStateDirectory;
  const sessionId = options.sessionId || undefined;
  const filePath = ledgerFilePath(storeDirectory);
  // "Now" is read ONCE: every entry in one report is classified against the
  // same instant, so two entries with the same age cannot land on opposite sides
  // of the threshold because the audit took a while. Both overrides are
  // validated BEFORE any classification: a NaN/negative threshold must never
  // turn an in-flight record into a stale-lock verdict.
  const now = auditNowOf(options.now);
  const staleAfterMs = auditStaleAfterMsOf(options.staleAfterMs);

  const blockers: DrainAuditBlocker[] = [];
  const entries: DrainAuditEntry[] = [];

  // 1. The retired per-graph containers, BEFORE the store is opened: they are
  //    the records this build refuses to interpret, and a workspace that still
  //    holds one is never drained whatever the store says.
  for (const name of sessionId ? [] : retiredEngineStateFiles(retiredDirectory)) {
    blockers.push(
      blocker(
        "retired-state-record",
        "the retired per-graph engine-state container " +
        join(retiredDirectory, name) +
        " is still present; this build neither reads it nor converts it, so " +
        "its graph must be inventoried and archived before the workspace can " +
        "be called drained",
        { file: name },
        "storage",
      ),
    );
  }

  // 2. The store, opened READ-ONLY through the format gate and never created.
  //    A refusal is a store-level blocker that every definition inherits, and
  //    an absent store is a fact about the whole report.
  const loaded: GraphStoreLoadResult = loadGraphStoreSync(storeDirectory);
  let store: GraphStore | undefined;
  let ledgerStatus: DrainAuditLedgerStatus;
  let storeBlocker: DrainAuditEntryBlockerCode | undefined;
  if (loaded.kind === "valid") {
    store = loaded.value;
    ledgerStatus = "opened";
  } else if (loaded.kind === "absent") {
    ledgerStatus = "absent";
  } else if (loaded.kind === "unsupported") {
    ledgerStatus = "refused";
    storeBlocker = "ledger-refused";
    blockers.push(
      blocker(
        "ledger-refused",
        sessionId ? "Graph store unavailable for this session" :
          "graph store " + filePath + " is not a store this build may read (" + describeStoreVerdict(loaded) + ")",
        {},
        "ledger",
      ),
    );
  } else if (loaded.kind === "corrupt") {
    ledgerStatus = "unreadable";
    storeBlocker = "ledger-unreadable";
    blockers.push(
      blocker(
        "ledger-unreadable",
        sessionId ? "Graph store unavailable for this session" :
          "graph store " + filePath + " could not be read (" + describeStoreVerdict(loaded) + ")",
        {},
        "ledger",
      ),
    );
  } else {
    // `migration-required` is uninhabited while no conversion is
    // registered; reported by name rather than folded into another branch.
    ledgerStatus = "refused";
    storeBlocker = "ledger-refused";
    blockers.push(
      blocker(
        "ledger-refused",
        sessionId ? "Graph store unavailable for this session" :
          "graph store " + filePath + " needs a registered conversion (" + describeStoreVerdict(loaded) + ")",
        {},
        "ledger",
      ),
    );
  }

  // 3. Every stored definition, classified against the same store. The store's
  //    own row gate is total over raw SQL, and each failure is contained, so one
  //    hostile row cannot hide the rest of the store.
  let graphIds: readonly string[] = [];
  // Per-graph origin failures under a session filter are contained to THAT
  // graph: one malformed origin row must not wipe the matching inventory.
  const originFailures = new Map<string, string>();
  if (store !== undefined) {
    const openStore = store;
    let inventory: readonly string[] = [];
    try {
      inventory = openStore.definitionGraphIds();
    } catch (error) {
      blockers.push(
        blocker(
          "state-store-unreadable",
          sessionId ? "Graph inventory unavailable for this session" :
            "the graph store " + storeDirectory + " could not be listed: " + errorText(error),
          {},
          "storage",
        ),
      );
    }
    if (sessionId === undefined) {
      graphIds = inventory;
    } else {
      const matching: string[] = [];
      for (const graphId of inventory) {
        try {
          if (openStore.readInvocationOrigin(graphId)?.sessionId === sessionId) {
            matching.push(graphId);
          }
        } catch (error) {
          // The graph cannot be attributed to the session because its origin
          // row is unreadable; report it as its own blocked entry + blocker and
          // keep auditing every other graph.
          originFailures.set(graphId, errorText(error));
          matching.push(graphId);
        }
      }
      graphIds = matching;
    }
  }
  try {
    for (const graphId of graphIds) {
      const originFailure = originFailures.get(graphId);
      if (originFailure !== undefined) {
        entries.push(blockedEntry(graphId, ["ledger-unreadable"]));
        blockers.push(
          blocker(
            "ledger-unreadable",
            "graph " +
            JSON.stringify(graphId) +
            " could not be attributed to the session because its invocation origin row is unreadable (" +
            originFailure +
            ")",
            { graphId },
            "ledger",
          ),
        );
        continue;
      }
      let decoded: ReturnType<typeof decodeStoredDefinition>;
      try {
        const row = store?.readDefinition(graphId);
        if (row === undefined) continue;
        decoded = decodeStoredDefinition(row);
      } catch (error) {
        entries.push(blockedEntry(graphId, ["unrunnable-definition"]));
        blockers.push(
          blocker(
            "unrunnable-definition",
            "graph " + JSON.stringify(graphId) +
            " has a definition row the store could not read (" +
            errorText(error) + ")",
            { graphId },
            "contract",
          ),
        );
        continue;
      }
      const audited = entryForDefinition(
        graphId,
        decoded,
        store,
        storeBlocker,
        now,
        staleAfterMs,
      );
      entries.push(audited.entry);
      blockers.push(...audited.blockers);
    }
  } finally {
    // The audit owns the handle only when it opened it.
    store?.close();
  }

  // 4. Counts. The three-way partition is the headline; the protocol split and
  //    the effect count are what the drain decision actually turns on.
  let terminal = 0;
  let inFlight = 0;
  let blocked = 0;
  let outcomeInFlight = 0;
  let staleLocks = 0;
  let activelyExecuting = 0;
  let unsettledEffects = 0;
  const blockersByCode: Partial<Record<DrainAuditBlockerCode, number>> = {};
  for (const entry of entries) {
    if (entry.classification === "terminal") terminal += 1;
    else if (entry.classification === "in-flight") {
      inFlight += 1;
      if (entry.protocol === "outcome") outcomeInFlight += 1;
      // Every in-flight entry is readable, so every one of them carries the
      // inference: the pair sums to inFlight by construction.
      if (entry.staleness?.staleness === "stale-lock") staleLocks += 1;
      else activelyExecuting += 1;
    } else blocked += 1;
    unsettledEffects += entry.unsettledEffects?.length ?? 0;
  }
  for (const entry of blockers) {
    blockersByCode[entry.code] = (blockersByCode[entry.code] ?? 0) + 1;
  }

  // 5. The verdict. NOT a count: every half is required.
  const verdict: DrainAuditVerdict =
    blockers.length > 0
      ? "blocked"
      : inFlight > 0 || unsettledEffects > 0
        ? "in-flight"
        : "drained";

  return Object.freeze({
    directory: options.directory,
    storeDirectory,
    ledgerFilePath: filePath,
    ledger: ledgerStatus,
    entries: Object.freeze(entries),
    blockers: Object.freeze(blockers),
    totals: Object.freeze({
      graphs: graphIds.length,
      terminal,
      inFlight,
      blocked,
      outcomeInFlight,
      staleLocks,
      activelyExecuting,
      unsettledEffects,
      blockersByCode: Object.freeze(blockersByCode),
    }),
    verdict,
  });
}
