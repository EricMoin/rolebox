/**
 * dsh platform — the OUTCOME run path's dispatch delivery
 *
 * Version: 1.0
 * Date: 2026-09-23
 *
 * THE PLATFORM HALF OF THE HOST DISPATCH ADAPTER (`src/graph/host/dispatch-host.ts`)
 * for the dsh entry. The outcome runtime commits a dispatch effect and then
 * calls the host's `create(request, effect)`; this module is what the dsh host
 * injects as the delivery seam, and it starts exactly one dsh subagent run per
 * attempt:
 *
 * - the run is started through `ctx.subagents.startActivation(spec)` — the ONLY
 *   child-establishment entry on the dsh 0.2.x line (the older
 *   `start(name, request)` no longer exists), with the same parent-resolution
 *   contract (dsh REQUIRES a live parent `Agent` and dereferences it while
 *   composing the child, so an unresolvable parent fails LOUD before the start);
 *   the agent id is the `provider`, `delivery: "caller"` leaves the worker's
 *   answer with the graph host that observes the run, and the composed request
 *   (execution guidance, model override) is built BEFORE the call because a local
 *   provider never sees its own `start()`;
 * - the invocation the run belongs to arrives WITH the delivery (the host's
 *   third argument: the graph's declaring invocation, recorded by the host and
 *   re-supplied on every window that arms a dispatch). The adapter keeps no
 *   session state of its own, so a successor armed by an out-of-band completion
 *   is composed under the same parent as the entry attempt, and a delivery
 *   whose host knows no invocation is refused by name instead of being
 *   attributed to whatever call happens to be running;
 * - the worker's prompt is the plan's own prompt plus the attempt handoff
 *   (`src/graph/host/delivery.ts`), which is the ONE channel the bearer
 *   credential travels over — and, when the attempt consumes upstream results,
 *   the INPUT VIEW the host materialized: the producing node, its accepted
 *   outcome, the producing attempt, the accepted data and the paths of the real
 *   files the worker reads. The view arrives WITH the delivery, materialized by
 *   the host adapter before this seam is called, so this adapter never reads a
 *   store, a credential or a policy to build a prompt and a refused view never
 *   reaches it at all (the host raises before starting anything);
 * - the run's `result` promise is observed and translated into a completion
 *   report the host hands to the completion bridge: `completed` is a natural
 *   completion, anything else (aborted / error / max-tokens / refusal / a
 *   rejected result promise) is REPORTED as a failed attempt and settles
 *   nothing — a run that did not reach its authorized outcome has no pinned
 *   completion to fabricate.
 *
 * START FAILURES ARE ASYNCHRONOUS. `deliver` must be synchronous (the host
 * adapter's contract), so a start rejection cannot throw out of it. It is
 * reported through `onStartFailed` with the stable effect key, which lets the
 * host drop the execution-index record it took before delivery — the same
 * "the execution did not start" fact the synchronous-throw path records, so a
 * restart asks the host and gets `absent` instead of guessing.
 *
 * THE PLATFORM PORTS. The delivery also carries the platform answers the host
 * layer asks for:
 *
 * - {@link DshOutcomeDelivery.executionQuery} — the execution query:
 *   the create call CARRIES the stable key
 *   (`graphId + "/dispatch:" + attemptId`) as the documented start-request
 *   `label`, and the host's child or descendant catalog is asked for the
 *   direct child carrying it. When no listed child carries that label, the
 *   correlation answers `unknown` and the
 *   effect stays blocked. The listing is asynchronous, so it is read by the
 *   port's `prime` phase before the run path's synchronous window, and a child
 *   that is not found answers `unknown` — never `absent`, because a
 *   live-preferred listing cannot prove non-existence;
 * - {@link DshOutcomeDelivery.observeExecution} — the terminal-state read.
 *   dsh has no durable outcome read, so this answers `unknown` with that
 *   reason and the boot sweep reports the execution as explicitly unsettled;
 * - {@link DshOutcomeDelivery.watchCompletion} — the re-subscribe half,
 *   which answers `unsupported`: a run's `result` promise belongs to the
 *   process that started it, so a restarted process cannot re-establish the
 *   announcement.
 *
 * THE CANCEL PORT. {@link DshOutcomeDelivery.cancelExecution} is what a
 * trusted cancel command reaches the platform through, and it is deliberately
 * conservative about what it calls CONFIRMED:
 *
 * - a run THIS process started is cancelled through the dsh surface the contract
 *   documents — `SubagentRun.dispose()`, the run's abort surface — plus the
 *   caller-owned AbortSignal the start request was composed with. The
 *   CONFIRMATION is not the call: it is the run's own `result` promise
 *   resolving with `stopReason === "aborted"`, awaited for a bounded time. A run
 *   that has not reported its end when that bound expires answers `requested`
 *   — handed over, NOT confirmed;
 * - a run this process did NOT start has no handle here. dsh's
 *   `SubagentRuntime.interrupt(targetSessionId, authority)` is the only
 *   addressable surface (contract §4.3, `:295`), and it RETURNS VOID: nothing
 *   about it substantiates the run ending. When the runtime exposes it, it is
 *   issued for the confirmed execution id (which the dsh contract makes equal to
 *   the child session id) and the answer is `requested`; when it is absent, the
 *   answer is `unsupported`. The authority rolebox passes is the live declaring
 *   ancestor — `{ kind: "ancestor", agent: liveParentAgent }`, resolved from
 *   `probe.invocation.sessionId` through `parentResolver`. When that parent is
 *   unavailable the cancel answer is `unsupported` instead of issuing an
 *   unauthorized interrupt. Since the structural host seam types `authority` as
 *   `unknown` and `interrupt()` returns void, this still claims nothing beyond
 *   "the interrupt was issued".
 *
 * The query/observation/reading ports live in `outcome-query-port.ts`, the
 * completion watch port in `outcome-watch-port.ts` and the cancel port in
 * `outcome-cancel-port.ts`; this module remains the facade for every public
 * export.
 */

import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
  OutcomeExecutionQuery,
} from "../../../../graph/outcome/dispatch-effects.ts";
import { dispatchIdempotencyKeyOf } from "../../../../graph/outcome/dispatch-effects.ts";
import type {
  OutcomeExecutionCancellation,
} from "../../../../graph/outcome/cancel.ts";
import type {
  DshContentBlock,
  DshSubagentRun,
  DshSubagentStartRequest,
} from "../roles/agent-registrar.ts";
import { activationToRun } from "../roles/agent-registrar.ts";
import { DshParentUnresolvedError } from "./dispatch.ts";
import type { HostDispatchInvocation } from "../../../../graph/host/dispatch-host.ts";
import type {
  HostCompletionWatchPort,
  HostDerivedOutcome,
  HostDerivedOutcomePort,
  HostExecutionObservationPort,
} from "../../../../graph/host/outcome-host.ts";
import { buildAttemptDeliveryPrompt } from "../../../../graph/host/delivery.ts";
import type { DeliveredInputView } from "../../../../graph/host/input-view.ts";
import { createSubLogger } from "../../../../logger.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import {
  DEFAULT_MAX_CHILD_LISTINGS,
  DEFAULT_MAX_RETAINED_EXECUTIONS,
  observeRunOutcome,
  settlementFromOutcome,
  type DshLiveRun,
  type DshOutcomeDeliveryOptions,
  type DshRunObservation,
  type DshSubagentChildRow,
} from "./outcome-dispatch-contracts.ts";
import { createCancelExecutionPort } from "./outcome-cancel-port.ts";
import { createOutcomeQueryPorts } from "./outcome-query-port.ts";
import { createCompletionWatchPort, stopCompletionWatchers } from "./outcome-watch-port.ts";
export type {
  DshOutcomeDeliveryOptions,
  DshOutcomeSettlement,
  DshOutcomeSubagentRuntime,
  DshSubagentCatalogLike,
  DshSubagentChildRow,
  DshSubagentDescendantRow,
} from "./outcome-dispatch-contracts.ts";

/**
 * The dsh delivery seam. One instance is STATELESS about invocations: the
 * session a run is composed under arrives with each delivery as the host's own
 * attribution of the graph's declaring invocation.
 */
export class DshOutcomeDelivery {
  private readonly log;
  private readonly maxRetainedExecutions: number;
  private readonly maxChildListings: number;
  private closed = false;
  private readonly watchers = new Set<() => void>();
  /**
   * The child listings this process has read, per parent session, keyed by the
   * parent the create was composed under.
   *
   * The query port primes it before the run path's synchronous window; lookup
   * reads it and nothing else. A parent with no listing has not been asked (or
   * the listing failed), and its probes answer unknown rather than calling an
   * asynchronous control plane from a synchronous question.
   */
  private readonly childListings = new Map<string, readonly DshSubagentChildRow[]>();
  /**
   * The own last-turn readings this process has taken, keyed by the platform's
   * own execution id.
   *
   * A reading is recorded exactly where the adapter already reads a child's
   * session events AND the terminal observation is `completed` (the execution
   * query's prime and the completion watch's `turn/end` listener): a FAILED end
   * is `failObservedExecution`'s business, and an execution whose events were
   * never read has no reading here at all — the port says so instead of
   * guessing. The map holds what the WORKER declared (an outcome id, its
   * payload, its evidence references and where they were read), never a
   * credential, and it is dropped with the adapter.
   */
  private readonly derivedOutcomes = new Map<string, HostDerivedOutcome>();
  /** Terminal observations recorded by primed reads, completion watches or local run results. */
  private readonly terminalRuns = new Map<string, DshRunObservation>();
  /**
   * The runs this process started, keyed by the platform's own execution id. A
   * dsh run is addressable only through the handle its `start()` returned, so
   * this map is exactly the set of executions a cancellation can reach from
   * here; a run started by a PREVIOUS process is not in it, and the port says
   * so instead of pretending otherwise. An entry is removed the moment the
   * run's result promise settles.
   */
  private readonly liveRuns = new Map<string, DshLiveRun>();

  /**
   * THE PLATFORM EXECUTION QUERY PORT — see `outcome-query-port.ts`.
   * Built in the constructor after the shared state maps exist.
   */
  readonly executionQuery: OutcomeExecutionQuery;
  /** Terminal-state read port — see `outcome-query-port.ts`. */
  readonly observeExecution: HostExecutionObservationPort;
  /** Last-turn reading port — see `outcome-query-port.ts`. */
  readonly derivedOutcomeOf: HostDerivedOutcomePort;
  /** Completion watch port — see `outcome-watch-port.ts`. */
  readonly watchCompletion: HostCompletionWatchPort;
  /** The frozen cancel port; initialized in the constructor after `log`. */
  readonly cancelExecution: OutcomeExecutionCancellation;

  constructor(private readonly opts: DshOutcomeDeliveryOptions) {
    this.log = createSubLogger(opts.loggerName ?? "dsh-outcome-dispatch");
    this.maxRetainedExecutions = opts.maxRetainedExecutions ?? DEFAULT_MAX_RETAINED_EXECUTIONS;
    this.maxChildListings = opts.maxChildListings ?? DEFAULT_MAX_CHILD_LISTINGS;
    const queryPorts = createOutcomeQueryPorts({
      opts,
      log: this.log,
      isClosed: () => this.closed,
      childListings: this.childListings,
      derivedOutcomes: this.derivedOutcomes,
      terminalRuns: this.terminalRuns,
      liveRuns: this.liveRuns,
      maxRetainedExecutions: this.maxRetainedExecutions,
      maxChildListings: this.maxChildListings,
    });
    this.executionQuery = queryPorts.executionQuery;
    this.observeExecution = queryPorts.observeExecution;
    this.derivedOutcomeOf = queryPorts.derivedOutcomeOf;
    this.watchCompletion = createCompletionWatchPort({
      opts,
      log: this.log,
      isClosed: () => this.closed,
      terminalRuns: this.terminalRuns,
      derivedOutcomes: this.derivedOutcomes,
      watchers: this.watchers,
      maxRetainedExecutions: this.maxRetainedExecutions,
    });
    this.cancelExecution = createCancelExecutionPort({
      opts,
      liveRuns: this.liveRuns,
      log: this.log,
    });
  }

  /**
   * Detach this delivery instance without cancelling the runs it started.
   *
   * A host reload disposes and re-applies the plugin while DSH keeps its
   * subagent runs alive. Aborting them here turned every in-flight attempt
   * into a failed one, so the reloaded host could never re-attach and settle
   * the graph. The reloaded delivery observes the run through the execution
   * events instead; worker resources are released on `agent/disposed`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    stopCompletionWatchers(this.watchers, this.log);
    this.liveRuns.clear();
    this.childListings.clear();
    this.derivedOutcomes.clear();
    this.terminalRuns.clear();
  }

  /** Best-effort run disposal for close/start-race paths; never throws. */
  private disposeRunSafely(run: DshSubagentRun, executionId: string): void {
    try {
      if ((run as unknown) === null || typeof run !== "object") return;
      if (typeof run.dispose !== "function") return;
      const result: unknown = run.dispose();
      if (result !== null && (typeof result === "object" || typeof result === "function")
        && typeof (result as { then?: unknown }).then === "function") {
        void Promise.resolve(result).catch((error) => {
          this.log.warn("dsh outcome dispatch: disposing a live run failed", {
            executionId,
            error: errorText(error),
          });
        });
      }
    } catch (error) {
      this.log.warn("dsh outcome dispatch: disposing a live run failed", {
        executionId,
        error: errorText(error),
      });
    }
  }

  /**
   * The host dispatch adapter's `deliver`: start ONE dsh subagent run.
   *
   * Synchronous prefix, asynchronous tail. Everything that can refuse the
   * start without starting anything (no provider, no invoking session, no
   * resolvable live parent) throws HERE, so the host adapter un-records the
   * effect and the ledger row stays `pending` for the next recovery.
   */
  deliver = (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    invocation?: HostDispatchInvocation,
    inputView?: DeliveredInputView,
  ): void => {
    if (this.closed) {
      throw new Error("dsh outcome dispatch: delivery is closed; refusing to start a new run");
    }
    const agent = request.agent;
    if (this.opts.subagents.getProvider) {
      const provider = this.opts.subagents.getProvider(agent);
      if (!provider) {
        const known = this.opts.subagents.list?.() ?? [];
        throw new Error(
          "dsh outcome dispatch: no subagent provider registered for agent " +
          JSON.stringify(agent) +
          " (registered: " +
          (known.length > 0 ? known.join(", ") : "none") +
          ")",
        );
      }
    }
    const parentSessionId = invocation?.sessionId;
    if (parentSessionId === undefined || parentSessionId.length === 0) {
      throw new Error(
        "dsh outcome dispatch: no invoking session is in effect for graph " +
        JSON.stringify(request.graphId) +
        " — a dispatched attempt needs the live parent its subagent run is composed under",
      );
    }
    const parent = this.opts.parentResolver?.(parentSessionId);
    if (parent === undefined || parent === null) {
      throw new DshParentUnresolvedError(parentSessionId);
    }

    const controller = new AbortController();
    // The dispatch message carries execution guidance, the task, the attempt
    // contract and verified upstream inputs. The role belongs to the system section.
    const workerExecutionPrompt = this.opts.workerExecutionPrompt?.(request, inputView);
    const deliveryText = buildAttemptDeliveryPrompt(request, inputView);
    const baseRequest: DshSubagentStartRequest = {
      label: dispatchIdempotencyKeyOf(effect),
      prompt: [{ type: "text", text: deliveryText }],
      parent,
      signal: controller.signal,
      sessionId: parentSessionId,
    };
    // THE MODEL AND EXECUTION GUIDANCE ARE MATERIALIZED AT THE CALL SITE. The
    // provider whose `prepareContinuable` selects the local path never receives
    // its own `start()`, so the composer — not the provider — builds the request
    // the child runs with, suppressing the role prepend while keeping its model.
    const startRequest = this.opts.composeRequest?.(agent, baseRequest, workerExecutionPrompt) ?? {
      ...baseRequest,
      ...(workerExecutionPrompt === undefined ? {} : { prompt: [{ type: "text", text: workerExecutionPrompt } as DshContentBlock, ...baseRequest.prompt] }),
    };
    // The start itself is a promise; the delivery contract is synchronous.
    // Synchronous throws and promise rejections are both reported as a failed
    // start through onStartFailed (nothing was observed running).
    const start = () => this.opts.subagents.startActivation({
      ...startRequest,
      provider: agent,
      label: dispatchIdempotencyKeyOf(effect),
      request: startRequest,
      signal: controller.signal,
      // THE GRAPH HOST OBSERVES THE RUN ITSELF (its own `result` promise and the
      // worker's own `graph_submit_outcome`) and owns settlement, so the worker's
      // answer is returned to the caller instead of being injected into the
      // orchestrator's turn. This also keeps the delivery independent of the
      // session-persistence service that `delivery: "parent"` requires.
      delivery: "caller",
    }).then(activationToRun);
    const reportStartFailed = (
      err: unknown,
      message = "dsh outcome dispatch: subagent start rejected",
    ): void => {
      this.log.warn(message, {
        graphId: request.graphId,
        attemptId: request.attemptId,
        error: errorText(err),
      });
      if (this.closed) return;
      try {
        this.opts.onStartFailed(request, effect, errorText(err));
      } catch (callbackError) {
        this.log.warn("dsh outcome dispatch: onStartFailed continuation failed", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(callbackError),
        });
      }
    };
    void Promise.resolve()
      .then(() => this.opts.startWorker
        ? this.opts.startWorker(dispatchIdempotencyKeyOf(effect), start, request)
        : start())
      .then(
        (run) => {
          let executionId = "unknown";
          try {
            executionId = run.id;
            if (this.closed) {
              this.disposeRunSafely(run, executionId);
              return;
            }
            // The platform named the execution, so the host can record the fact it
            // created. Reported before the result is observed: a completion that
            // arrives immediately still finds a `created` row.
            try {
              this.opts.onStarted?.(request, effect, { executionId });
            } catch (err) {
              this.log.warn("dsh outcome dispatch: onStarted continuation failed", {
                graphId: request.graphId,
                attemptId: request.attemptId,
                executionId,
                error: errorText(err),
              });
            }
            if (this.closed) {
              this.disposeRunSafely(run, executionId);
              return;
            }
            // THE RUN IS ADDRESSABLE HERE FROM NOW ON. The observation
            // is the SAME result promise the delivery reports from, so the abort
            // confirmation the cancel port reads and the completion/failure report
            // below can never disagree: one platform fact, read once.
            const observed: Promise<DshRunObservation> = observeRunOutcome(run);
            this.liveRuns.set(executionId, { controller, run, observed });
            void observed
              .then((outcome) => {
                if (this.closed) return;
                setBoundedMap(this.terminalRuns, executionId, outcome, this.maxRetainedExecutions);
                this.liveRuns.delete(executionId);
                this.opts.onSettled(settlementFromOutcome(outcome, request));
              })
              .catch((err: unknown) => {
                this.log.warn("dsh outcome dispatch: onSettled continuation failed", {
                  graphId: request.graphId,
                  attemptId: request.attemptId,
                  executionId,
                  error: errorText(err),
                });
              });
          } catch (err) {
            // A started handle that cannot be named/observed leaves nothing
            // addressable: dispose it best-effort and report the start failure.
            this.disposeRunSafely(run, executionId);
            reportStartFailed(err, "dsh outcome dispatch: subagent start failed");
          }
        },
        (err: unknown) => reportStartFailed(err),
      ).catch((err: unknown) => {
        this.log.warn("dsh outcome dispatch: start continuation failed", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(err),
        });
      });
  };
}
