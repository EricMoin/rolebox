/**
 * DshDispatchAdapter — dsh dispatch seam for loop mode.
 *
 * When rolebox runs as a dsh (DeepSeek Harness) cordis plugin, loop worker
 * rounds must go through dsh services instead of the opencode SDK client. This
 * adapter implements {@link IDispatchAdapter} (`src/loop/dispatch-adapter.ts`),
 * the seam the loop coordinator uses to drive rounds, over the same dsh
 * services.
 *
 * Declared (outcome-protocol) graphs are dispatched by the host capability
 * layer (`src/graph/host/dispatch-host.ts`); this adapter only serves the loop
 * coordinator.
 *
 * ── Per-role agent mapping ────────────────────────────────────────────────
 * A loop round's `agent` IS the rolebox agent id registered by
 * {@link DshAgentRegistrar} (`agent-registrar.ts`) — the registrar registers
 * one `SubagentProvider` per `AgentDefinition` keyed by `definition.id`. The
 * adapter therefore names the agent as the activation's `provider`; when the
 * agent is not registered the activation rejects with a descriptive error.
 * Per-role prompts, model overrides and spawn context are applied at THIS call
 * site, through the optional `composeRequest` composer
 * ({@link DshSpawnRequestComposer}) — not inside the provider, because on dsh
 * 0.2.x a rolebox provider declares `prepareContinuable`, takes the LOCAL
 * activation path, and never sees its own `start()`. The worker's tool face
 * rides in the prompt and is enforced by rolebox's own execution guard: dsh
 * removed the start-request `toolFilter`.
 *
 * ── Graceful degradations (documented) ───────────────────────────────────
 *   - Per-run hard timeout: dsh's `SubagentStartRequest` has no
 *     `timeout_ms` field (the dsh vocabulary is `agentOptions.maxTokens`).
 *     A round that declares `timeoutMs` is enforced with an AbortController
 *     timer (abort signal + dispose) that settles the run as `timeout`.
 *   - `injectNote` (loop progress markers): deliberately not injected into the
 *     dsh session on this path (loop coordination reads round output through
 *     result sidecars instead); unrelated to the session adapter's live-agent
 *     reminder injector, so it is a no-op.
 *   - Result sidecars: the dsh run's output ContentBlocks are materialized to
 *     `{directory}/.rolebox/state/results/{taskId}.txt` (the same layout the
 *     opencode sidecar uses) so the loop `loop_output` tool reads round
 *     results. When the sidecar write or a later read fails the
 *     MaterializedResultRef carries a `fetchError` / read error, `getRoundResult`
 *     reports it instead of a silent empty success, and the raw output kept in
 *     memory is returned as a fallback.
 *
 * This module does NOT import from any host SDK — neither the opencode
 * plugin/SDK nor any dsh package. The dsh surface is consumed structurally
 * (duck-typed) against the shapes verified in `docs/dsh-plugin-contract.md`
 * §4.1/§4.3, so a fake dsh service double can drive it in tests.
 *
 * Run settlement bookkeeping lives in `dispatch-settlement-registry.ts`; this
 * module remains the façade for every public export and method surface.
 *
 * @module
 */

import type { DispatchTask } from "../../../../dispatch/types.ts";
import type { IDispatchAdapter } from "../../../../loop/dispatch-adapter.ts";
import { SUMMARY_INPUT_CHAR_CAP } from "../../../../loop/constants.ts";
import type {
  DshSubagentStartRequest,
} from "../roles/agent-registrar.ts";
import { activationToRun } from "../roles/agent-registrar.ts";
import { createSubLogger } from "../../../../logger.ts";
import {
  DshParentUnresolvedError,
  type DshDispatchAdapterOptions,
  type TaskTerminatedCallback,
} from "./dispatch-contracts.ts";
import { DshRunSettlementRegistry } from "./dispatch-settlement-registry.ts";
export { DshParentUnresolvedError } from "./dispatch-contracts.ts";
export type {
  DshDispatchAdapterOptions,
  DshSubagentDispatchRuntime,
  DshSpawnRequestComposer,
} from "./dispatch-contracts.ts";

const DEFAULT_MAX_RETAINED_TASKS = 500;
const DEFAULT_MAX_CHILD_PARENT_ENTRIES = 2_000;

// Re-exported for existing consumers/tests that import the run-result shape
// from the dispatch module; the single declaration lives in agent-registrar.ts.
export type { DshSubagentResult } from "../roles/agent-registrar.ts";

// ── Adapter ─────────────────────────────────────────────────────────────────

/**
 * dsh-backed dispatch seam implementing {@link IDispatchAdapter} for the loop
 * coordinator.
 *
 * One internal run registry backs the loop surface:
 *   - `dispatchRound` starts a dsh subagent run and registers it.
 *   - the run's `result` promise settles the task: stopReason → DispatchTask
 *     status (completed/error/cancelled/timeout), output materialized to a
 *     sidecar on completion.
 *   - `onTaskTerminated` / `registerTerminatedListener` bridge run settlement
 *     into the loop coordinator's termination seam (immediate-fire guard
 *     mirrors `DispatchManager.onTaskTerminated`).
 *   - `cancelTask` / `cancelRound` map to the dsh abort surface: abort the
 *     run's signal + `run.dispose()`, settle as `cancelled`.
 *
 * `getSessionUsage` is intentionally absent (dsh has no budget accounting).
 */
export class DshDispatchAdapter implements IDispatchAdapter {
  private readonly log;
  private readonly registry: DshRunSettlementRegistry;

  constructor(private readonly opts: DshDispatchAdapterOptions) {
    this.log = createSubLogger(opts.loggerName ?? "dsh-dispatch");
    this.registry = new DshRunSettlementRegistry({
      directory: opts.directory ?? process.cwd(),
      log: this.log,
      maxRetainedTasks: opts.maxRetainedTasks ?? DEFAULT_MAX_RETAINED_TASKS,
      maxChildParentEntries: opts.maxChildParentEntries ?? DEFAULT_MAX_CHILD_PARENT_ENTRIES,
    });
  }

  // ── Shared run lifecycle ─────────────────────────────────────────────────

  /**
   * Start a dsh subagent run for an agent, register it, and wire settlement.
   *
   * `agent` is the rolebox agent id — it IS the provider name registered by
   * {@link DshAgentRegistrar} (per-role agent mapping). When the provider is
   * missing the start rejects with a descriptive error.
   *
   * @param agent           Rolebox agent id (== dsh provider name).
   * @param prompt          The prompt text for the subagent.
   * @param description     Human-readable label (run `label`).
   * @param parentSessionId Origin session carried onto the task record and the
   *                        start request's `sessionId` (the registrar's
   *                        per-session active-role key) and used to resolve the
   *                        live parent `Agent` via `parentResolver`.
   * @param timeoutMs       Optional per-run hard timeout — enforced with a
   *                        timer (dsh has no native `timeout_ms` on the start
   *                        request).
   */
  private async startRun(
    agent: string,
    prompt: string,
    description: string | undefined,
    parentSessionId: string,
    timeoutMs?: number,
  ): Promise<DispatchTask> {
    // Per-role agent mapping guard: resolve the provider the registrar
    // registered for this agent id. A missing provider fails fast with a
    // descriptive error instead of a generic
    // dsh "no provider" rejection.
    if (this.opts.subagents.getProvider) {
      const provider = this.opts.subagents.getProvider(agent);
      if (!provider) {
        const known = this.opts.subagents.list?.() ?? [];
        throw new Error(
          `dsh dispatch: no subagent provider registered for agent "${agent}" ` +
            `(registered: ${known.length > 0 ? known.join(", ") : "none"})`,
        );
      }
    }

    // dsh REQUIRES a live parent Agent on every start request and the
    // in-process driver dereferences it while composing the child. Resolve it
    // from the parent/origin session BEFORE building the request; fail loud
    // when it is unresolvable (missing registry entry or no resolver wired)
    // rather than shipping `parent: undefined`.
    const parent = this.opts.parentResolver?.(parentSessionId);
    if (parent === undefined || parent === null) {
      throw new DshParentUnresolvedError(parentSessionId);
    }

    const controller = new AbortController();
    const baseRequest: DshSubagentStartRequest = {
      label: description,
      prompt: [{ type: "text", text: prompt }],
      parent,
      signal: controller.signal,
      // rolebox extension: carry the origin session onto the spawn so the
      // composer can apply the per-session ACTIVE role (the same key the web
      // dock uses for the live parent `Agent`).
      sessionId: parentSessionId,
    };
    // THE ROLE IS MATERIALIZED HERE, BEFORE THE SERVICE SEES THE REQUEST. On
    // dsh 0.2.x a provider with `prepareContinuable` never receives its own
    // `start()`, so the composed request is what the child actually runs with
    // (see `DshSpawnRequestComposer`). The composer is optional: an unwired
    // host still dispatches the adapter-composed request.
    const request = this.opts.composeRequest?.(agent, baseRequest) ?? baseRequest;
    const activation = await this.opts.subagents.startActivation({
      ...request,
      provider: agent,
      // dsh 0.2.x requires the activation label; a dispatch without a
      // description falls back to the agent id rather than an empty label.
      label: description ?? agent,
      request,
      signal: controller.signal,
      // The loop coordinator observes `run.result` itself and writes its own
      // result sidecar, so the child's answer is returned to the caller rather
      // than injected into the orchestrator's turn.
      delivery: "caller",
    });
    const run = activationToRun(activation);
    const task = this.registry.registerStartedRun({
      run,
      agent,
      prompt,
      description,
      parentSessionId,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

    this.log.debug("dsh subagent run started", { id: task.id, agent, description });
    return task;
  }

  /**
   * Cancel a running dsh subagent run (the dsh abort surface): dispose the
   * run and settle the task as `cancelled`. Returns `true` when the
   * cancellation was issued (task was running), `false` for unknown or
   * already-terminal tasks.
   */
  async cancelTask(taskId: string): Promise<boolean> {
    return this.registry.cancelTask(taskId);
  }

  /** Look up a dispatched task's current record (status + result ref). */
  getTask(taskId: string): DispatchTask | undefined {
    return this.registry.getTask(taskId);
  }

  /**
   * Walk a dispatched child session up to the outermost live session by
   * following the dispatch-parent index recorded at each dispatch.
   *
   * In dsh a `SubagentRun.id` IS a `SessionId`; each run records the REAL live
   * parent session that owned its spawn. Starting from a nested graph's
   * invoking session (the child session that declared or drove the run), this
   * returns `[sessionId, parent, ..., outermost]` — the chain a reminder for a
   * nested run must travel to reach the user's orchestrator session. A session
   * with no tracked dispatcher is its own outermost (`[sessionId]`), so a
   * single-level graph (whose invoking session IS the orchestrator) yields a
   * length-1 chain and the caller skips propagation.
   *
   * Cycle-safe: a seen-set stops a malformed parent loop, and the walk is
   * bounded by the registry size.
   */
  resolveSessionChain(sessionId: string): string[] {
    return this.registry.resolveSessionChain(sessionId);
  }

  /**
   * Register a one-time termination listener (fire-once semantics mirroring
   * `DispatchManager.onTaskTerminated`). When the task is already terminal the
   * callback fires async via microtask (the listen-after-terminate race).
   */
  onTaskTerminated(taskId: string, callback: TaskTerminatedCallback): void {
    this.registry.onTaskTerminated(taskId, callback);
  }

  /** Remove a previously-registered termination listener. */
  removeTaskTerminatedListener(
    taskId: string,
    callback: TaskTerminatedCallback,
  ): void {
    this.registry.removeTaskTerminatedListener(taskId, callback);
  }

  // `getSessionUsage` is intentionally omitted — dsh has no budget accounting.

  // ── IDispatchAdapter (loop coordinator) ───────────────────────────────────

  /** Submit a loop round to a worker agent via the dsh subagent seam. */
  async dispatchRound(input: {
    originSessionId: string;
    agent: string;
    prompt: string;
    description?: string;
    timeoutMs?: number;
  }): Promise<{ workerTaskId: string; workerSessionId: string }> {
    const task = await this.startRun(
      input.agent,
      input.prompt,
      input.description,
      input.originSessionId,
      input.timeoutMs,
    );
    return { workerTaskId: task.id, workerSessionId: task.sessionId };
  }

  /**
   * Retrieve the result of a completed worker round (awaits settlement).
   *
   * A completed round whose result sidecar could not be written or read reports
   * `hadError: true` with the failure reason; the raw output kept in memory is
   * returned as the fallback text instead of silently degrading to `""`.
   */
  async getRoundResult(workerTaskId: string): Promise<{
    text: string;
    hadError: boolean;
    errorReason?: string;
  }> {
    return this.registry.getRoundResult(workerTaskId);
  }

  /** Cancel a running worker round (dsh abort surface). */
  async cancelRound(workerTaskId: string): Promise<void> {
    await this.cancelTask(workerTaskId);
  }

  /**
   * Read the latest assistant output from the origin session, up to
   * `SUMMARY_INPUT_CHAR_CAP` characters (mirrors `DispatchAdapter`). When no
   * session client is wired (or dsh cannot derive messages) returns "".
   */
  async readOriginSummary(
    originSessionId: string,
    sinceMessageId?: string,
  ): Promise<string> {
    const client = this.opts.sessionClient;
    if (!client) return "";
    const messages = await client.messages(originSessionId);
    if (!messages || messages.length === 0) return "";

    const textParts: string[] = [];
    let capture = !sinceMessageId;
    for (const msg of messages) {
      if (!capture && msg.info?.id === sinceMessageId) {
        capture = true;
        continue;
      }
      if (!capture) continue;
      if (msg.info?.role === "assistant" && msg.parts) {
        for (const part of msg.parts) {
          if (part.type === "text" && "text" in part && typeof part.text === "string") {
            textParts.push(part.text);
          }
        }
      }
    }
    let text = textParts.join("");
    if (text.length > SUMMARY_INPUT_CHAR_CAP) {
      text = text.slice(-SUMMARY_INPUT_CHAR_CAP);
    }
    return text;
  }

  /** Return the ID of the most recent message in a session, or undefined. */
  async getLastMessageId(originSessionId: string): Promise<string | undefined> {
    const client = this.opts.sessionClient;
    if (!client) return undefined;
    const messages = await client.messages(originSessionId);
    if (!messages || messages.length === 0) return undefined;
    return messages[messages.length - 1]?.info?.id;
  }

  /**
   * Inject a silent progress note — deliberately a no-op on the dsh loop path:
   * loop progress is observed through round results, not injected into the
   * origin session.
   */
  async injectNote(_sessionId: string, _text: string): Promise<void> {
    this.log.debug("injectNote is a no-op on the dsh loop dispatch path");
  }

  /** Register a one-time terminated listener (returns the callback). */
  registerTerminatedListener(
    taskId: string,
    callback: (taskId: string, status: string) => void,
  ): (taskId: string, status: string) => void {
    this.onTaskTerminated(taskId, callback);
    return callback;
  }

  /** Remove a previously-registered terminated listener. */
  removeTerminatedListener(
    taskId: string,
    callback: (taskId: string, status: string) => void,
  ): void {
    this.removeTaskTerminatedListener(taskId, callback);
  }

  /** Read-only query: current lifecycle status of a dispatched task. */
  async getTaskStatus(taskId: string): Promise<string | undefined> {
    return this.registry.getTaskStatus(taskId);
  }
}
