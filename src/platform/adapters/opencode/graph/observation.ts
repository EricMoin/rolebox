/**
 * Session observation and bounded per-session state for the opencode-family
 * declared-graph host.
 *
 * Owns the platform pull-read cache, status-event state, recorded session ends
 * and post-end outcome reads. The host owns the `ended` / `statusEvents` maps
 * (they are shared with tests and settlement), and this module mutates them
 * through the references handed in.
 */

import type { HostExecutionIdentity } from "../../../../graph/host/index.ts";
import type { HostExecutionObservation } from "../../../../graph/host/outcome-host.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import {
  idleReason,
  namesNoStatusReason,
  noSessionReadReason,
  terminalOutcomeReason,
} from "./reasons.ts";
import type {
  OpencodeGraphSessionPort,
  OpencodeGraphSessionReading,
  RecordedSessionEnd,
} from "./types.ts";

export interface OpencodeSessionObserverDeps {
  readonly session: OpencodeGraphSessionPort;
  readonly maxTrackedSessions: number;
  readonly ended: Map<string, RecordedSessionEnd>;
  readonly statusEvents: Map<string, "idle" | "busy" | "retry">;
  readonly isClosed: () => boolean;
}

export class OpencodeSessionObserver {
  private readonly deps: OpencodeSessionObserverDeps;
  /** The last session reading (null = the platform named no reading at all). */
  private readonly statusReadings = new Map<string, OpencodeGraphSessionReading | null>();
  /** Session reads currently in flight, so a burst of questions issues ONE read. */
  private readonly statusReads = new Set<string>();
  /** Why the last session read failed, keyed by session id. */
  private readonly statusFailures = new Map<string, string>();
  /** Sessions whose post-end terminal-outcome read is still in flight. */
  private readonly pendingOutcomeReads = new Set<string>();

  constructor(deps: OpencodeSessionObserverDeps) {
    this.deps = deps;
  }

  /**
   * Record one session end (upgrading a recorded `ended` to `errored`, never
   * downgrading) in the host's bounded ended map.
   */
  recordEnd(sessionID: string, kind: "ended" | "errored"): void {
    const previous = this.deps.ended.get(sessionID);
    if (previous === undefined || (previous.kind === "ended" && kind === "errored")) {
      setBoundedMap(
        this.deps.ended,
        sessionID,
        Object.freeze({
          kind,
          reason:
            kind === "errored"
              ? "the platform reported session " +
                JSON.stringify(sessionID) +
                " ended with an error (a session.error event): the turn is over and it did NOT " +
                "reach a declared outcome"
              : "the platform reported session " +
                JSON.stringify(sessionID) +
                " ended (a session.idle event): the turn is over",
        }),
        this.deps.maxTrackedSessions,
      );
    }
  }

  /** Record one typed `session.status` activity state in the bounded map. */
  noteStatus(sessionID: string, state: "idle" | "busy" | "retry"): void {
    setBoundedMap(this.deps.statusEvents, sessionID, state, this.deps.maxTrackedSessions);
  }

  /**
   * THE PLATFORM'S OWN ANSWER ABOUT ONE CONFIRMED EXECUTION — TOTAL
   * and SYNCHRONOUS, like every other platform's port.
   *
   * ONE ORDERED READING over the two sources the platform actually exposes:
   *
   *  a. the END this host recorded (`noteSessionEnded`): an errored end is a
   *     failure, and an end the platform ALSO recorded a failing terminal
   *     outcome for is that outcome — a session the platform itself marked
   *     failed is never reported completed. While a post-end terminal-outcome
   *     read is in flight the answer is `unknown` (the outcome that could turn
   *     the end into a failure has not landed yet); once it lands without a
   *     failure, an `ended` session is answered `completed` as an OBSERVATION
   *     (never a settlement);
   *  b. a FRESH `session.status` event state of `busy` / `retry`, and an
   *     execution this host dispatched whose end it has not recorded and whose
   *     state no event has overridden: the turn is still in flight;
   *  c. the session's own TERMINAL OUTCOME from the pull read: `succeeded` is a
   *     completion, `failed` / `interrupted` a failure named in the platform's
   *     own word;
   *  d. an `idle` state — from the event feed or from the pull read — with no
   *     outcome: the turn is over and NOTHING read a declared outcome, so the
   *     answer is `unknown`, never `completed`;
   *  e. nothing readable at all: `unknown`, naming exactly which read is missing
   *     or failed. `unknown` keeps the attempt in flight and is REPORTED — it is
   *     never rounded into an end, and an end event is never itself a
   *     settlement (the plan's acceptance decides completion).
   *
   * WHY `idle` IS NOT `completed`. An idle session says THE TURN IS OVER, not
   * that the attempt reached a DECLARED outcome. Completion is a plan fact: the
   * plan's acceptance core decides it, and a worker's `graph_submit_outcome` is
   * the submission that carries it. Reporting `completed` for an idle session
   * would settle an attempt through a channel the plan never authorized — the
   * exact fabrication the host contract forbids. A recorded session-END event
   * is different: it reports the turn over as an observation, which the
   * settlement path then hands to the plan's own completion gate (and never
   * treats as an outcome).
   *
   * WHY `time.idle` IS NOT READ. The platform's `Session.Info` carries an
   * `idle?: number` timestamp, and "this session is idle now" would be an
   * inference from the field's NAME. The typed `session.status` event and the
   * `outcome` enum say the same things in the platform's own words, so no state
   * decision here is ever taken from that timestamp.
   */
  observe(
    execution: HostExecutionIdentity,
    isDispatched: (executionId: string) => boolean,
  ): HostExecutionObservation {
    if (this.deps.isClosed()) {
      return Object.freeze({ kind: "unknown" as const, reason: "the opencode graph host is closed" });
    }
    const executionId = execution.executionId;
    const ended = this.deps.ended.get(executionId);
    if (ended !== undefined) return this.endedReading(executionId, ended);
    const eventState = this.deps.statusEvents.get(executionId);
    if (eventState === "busy" || eventState === "retry") {
      return Object.freeze({ kind: "running" as const });
    }
    if (eventState === undefined && isDispatched(executionId)) {
      // THE HOST'S OWN DISPATCH FACT: it handed this session its prompt and has
      // recorded no end for it, and no status event has contradicted that.
      return Object.freeze({ kind: "running" as const });
    }
    return this.readingAnswer(executionId, eventState);
  }

  /**
   * The reading of a session whose end this host already recorded.
   *
   * AN ERRORED END IS A FAILED EXECUTION, as it always was. A recorded `ended`
   * end answers `completed` as an observation (the plan's own acceptance still
   * decides any settlement), except while the post-end terminal-outcome read is
   * in flight — completion waits for that read so a failure the platform names
   * is never overtaken by a completion — or when that read named failed or
   * interrupted.
   */
  private endedReading(executionId: string, ended: RecordedSessionEnd): HostExecutionObservation {
    if (ended.kind === "errored") {
      return Object.freeze({ kind: "failed" as const, reason: ended.reason });
    }
    const outcome = this.statusReadings.get(executionId)?.outcome;
    if (outcome === "failed" || outcome === "interrupted") {
      return Object.freeze({
        kind: "failed" as const,
        reason: terminalOutcomeReason(executionId, outcome),
      });
    }
    if (this.pendingOutcomeReads.has(executionId)) {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the platform reported session " +
          JSON.stringify(executionId) +
          " ended, but its post-end terminal-outcome read is still in flight, so the observation is not completed yet",
      });
    }
    return Object.freeze({ kind: "completed" as const });
  }

  /**
   * The platform's own pull read, as far as a SYNCHRONOUS port can carry it.
   *
   * The port's read is a promise (both opencode adapters read over the host's
   * own API), so this method does what a total synchronous answer CAN do: it
   * starts one read per session (a burst of questions issues one read), answers
   * from the last reading that landed, and answers `unknown` — never a guess —
   * until one has. A `succeeded` outcome is a completion; a `failed` /
   * `interrupted` outcome is a failure carrying the platform's own word for it;
   * a `busy` / `retry` state is the platform saying the execution is still in
   * flight; `idle` and a read that names nothing answer `unknown` (see
   * `observe` for why idle is not a completion), and a read that THROWS —
   * before returning or by rejecting — answers `unknown` carrying the thrown
   * text.
   */
  private readingAnswer(
    executionId: string,
    eventState?: "idle" | "busy" | "retry",
  ): HostExecutionObservation {
    const status = this.deps.session.status;
    if (status === undefined) {
      return Object.freeze({
        kind: "unknown" as const,
        reason: noSessionReadReason(executionId),
      });
    }
    if (!this.statusReads.has(executionId)) {
      this.statusReads.add(executionId);
      void this.askSession(executionId).finally(() => this.statusReads.delete(executionId));
    }
    const failure = this.statusFailures.get(executionId);
    if (failure !== undefined) {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the platform's session status read failed for execution " +
          JSON.stringify(executionId) +
          " (" +
          failure +
          "), so its state cannot be established",
      });
    }
    const reading = this.statusReadings.get(executionId);
    if (reading?.outcome === "succeeded") {
      return Object.freeze({ kind: "completed" as const });
    }
    if (reading?.outcome === "failed" || reading?.outcome === "interrupted") {
      return Object.freeze({
        kind: "failed" as const,
        reason: terminalOutcomeReason(executionId, reading.outcome),
      });
    }
    if (reading?.state === "busy" || reading?.state === "retry") {
      return Object.freeze({ kind: "running" as const });
    }
    if (reading?.state === "idle" || eventState === "idle") {
      return Object.freeze({ kind: "unknown" as const, reason: idleReason(executionId) });
    }
    if (reading === null || (reading !== undefined && reading.state === null)) {
      return Object.freeze({ kind: "unknown" as const, reason: namesNoStatusReason(executionId) });
    }
    return Object.freeze({
      kind: "unknown" as const,
      reason:
        "no session status reading has landed for execution " +
        JSON.stringify(executionId) +
        " in this process yet, and this port is synchronous while the platform's read is not",
    });
  }

  /**
   * Ask the platform's own read for ONE session and settle its answer into the
   * cache. NEVER REJECTS: a read that throws before returning and a read that
   * rejects are both kept as a FAILURE, which the next question reports and
   * which settles nothing (see `readingAnswer`).
   */
  async askSession(executionId: string): Promise<OpencodeGraphSessionReading | undefined> {
    const status = this.deps.session.status;
    if (status === undefined) return Promise.resolve(undefined);
    let read: Promise<OpencodeGraphSessionReading | null>;
    try {
      read = status.call(this.deps.session, { sessionID: executionId });
    } catch (error) {
      setBoundedMap(this.statusFailures, executionId, errorText(error), this.deps.maxTrackedSessions);
      return Promise.resolve(undefined);
    }
    return (async () => {
      try {
        const reading = (await read) ?? null;
        setBoundedMap(this.statusReadings, executionId, reading, this.deps.maxTrackedSessions);
        this.statusFailures.delete(executionId);
        return reading ?? undefined;
      } catch (error) {
        setBoundedMap(this.statusFailures, executionId, errorText(error), this.deps.maxTrackedSessions);
        return undefined;
      }
    })();
  }

  /** True once the cached reading carries a terminal outcome. */
  hasTerminalOutcome(sessionID: string): boolean {
    return this.statusReadings.get(sessionID)?.outcome !== undefined;
  }

  markPendingOutcomeRead(sessionID: string): void {
    this.pendingOutcomeReads.add(sessionID);
  }

  clearPendingOutcomeRead(sessionID: string): void {
    this.pendingOutcomeReads.delete(sessionID);
  }

  lastFailure(sessionID: string): string | undefined {
    return this.statusFailures.get(sessionID);
  }

  /** Drop every per-session cache owned by this observer. */
  clear(): void {
    this.pendingOutcomeReads.clear();
    this.statusReads.clear();
    this.statusReadings.clear();
    this.statusFailures.clear();
  }
}
