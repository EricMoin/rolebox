/**
 * Worker delivery lifecycle for the opencode-family declared-graph host:
 * prepare worker tools, create and confirm the platform session, bind the
 * worker session and hand over the one prompt that carries the attempt
 * credential. Every failure is asynchronous and reported through
 * `OutcomeHost.reportDeliveryFailure` without settling anything.
 */

import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import type { DeliveredInputView } from "../../../../graph/host/index.ts";
import { buildAttemptDeliveryPrompt } from "../../../../graph/host/index.ts";
import type { ILogObj, Logger } from "../../../../logger.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import { buildGraphWorkerToolGrantBlock } from "../../../../prompt/graph-worker.ts";
import type {
  OpencodeGraphHostOptions,
  OpencodeGraphSessionPort,
  OpenAttemptBinding,
} from "./types.ts";

export interface OpencodeDeliveryDeps {
  readonly workspaceDir: string;
  readonly workerTools: OpencodeGraphHostOptions["workerTools"];
  readonly session: OpencodeGraphSessionPort;
  readonly maxTrackedSessions: number;
  /** Host-owned in-flight binding map; the delivery controller mutates it in place. */
  readonly inFlight: Map<string, OpenAttemptBinding>;
  /** Host-owned armed-watch map; cleared for a failed prompt/unprompted session. */
  readonly watches: Map<string, Set<() => void>>;
  readonly isClosed: () => boolean;
  readonly outcomeHost: () => OutcomeHost;
  /** Host pruning pass (prunes settled/ended in-flight entries and watches). */
  readonly pruneTracking: () => void;
  /** Arms the end watch after a prompt lands and settles an already-recorded end. */
  readonly armEndWatchAfterPrompt: (sessionID: string) => void;
  /** True when the platform entry already reported this session deleted. */
  readonly isSessionReleased: (sessionID: string) => boolean;
  readonly log: Logger<ILogObj>;
}

export class OpencodeDelivery {
  private readonly deps: OpencodeDeliveryDeps;
  /** Sessions this host bound into `workerTools`, so close can release them. */
  private readonly boundWorkerSessions = new Set<string>();

  constructor(deps: OpencodeDeliveryDeps) {
    this.deps = deps;
  }

  /**
   * Start one attempt: create the worker session, confirm the execution the
   * platform named, hand over the prompt, then arm the end signal.
   *
   * EVERY FAILURE HERE IS ASYNCHRONOUS AND IS REPORTED THROUGH
   * `OutcomeHost.reportDeliveryFailure` without settling anything. A failure
   * after the session was created but before any prompt was accepted (a refused
   * binding, a worker-tool binding failure, or host closure) also makes a
   * best-effort interrupt of that unprompted session. A prompt that throws or
   * is not accepted clears this host's in-flight binding so a later end event
   * cannot settle an attempt whose prompt never landed.
   *
   * The delivery seam is synchronous, so `start` contains every throw: it never
   * returns a rejected promise to the delivery seam's fire-and-forget call.
   */
  async start(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    inputView?: DeliveredInputView,
    parentID?: string,
  ): Promise<void> {
    try {
      await this.runStart(request, effect, inputView, parentID);
    } catch (error) {
      if (this.deps.isClosed()) {
        this.deps.log.warn("opencode graph host: worker delivery failed after the host closed", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(error),
        });
        return;
      }
      this.failDelivery(request, effect, "worker delivery failed unexpectedly", error);
    }
  }

  private async runStart(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    inputView?: DeliveredInputView,
    parentID?: string,
  ): Promise<void> {
    try { await this.deps.workerTools?.prepare(request); }
    catch (error) { this.failDelivery(request, effect, "worker tool configuration refused before session creation", error); return; }
    // 1. The ONE channel the credential travels over (delivery.ts).
    const text = buildAttemptDeliveryPrompt(request, inputView) + "\n\n" +
      buildGraphWorkerToolGrantBlock(
        request.declaredTools,
        request.toolPresentation,
        ["shell", "execute", "graph_submit_outcome"],
      );
    // 2-3. Create the session and confirm it, in that order: the confirm is what
    // turns the registry row from `creating` into a host FACT.
    let session: { id: string } | null;
    try {
      session = await this.deps.session.create(
        request.agent === undefined || request.agent === ""
          ? { directory: this.deps.workspaceDir, ...(parentID === undefined ? {} : { parentID }) }
          : { directory: this.deps.workspaceDir, agent: request.agent, ...(parentID === undefined ? {} : { parentID }) },
      );
    } catch (error) {
      this.failDelivery(request, effect, "session create failed", error);
      return;
    }
    if (session === null) {
      this.failDelivery(
        request,
        effect,
        "session create answered null (the platform created no session)",
        undefined,
      );
      return;
    }
    if (this.deps.isClosed()) {
      this.deps.log.warn("opencode graph host: the host closed after creating a worker session — not confirming or prompting it", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        sessionId: session.id,
      });
      await this.discardUnpromptedSession(session.id, request, "the graph host closed before confirmation");
      return;
    }
    if (this.deps.isSessionReleased(session.id)) {
      this.deps.log.warn("opencode graph host: the platform session was deleted before delivery — not confirming or prompting it", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        sessionId: session.id,
      });
      this.failDelivery(request, effect, "the platform session was deleted before delivery", undefined);
      await this.discardUnpromptedSession(
        session.id,
        request,
        "the platform session was deleted before delivery",
        false,
      );
      return;
    }
    let confirmed: boolean;
    try {
      confirmed = this.deps.outcomeHost().confirmExecution(effect, { executionId: session.id });
    } catch (error) {
      this.failDelivery(request, effect, "the platform session could not be bound to this attempt", error);
      await this.discardUnpromptedSession(session.id, request, "the execution binding threw");
      return;
    }
    if (!confirmed) {
      this.failDelivery(
        request,
        effect,
        "the platform session could not be bound to this attempt",
        undefined,
      );
      await this.discardUnpromptedSession(session.id, request, "the execution binding was refused");
      return;
    }
    this.boundWorkerSessions.add(session.id);
    try {
      this.deps.workerTools?.bind(session.id, request);
    } catch (error) {
      this.failDelivery(request, effect, "worker tool binding failed after the session was created", error);
      await this.discardUnpromptedSession(session.id, request, "worker tool binding failed");
      return;
    }
    // 4. Remember which attempt — and which NODE — this session was handed,
    // BEFORE the prompt: the platform's end may arrive while the prompt is still
    // in flight, and the end path reports a failed execution by graph/node/
    // attempt (OutcomeHost.failObservedExecution).
    this.deps.pruneTracking();
    setBoundedMap(this.deps.inFlight, session.id, Object.freeze({
      graphId: request.graphId,
      nodeId: request.nodeId,
      attemptId: request.attemptId,
    }), this.deps.maxTrackedSessions);
    // 5. Hand over the prompt. A throw or `false` is reported through
    // reportDeliveryFailure, the in-flight binding is cleared, and no end watch
    // is armed for a prompt that was never accepted.
    let delivered: boolean;
    try {
      delivered = await this.deps.session.prompt(
        request.agent === undefined || request.agent === ""
          ? { sessionID: session.id, text }
          : { sessionID: session.id, text, agent: request.agent },
      );
    } catch (error) {
      this.failPromptDelivery(
        request,
        effect,
        session.id,
        "the delivery prompt threw",
        error,
      );
      return;
    }
    if (!delivered) {
      this.failPromptDelivery(
        request,
        effect,
        session.id,
        "the platform did not accept the delivery prompt",
        undefined,
      );
      return;
    }
    if (this.deps.isClosed()) return;
    // 6. Arm the end signal, then settle immediately if an end for this session
    // was recorded while the prompt was in flight (the entry's event feed may
    // have reported it in that window).
    this.deps.armEndWatchAfterPrompt(session.id);
  }

  private async discardUnpromptedSession(
    sessionID: string,
    request: OutcomeDispatchRequest,
    summary: string,
    stopSession = true,
  ): Promise<void> {
    this.releaseWorkerTools(sessionID);
    this.deps.inFlight.delete(sessionID);
    this.deps.watches.delete(sessionID);
    if (!stopSession) return;
    const interrupt = this.deps.session.interrupt;
    if (interrupt === undefined) return;
    try {
      const stopped = await interrupt.call(this.deps.session, { sessionID });
      this.deps.log.debug("opencode graph host: stopped an unprompted worker session after a failed delivery", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        sessionId: sessionID,
        interrupted: stopped,
        summary,
      });
    } catch (error) {
      this.deps.log.warn("opencode graph host: could not stop an unprompted worker session after a failed delivery", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        sessionId: sessionID,
        error: errorText(error),
      });
    }
  }

  private failPromptDelivery(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    sessionID: string,
    summary: string,
    error: unknown,
  ): void {
    this.deps.inFlight.delete(sessionID);
    this.deps.watches.delete(sessionID);
    this.releaseWorkerTools(sessionID);
    this.failDelivery(request, effect, summary, error);
  }

  private releaseWorkerTools(sessionID: string): void {
    if (!this.boundWorkerSessions.delete(sessionID)) return;
    try {
      this.deps.workerTools?.release?.(sessionID);
    } catch (error) {
      this.deps.log.warn("opencode graph host: releasing a worker session binding failed", {
        sessionId: sessionID,
        error: errorText(error),
      });
    }
  }

  /**
   * Release one platform-deleted session's worker-tool binding. Unlike the
   * close path this also releases bindings that were never recorded in
   * `boundWorkerSessions` (or were released before a late bind), so a deletion
   * reported while delivery is still starting cannot strand the binding.
   */
  releaseWorkerSession(sessionID: string): void {
    this.boundWorkerSessions.delete(sessionID);
    try {
      this.deps.workerTools?.release?.(sessionID);
    } catch (error) {
      this.deps.log.warn("opencode graph host: releasing a worker session binding failed", {
        sessionId: sessionID,
        error: errorText(error),
      });
    }
  }

  /** Release every worker binding this delivery controller owns. Idempotent. */
  releaseBoundWorkerSessions(): void {
    for (const sessionID of [...this.boundWorkerSessions]) {
      this.releaseWorkerTools(sessionID);
    }
    this.boundWorkerSessions.clear();
  }

  /** Report one asynchronous delivery failure and record why. Never throws. */
  private failDelivery(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    summary: string,
    error: unknown,
  ): void {
    const reason =
      error === undefined ? summary : summary + " (" + errorText(error) + ")";
    this.deps.log.warn("opencode graph host: delivery failed — reporting it through the outcome host", {
      graphId: request.graphId,
      attemptId: request.attemptId,
      reason,
    });
    if (this.deps.isClosed()) return;
    try {
      this.deps.outcomeHost().reportDeliveryFailure(effect, reason);
    } catch (reportError) {
      this.deps.log.warn("opencode graph host: reporting the delivery failure itself failed", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        error: errorText(reportError),
      });
    }
  }
}
