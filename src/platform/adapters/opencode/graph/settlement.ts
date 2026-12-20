/**
 * End-of-session settlement orchestration for the opencode-family
 * declared-graph host: turns a platform-reported session end into at most one
 * completion/failed-execution report through the shared OutcomeHost.
 */

import type { HostExecutionIdentity } from "../../../../graph/host/index.ts";
import type {
  HostExecutionObservation,
  OutcomeHost,
} from "../../../../graph/host/outcome-host.ts";
import type { ILogObj, Logger } from "../../../../logger.ts";
import { addBoundedSet } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import type { OpencodeCompletionWatches } from "./completion-watch.ts";
import type { OpencodeSessionObserver } from "./observation.ts";
import type { OpenAttemptBinding } from "./types.ts";

export interface OpencodeEndSettlementDeps {
  readonly observer: OpencodeSessionObserver;
  readonly completionWatches: OpencodeCompletionWatches;
  readonly inFlight: Map<string, OpenAttemptBinding>;
  readonly settled: Set<string>;
  readonly maxTrackedSessions: number;
  readonly sessionOutcomeRead: boolean;
  readonly outcomeHost: () => OutcomeHost;
  readonly observe: (execution: HostExecutionIdentity) => HostExecutionObservation;
  readonly isClosed: () => boolean;
  readonly log: Logger<ILogObj>;
}

export class OpencodeEndSettlement {
  private readonly deps: OpencodeEndSettlementDeps;

  constructor(deps: OpencodeEndSettlementDeps) {
    this.deps = deps;
  }

  /**
   * The platform reported one session's turn ended (`"errored"` for a session
   * error). Never throws.
   *
   * THE END IS RECORDED WHETHER OR NOT THIS HOST DISPATCHED THE SESSION, and a
   * session it created but never prompted settles nothing (there is no attempt
   * behind it). A session this host DID prompt settles AT MOST ONCE, through the
   * one completion bridge the delivery path feeds: `OutcomeHost.complete` runs
   * the plan's own acceptance core, so an end that is not a completion (a worker
   * that answered in prose, an errored session) settles nothing and is reported
   * as unsettled rather than fabricated into an outcome.
   */
  noteSessionEnded(sessionID: string, kind: "ended" | "errored" = "ended"): void {
    if (this.deps.isClosed()) return;
    this.deps.observer.recordEnd(sessionID, kind);
    this.settleEndedSession(sessionID);
    this.deps.completionWatches.notifyEnded(sessionID);
  }

  /**
   * Settle the attempt one PROMPTED session was handed, at most once, after the
   * platform reported its end. A session this host created but never prompted
   * has no attempt behind it and settles nothing.
   *
   * THE READING IS CONSULTED BEFORE THE SETTLEMENT, which is what makes the
   * host's own observation more than decorative: the end says the TURN is over,
   * and the reading says HOW it went. A reading of `failed` — an errored end, or
   * an end the platform ALSO recorded a failing terminal outcome for — reports
   * the attempt as a FAILED execution through the same call the Pi entry makes
   * for a failed settlement (`OutcomeHost.failObservedExecution`), which records
   * the decision on the attempt it names and claims nothing else.
   *
   * When this port's read names terminal outcomes and none has landed yet, the
   * post-end read is awaited BEFORE the completion decision (never raced in
   * parallel with `OutcomeHost.complete`): a late `failed` / `interrupted`
   * outcome must win over a completion rather than arriving after it settled.
   *
   * EVERY OTHER READING KEEPS THE COMPLETION PATH UNCHANGED: the end is handed
   * to `OutcomeHost.complete` and the PLAN decides — an explicit-completion node
   * refuses it, and an attempt whose worker submitted nothing stays visible and
   * unsettled rather than being invented into an outcome.
   */
  settleEndedSession(sessionID: string): void {
    if (this.deps.isClosed()) return;
    if (this.deps.settled.has(sessionID)) return;
    const binding = this.deps.inFlight.get(sessionID);
    if (binding === undefined) return;
    addBoundedSet(this.deps.settled, sessionID, this.deps.maxTrackedSessions);
    this.deps.inFlight.delete(sessionID);
    const observation = this.deps.observe({ executionId: sessionID });
    if (observation.kind === "failed") {
      void this.reportFailedAttempt(sessionID, binding, observation.reason);
      return;
    }
    if (this.deps.sessionOutcomeRead && !this.deps.observer.hasTerminalOutcome(sessionID)) {
      this.deps.observer.markPendingOutcomeRead(sessionID);
      void this.settleAfterOutcomeRead(sessionID, binding);
      return;
    }
    void this.settleCompletionAfterEnd(sessionID, binding);
  }

  /**
   * Ask for the session's terminal outcome ONCE after its end, then decide:
   * a failing outcome becomes a failed attempt; anything else proceeds to the
   * plan's completion gate. Serialized before `host.complete` so the two never
   * race.
   */
  private async settleAfterOutcomeRead(
    sessionID: string,
    binding: OpenAttemptBinding,
  ): Promise<void> {
    try {
      await this.deps.observer.askSession(sessionID);
    } finally {
      this.deps.observer.clearPendingOutcomeRead(sessionID);
    }
    if (this.deps.isClosed()) return;
    const failure = this.deps.observer.lastFailure(sessionID);
    if (failure !== undefined) {
      this.deps.log.warn("opencode graph host: the post-end terminal-outcome read failed; the completion path continues", {
        graphId: binding.graphId,
        attemptId: binding.attemptId,
        sessionId: sessionID,
        error: failure,
      });
    }
    await this.settleCompletionAfterEnd(sessionID, binding);
  }

  private async settleCompletionAfterEnd(
    sessionID: string,
    binding: OpenAttemptBinding,
  ): Promise<void> {
    // Let same-tick end upgrades (ended -> errored) land before deciding.
    await Promise.resolve();
    if (this.deps.isClosed()) return;
    const observation = this.deps.observe({ executionId: sessionID });
    if (observation.kind === "failed") {
      await this.reportFailedAttempt(sessionID, binding, observation.reason);
      return;
    }
    try {
      const report = await this.deps.outcomeHost().complete(binding.graphId, binding.attemptId);
      this.deps.log.debug("opencode graph host: completion after a session end", {
        graphId: binding.graphId,
        attemptId: binding.attemptId,
        sessionId: sessionID,
        kind: report.kind,
      });
    } catch (error) {
      this.deps.log.warn("opencode graph host: the completion after a session end failed", {
        graphId: binding.graphId,
        attemptId: binding.attemptId,
        sessionId: sessionID,
        error: errorText(error),
      });
    } finally {
      // RECORD THE TERMINAL OBSERVATION FOR THE ENDED EXECUTION. The host's
      // observation cache (`host_execution_observations`) is what makes a
      // completed execution with no settled outcome visible to notification
      // derivation; without this write an explicit-completion node whose
      // worker ended in prose stays silently executing. Recording happens
      // AFTER the completion decision settles so a natural completion has
      // already committed its terminal state: notification capture then sees
      // the completed run instead of a transient unsettled-completion notice
      // racing the [GRAPH COMPLETE] push, while an explicit-completion
      // refusal leaves the run executing and the write records the reading
      // that produces the attention notice. The cache write is contained: a
      // failing read or cache must never suppress the completion path.
      try {
        this.deps.outcomeHost().recordExecutionObservation(binding.graphId, binding.attemptId);
      } catch (error) {
        this.deps.log.warn("opencode graph host: recording the ended session's execution observation failed", {
          graphId: binding.graphId,
          attemptId: binding.attemptId,
          sessionId: sessionID,
          error: errorText(error),
        });
      }
    }
  }

  /**
   * Report one ended attempt as a FAILED execution — the platform said so.
   *
   * THE SAME CALL THE Pi ENTRY MAKES for a failed settlement, and the same one
   * the sweep and the completion watch already use: the decision is recorded on
   * the attempt it names (the dispatch effect is marked failed), the run keeps
   * executing, and the attempt is carried forward by a node-scoped `retry`.
   * A failure this call REFUSES is logged and changes nothing. Never rejects.
   */
  private async reportFailedAttempt(
    sessionID: string,
    binding: OpenAttemptBinding,
    reason: string,
  ): Promise<void> {
    try {
      const result = await this.deps.outcomeHost().failObservedExecution(
        binding.graphId,
        binding.nodeId,
        binding.attemptId,
      );
      this.deps.log.debug("opencode graph host: the ended session's execution was reported failed", {
        graphId: binding.graphId,
        nodeId: binding.nodeId,
        attemptId: binding.attemptId,
        sessionId: sessionID,
        decision: result?.kind,
        reason,
      });
    } catch (error) {
      this.deps.log.warn("opencode graph host: reporting the ended session's failed execution failed", {
        graphId: binding.graphId,
        nodeId: binding.nodeId,
        attemptId: binding.attemptId,
        sessionId: sessionID,
        error: errorText(error),
      });
    }
  }
}
