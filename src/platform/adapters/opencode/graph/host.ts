/**
 * The opencode family's OUTCOME host capability layer — class assembly.
 *
 * The host owns the platform-facing ports the declared-graph run path asks
 * about an execution (`observeExecution`, `watchCompletion`,
 * `cancelExecution`), the delivery path that starts a worker session, and the
 * end-settlement bridge. Its focused collaborators live beside this module:
 *
 *  - {@link ./session-port.ts} — `ISessionClient` projection and status reader;
 *  - {@link ./observation.ts} — bounded session readings/ends and observation;
 *  - {@link ./completion-watch.ts} — platform waits and event-feed watchers;
 *  - {@link ./settlement.ts} — end → completion/failed-execution reporting;
 *  - {@link ./delivery.ts} — prompt delivery and worker-tool binding;
 *  - {@link ./cancel.ts} — the always-installed cancel port;
 *  - {@link ./platform-notes.ts} / {@link ./reasons.ts} — platform diagnostics.
 *
 * THE DELIVERY SEAM IS SYNCHRONOUS (src/graph/host/dispatch-host.ts).
 * `deliver` therefore fires the asynchronous delivery and returns; every
 * asynchronous outcome — a create that resolves to `null`, a rejected create, a
 * prompt that throws — is reported through `OutcomeHost.reportDeliveryFailure`
 * and settles nothing. A rejected create promise is NOT proof that no session
 * was created, so the delivery never throws for it: the create right is kept,
 * exactly as Pi keeps it (the one synchronous throw is reserved for "not handed
 * to the platform", which cannot be proven here).
 *
 * THE PLATFORM COMPLETION WATCH PORT: `onEnded` carries no outcome — it only
 * says "look again", and the host re-reads through `observeExecution`, which
 * settles only `completed`. An execution this host cannot keep observing
 * answers `unsupported` and the host REPORTS it instead of pretending it is
 * covered.
 */

import { GraphApplication } from "../../../../graph/application/graph-application.ts";
import type {
  HostDispatchDelivery,
  HostExecutionIdentity,
} from "../../../../graph/host/index.ts";
import type {
  HostCompletionWatchPort,
  HostExecutionObservation,
  HostExecutionObservationPort,
  OutcomeHost,
} from "../../../../graph/host/outcome-host.ts";
import type {
  OutcomeExecutionCancelProbe,
  OutcomeExecutionCancellation,
} from "../../../../graph/outcome/cancel.ts";
import { addBoundedSet } from "../../../collections.ts";
import { createSubLogger } from "../../../../logger.ts";
import { errorText } from "../../../../utils/error-text.ts";
import { createGraphNotificationSender } from "../../../graph-notifications.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import { cancelOpencodeExecution } from "./cancel.ts";
import { OpencodeCompletionWatches } from "./completion-watch.ts";
import { OpencodeDelivery } from "./delivery.ts";
import { OpencodeSessionObserver } from "./observation.ts";
import { platformNotesFor } from "./platform-notes.ts";
import { OpencodeEndSettlement } from "./settlement.ts";
import type {
  OpencodeGraphHostOptions,
  OpencodeGraphSessionPort,
  OpenAttemptBinding,
  RecordedSessionEnd,
} from "./types.ts";

/**
 * The opencode family's OUTCOME host capability layer.
 *
 * It owns one {@link GraphApplication} (capabilities + `OutcomeHost` + toolset)
 * and the platform ports the run path asks about an execution. The declared
 * graphs themselves, the credential vault, the acceptance ledger and the
 * completion bridge are the shared host layer's — nothing about them is
 * re-implemented here.
 */
export class OpencodeGraphHost {
  /** The assembly the tool face, the run path and the capabilities belong to. */
  readonly application: GraphApplication;
  /** The run path itself. */
  readonly host: OutcomeHost;
  /**
   * THE PLATFORM EXECUTION OBSERVATION PORT.
   *
   * Exposed because the host layer is asked through it (and because every other
   * platform adapter's observation port is a readable member a platform test
   * drives directly).
   */
  readonly observeExecution: HostExecutionObservationPort;
  /** THE PLATFORM CANCEL PORT. */
  readonly cancelExecution: OutcomeExecutionCancellation;
  /** One line per capability this host installed or had to degrade. */
  readonly platformNotes: readonly string[];

  private readonly options: OpencodeGraphHostOptions;
  private readonly session: OpencodeGraphSessionPort;
  private readonly log = createSubLogger("opencode-graph-host");
  /** Sessions this host PROMPTED, mapped to the attempt each was handed. */
  private readonly inFlight = new Map<string, OpenAttemptBinding>();
  /** Ends the platform reported, keyed by the platform's session id. */
  private readonly ended = new Map<string, RecordedSessionEnd>();
  /** Sessions whose completion was already triggered — at most once per session. */
  private readonly settled = new Set<string>();
  /** Sessions with an armed end wait, and the callbacks that wait carries. */
  private readonly watches = new Map<string, Set<() => void>>();
  /**
   * THE FRESH SOURCE FOR `state`: the last `session.status` event the entry
   * reported for a session. It is newer than any pull reading that landed
   * earlier, and it is the ONLY state source on a platform whose read names
   * none — v2's session read carries the terminal outcome and no activity
   * state, so its `busy` / `retry` / `idle` arrive here.
   */
  private readonly statusEvents = new Map<string, "idle" | "busy" | "retry">();
  /** Platform-reported deleted sessions, so a racing delivery cannot leak a binding. */
  private readonly releasedSessions = new Set<string>();
  private readonly observer: OpencodeSessionObserver;
  private readonly completionWatches: OpencodeCompletionWatches;
  private readonly settlement: OpencodeEndSettlement;
  private readonly delivery: OpencodeDelivery;
  private closed = false;
  private readonly maxTrackedSessions: number;

  /**
   * THE SYNCHRONOUS DELIVERY SEAM. It hands the request to the asynchronous
   * start and returns: a delivery that may have handed the request over must
   * never throw for a failure that follows (dispatch-host.ts), and every
   * in-flight failure is reported through `reportDeliveryFailure`.
   */
  private readonly deliver: HostDispatchDelivery;

  /**
   * THE PLATFORM COMPLETION WATCH PORT.
   *
   * `onEnded` carries no outcome — it only says "look again", and the host
   * re-reads through {@link OpencodeGraphHost.observeExecution}, which settles
   * only `completed`. An execution this host cannot keep observing answers
   * `unsupported` and the host REPORTS it instead of pretending it is covered.
   */
  readonly watchCompletion: HostCompletionWatchPort;

  private constructor(options: OpencodeGraphHostOptions) {
    this.options = options;
    this.session = options.session;
    this.maxTrackedSessions = options.maxTrackedSessions ?? 512;
    this.platformNotes = Object.freeze(
      platformNotesFor(
        options.session,
        options.sessionEndFeed === true,
        options.notifyClient !== undefined,
        options.sessionOutcomeRead === true,
      ),
    );
    this.observer = new OpencodeSessionObserver({
      session: this.session,
      maxTrackedSessions: this.maxTrackedSessions,
      ended: this.ended,
      statusEvents: this.statusEvents,
      isClosed: () => this.closed,
    });
    this.completionWatches = new OpencodeCompletionWatches({
      session: this.session,
      maxTrackedSessions: this.maxTrackedSessions,
      watches: this.watches,
      isClosed: () => this.closed,
      sessionEndFeed: options.sessionEndFeed === true,
      hasEnded: (sessionId) => this.ended.has(sessionId),
      onWaitEnded: (sessionId) => {
        this.noteSessionEnded(sessionId, "ended");
      },
      prune: () => {
        this.pruneSettledTracking();
      },
      log: this.log,
    });
    this.settlement = new OpencodeEndSettlement({
      observer: this.observer,
      completionWatches: this.completionWatches,
      inFlight: this.inFlight,
      settled: this.settled,
      maxTrackedSessions: this.maxTrackedSessions,
      sessionOutcomeRead: options.sessionOutcomeRead === true,
      outcomeHost: () => this.host,
      observe: (execution) => this.observe(execution),
      isClosed: () => this.closed,
      log: this.log,
    });
    this.delivery = new OpencodeDelivery({
      workspaceDir: options.workspaceDir,
      workerTools: options.workerTools,
      session: this.session,
      maxTrackedSessions: this.maxTrackedSessions,
      inFlight: this.inFlight,
      watches: this.watches,
      isClosed: () => this.closed,
      outcomeHost: () => this.host,
      pruneTracking: () => this.pruneSettledTracking(),
      armEndWatchAfterPrompt: (sessionId) => {
        this.completionWatches.armWatch(sessionId);
        if (this.ended.has(sessionId)) this.settlement.settleEndedSession(sessionId);
      },
      isSessionReleased: (sessionId) => this.releasedSessions.has(sessionId),
      log: this.log,
    });
    this.observeExecution = (execution) => this.observe(execution);
    this.cancelExecution = Object.freeze({
      cancel: (probe: OutcomeExecutionCancelProbe) =>
        cancelOpencodeExecution(this.session, probe),
    });
    this.watchCompletion = (entry, onEnded) =>
      this.completionWatches.watch(entry, onEnded);
    this.deliver = (request, effect, invocation, inputView) => {
      void this.delivery.start(request, effect, inputView, invocation?.sessionId).catch((error: unknown) => {
        this.log.warn("opencode graph host: worker delivery task failed outside its handled paths", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(error),
        });
      });
    };
    this.application = GraphApplication.open({
      workspaceDir: options.workspaceDir,
      storeRoot: options.storeRoot,
      env: options.env ?? process.env,
      deliver: this.deliver,
      ...(options.workerTools?.inheritedTools === undefined ? {} : {
        workerTaskToolsOf: (invocation: { sessionId?: string }) => invocation.sessionId === undefined
          ? [] : options.workerTools!.inheritedTools!(invocation.sessionId),
      }),
      defaultWorkerToolPresentation: options.defaultWorkerToolPresentation,
      // D9 IS NOT DECLARED, for the reason dsh and Pi give
      // (src/entries/pi.ts): a dispatched worker is a SEPARATE session,
      // so its submission arrives from its own session and the declaring
      // invocation cannot authenticate it. `workerSessionOf` substantiates the
      // worker binding instead: the child session this host created and
      // confirmed for the attempt is the subject the worker's own tool call
      // arrives from.
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      observeExecution: this.observeExecution,
      watchCompletion: this.watchCompletion,
      cancelExecution: this.cancelExecution,
      // THE RUN-NOTIFICATION CHANNEL IS INSTALLED IFF THE ENTRY SUPPLIED A
      // WAKE-UP CHANNEL (`notifyClient`), over the SHIPPED sender: the declaring
      // session is woken with the `<system-reminder>[GRAPH COMPLETE] / [GRAPH
      // BLOCKED]` payload at a terminal or attention state instead of polling
      // `graph_status`. A host without one installs nothing and REPORTS that in
      // `platformNotes` (see the module comment in ./graph-host.ts).
      ...(options.notifyClient === undefined
        ? {}
        : { notifications: { send: createGraphNotificationSender(options.notifyClient) } }),
      // NEITHER `query` NOR `derivedOutcomeOf` IS INSTALLED — see the module
      // comment in ./graph-host.ts for why each absence is deliberate.
    });
    this.host = this.application.host;
  }

  /** Open one capability layer over a workspace and a host-owned store root. */
  static open(options: OpencodeGraphHostOptions): OpencodeGraphHost {
    return new OpencodeGraphHost(options);
  }

  /** The bound, cancel-delivery-wrapped canonical tool face of this host. */
  createTools(): Record<string, CanonicalToolDef> {
    return this.application.createTools(this.options.getEffectiveAgent);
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
    this.settlement.noteSessionEnded(sessionID, kind);
  }

  /**
   * The entry reported ONE `session.status` event for a session: the platform's
   * own typed activity state (`idle` / `busy` / `retry`), which is the FRESH
   * source for the `state` half of an execution reading.
   *
   * IT SETTLES NOTHING AND IT NEVER THROWS. `busy` / `retry` say the turn is
   * still in flight; `idle` says the turn is over, which is NOT that the attempt
   * reached a declared outcome (see the observation module). The entries read
   * the platform's payload through `opencodeSessionStatusState`, so an odd or
   * unrecognised value is ignored instead of being recorded — and a session this
   * host never dispatched simply has a state and no attempt behind it.
   */
  noteSessionStatus(sessionID: string, state: "idle" | "busy" | "retry"): void {
    if (this.closed) return;
    this.observer.noteStatus(sessionID, state);
  }

  /**
   * Drop tracking entries that are safe to evict before bounded insertion:
   * settled/ended attempts (inFlight) and fired/settled watches. Active
   * in-flight attempts and active watches are never evicted to make room — the
   * insertion sites refuse a new entry at the cap instead.
   */
  private pruneSettledTracking(): void {
    for (const id of [...this.inFlight.keys()]) {
      if (this.settled.has(id) || this.ended.has(id)) {
        this.inFlight.delete(id);
      }
    }
    this.completionWatches.pruneSettledTracking(
      (id) => this.settled.has(id) || this.ended.has(id),
    );
  }

  /**
   * The platform entry reported session deletion: release its worker-tool
   * binding and remember the id so a delivery racing the deletion cannot bind
   * or prompt it afterwards. Deletion is not mapped to a settlement.
   */
  releaseWorkerSession(sessionID: string): void {
    if (!sessionID) return;
    if (!this.closed) addBoundedSet(this.releasedSessions, sessionID, this.maxTrackedSessions);
    this.delivery.releaseWorkerSession(sessionID);
  }

  /** Release the host and every wait/listener it armed. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.completionWatches.close();
    this.delivery.releaseBoundWorkerSessions();
    this.inFlight.clear();
    this.ended.clear();
    this.settled.clear();
    this.observer.clear();
    this.statusEvents.clear();
    this.releasedSessions.clear();
    this.application.close();
  }

  private observe(execution: HostExecutionIdentity): HostExecutionObservation {
    return this.observer.observe(
      execution,
      (executionId) => this.inFlight.has(executionId) || this.watches.has(executionId),
    );
  }
}

/** Open one opencode-family host capability layer. */
export function openOpencodeGraphHost(
  options: OpencodeGraphHostOptions,
): OpencodeGraphHost {
  return OpencodeGraphHost.open(options);
}
