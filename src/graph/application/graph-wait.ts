import { GraphStore } from "../store/graph-store.ts";
import { readGraphView } from "../query/graph-query.ts";
import { graphSnapshot } from "../query/render.ts";
import { graphRunNotices } from "./graph-notifications.ts";

export const GRAPH_WAIT_TIMEOUT_MS = 540_000;

export interface GraphWaitArgs {
  readonly graph_id: string;
  readonly run_id?: string;
  readonly timeout_ms?: number;
  readonly include_output?: boolean;
}

export interface GraphWaitResult {
  readonly graph_id: string;
  readonly run_id: string;
  readonly status: "complete" | "stopped" | "attention" | "timeout" | "cancelled";
  readonly reason: string;
  readonly notices: readonly Omit<ReturnType<typeof graphRunNotices>[number], "key">[];
  readonly graph: ReturnType<typeof graphSnapshot>;
}

/** Waits observe committed state independently of notification delivery or graph execution. */
export class GraphWait {
  private closed = false;
  private readonly cancellations = new Set<() => void>();
  /** Active waits keyed by graphId → sessionId → refcount. */
  private readonly activeWaits = new Map<string, Map<string, number>>();
  /** Terminal runs whose result a graph_wait already returned to a session. */
  private readonly deliveredRuns = new Set<string>();

  constructor(private readonly storeRoot: string) {}

  private waitKey(graphId: string, sessionId: string, runId: string): string {
    return JSON.stringify([graphId, sessionId, runId]);
  }

  private addWaiting(graphId: string, sessionId: string): void {
    let sessions = this.activeWaits.get(graphId);
    if (sessions === undefined) {
      sessions = new Map();
      this.activeWaits.set(graphId, sessions);
    }
    sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1);
  }

  private removeWaiting(graphId: string, sessionId: string): void {
    const sessions = this.activeWaits.get(graphId);
    if (sessions === undefined) return;
    const next = (sessions.get(sessionId) ?? 0) - 1;
    if (next > 0) sessions.set(sessionId, next);
    else sessions.delete(sessionId);
    if (sessions.size === 0) this.activeWaits.delete(graphId);
  }

  /** Whether a graph_wait for this graph (and optional session) is currently active. */
  isWaiting(graphId: string, sessionId?: string): boolean {
    const sessions = this.activeWaits.get(graphId);
    if (sessions === undefined || sessions.size === 0) return false;
    if (sessionId === undefined) return true;
    return (sessions.get(sessionId) ?? 0) > 0;
  }

  /**
   * Whether a graph_wait already returned this run's terminal (complete or
   * stopped) result to the session. Used by the Pi notification sender to avoid
   * a duplicate wake when delivery races the wait's resolution; non-terminal
   * attention results are deliberately not recorded here.
   */
  wasDeliveredByWait(graphId: string, sessionId: string, runId: string): boolean {
    return this.deliveredRuns.has(this.waitKey(graphId, sessionId, runId));
  }

  async wait(args: GraphWaitArgs, sessionId: string, signal: AbortSignal): Promise<GraphWaitResult> {
    if (this.closed) throw new Error("Graph wait host closed");
    if (!sessionId) throw new Error("Graph wait requires a host-supplied session identity");
    const timeout = args.timeout_ms ?? GRAPH_WAIT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > GRAPH_WAIT_TIMEOUT_MS) {
      throw new Error(`timeout_ms must be an integer from 1 to ${GRAPH_WAIT_TIMEOUT_MS}`);
    }
    const store = GraphStore.openFile(this.storeRoot);
    let runId = args.run_id;
    this.addWaiting(args.graph_id, sessionId);

    return new Promise<GraphWaitResult>((resolve, reject) => {
      let settled = false;
      let queued = false;
      let changed = false;
      let unsubscribe = () => {};
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let fallback: ReturnType<typeof setInterval> | undefined;
      let externalVersion = store.externalDataVersion();
      let executionIds: readonly string[] = [];
      const cleanup = () => {
        settled = true;
        unsubscribe();
        clearTimeout(deadline);
        clearInterval(fallback);
        signal.removeEventListener("abort", cancel);
        this.cancellations.delete(cancel);
        store.close();
        this.removeWaiting(args.graph_id, sessionId);
      };
      const check = (ending?: "timeout" | "cancelled") => {
        if (settled) return;
        try {
          // Capture the external revision BEFORE the read snapshot: a commit
          // racing this read must leave a newer version for the next probe to
          // observe, never be folded into the baseline unread.
          const versionBefore = store.externalDataVersion();
          let observed: string[] = [];
          const result = store.transaction(() => {
            if (store.readInvocationOrigin(args.graph_id)?.sessionId !== sessionId) {
              throw new Error("Unknown graph in this session");
            }
            const graph = readGraphView(store, args.graph_id);
            runId ??= graph.current?.runId;
            const run = graph.runs.find(item => item.runId === runId);
            if (!run) throw new Error("Unknown graph run to wait for");
            observed = run.attempts.flatMap(attempt => {
              const executionId = attempt.execution?.execution?.executionId;
              return executionId === undefined ? [] : [executionId];
            });
            const notices = graphRunNotices(run, run.recordedPhase, id => store.readExecutionObservation(id));
            const notice = notices.at(0);
            const status = ending === "cancelled" ? ending : notice?.kind ??
              (run.phase === "stopped" ? "stopped" : ending);
            if (status === undefined) return undefined;
            return {
              graph_id: args.graph_id, run_id: run.runId, status,
              reason: status === "cancelled" ? "Waiting cancelled; graph execution was not cancelled." :
                notice?.reason ?? (status === "timeout" ? "Wait timed out; call graph_wait again to continue waiting." :
                  "The selected run was superseded by a retry."),
              notices: notices.map(({ key: _key, ...notice }) => notice),
              graph: graphSnapshot(graph, { run_id: run.runId, include_output: args.include_output ?? true }),
            };
          });
          if (result !== undefined) {
            // ONLY A TERMINAL RESULT IS RECORDED AS DELIVERED. An attention
            // result is non-terminal (approval pause, node timeout, refused
            // input, stopped attempt, unsettled completion): a later completion
            // or stop notice for the same run is a new event and must wake the
            // session instead of being suppressed as a duplicate.
            if (result.status === "complete" || result.status === "stopped") {
              this.deliveredRuns.add(this.waitKey(result.graph_id, sessionId, result.run_id));
            }
            cleanup();
            resolve(result);
          }
          else {
            executionIds = observed;
            externalVersion = versionBefore;
          }
        } catch (error) { cleanup(); reject(error); }
      };
      /**
       * The one-second fallback must notice cross-process commits and terminal
       * execution observations WITHOUT rebuilding the whole graph view every
       * tick. Graph IDs committed on this connection arrive through the
       * observer; everything else is cheap to probe.
       */
      const probe = () => {
        if (settled) return;
        try {
          if (
            store.externalDataVersion() !== externalVersion ||
            executionIds.some(id => store.readExecutionObservation(id) !== undefined)
          ) {
            check();
          }
        } catch {
          check();
        }
      };
      const cancel = () => check("cancelled");
      const schedule = () => {
        if (settled || queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; check(); });
      };
      try {
        // Subscribe before the initial read so a completion cannot fall between reading and waiting.
        unsubscribe = store.observeTransactions({
          beforeCommit: graphIds => { changed = graphIds.includes(args.graph_id); },
          afterCommit: () => { if (changed) schedule(); },
        });
        deadline = setTimeout(() => check("timeout"), timeout);
        deadline.unref();
        // Also covers commits from other processes and terminal execution observations.
        fallback = setInterval(probe, 1_000);
        fallback.unref();
        this.cancellations.add(cancel);
        signal.addEventListener("abort", cancel, { once: true });
        check(signal.aborted ? "cancelled" : undefined);
      } catch (error) { cleanup(); reject(error); }
    });
  }

  close(): void {
    this.closed = true;
    for (const cancel of this.cancellations) cancel();
    this.activeWaits.clear();
    this.deliveredRuns.clear();
  }
}
