import type { HostExecutionObservation } from "../../../../graph/host/outcome-host.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkerChannelGrant } from "../../../../graph/application/worker-channel.ts";
import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import type { PiWorkerToolConfig } from "../tools/worker-tools.ts";
import {
  classifyPiGraphStopReason,
  readPiGraphObservation,
} from "../execution/graph-observation.ts";
/**
 * PiProcessSessionAdapter — ISessionClient adapter with spawn-based
 * process session management.
 *
 * Composes PiSessionAdapter for read-only delegation (list, get, children,
 * todo, diff, fork) and implements active session operations (create, prompt,
 * promptSync, status, abort) via child process spawning of the Pi CLI in
 * JSON event mode.
 *
 * Each active session maintains a ProcessRecord with accumulated messages,
 * stderr buffer, exit code, and agent configuration. The spawn pattern
 * follows the project convention established in lsp/client-manager.ts.
 *
 * Responsibilities are split by module:
 *   - `process-session-spawn.ts`    — temp/system-prompt/session/CLI launch
 *   - `process-session-turn.ts`     — turn completion + bridge emissions
 *   - `process-session-replay.ts`   — pure sidecar transcript replay
 *   - `process-session-recovery.ts` — orphan scan/replay reconstruction
 *   - `process-events.ts`           — live JSON event dispatch
 *   - `process-runner.ts`           — child process stdio/exit lifecycle
 *
 * MUST NOT import the pi host package (@earendil-works/pi-coding-agent) — the
 * JSON-stream vocabulary is consumed as types from ./event-bridge.ts, which imports
 * the host type-only.
 */

import { randomUUID } from "node:crypto";
import { createSubLogger } from "../../../../logger.ts";
import type { Logger } from "../../../../logger.ts";
import type { ILogObj } from "../../../../logger.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import { PiSessionAdapter } from "./session.ts";
import { hasInFlightToolPart } from "./session-transcript.ts";
import {
  readSession,
  getSidecarPath,
  MAX_RETAINED_SIDECARS,
} from "./sidecar-persister.ts";
import { isValidSessionId } from "./session-id.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../../types.ts";
import {
  DEFAULT_AGENT_CONFIG,
  type PiJsonEvent,
  type PiProcessAgentConfig,
  type ProcessRecord,
} from "./process-session-types.ts";
import {
  DEFAULT_SIGKILL_GRACE_MS,
  isChildProcessAlive,
  terminateChildProcess,
} from "./child-process-control.ts";
export type { PiProcessAgentConfig } from "./process-session-types.ts";
import {
  DEFAULT_PI_PROCESS_TIMEOUT_MS,
  appendPiProcessFailureDetail,
  sanitizePiDiagnosticText,
} from "./process-runner.ts";
import { ACTIVITY_HEARTBEAT_INTERVAL_MS, handlePiJsonEvent } from "./process-events.ts";
import {
  applyPiReplayTranscriptEvent,
  applyRecoveredTranscriptEvent,
  buildReplayedSidecarMessages,
} from "./process-session-replay.ts";
import { completePiTurn } from "./process-session-turn.ts";
import { recoverOrphanedProcessSessions } from "./process-session-recovery.ts";
import { spawnPiProcessSession } from "./process-session-spawn.ts";
import {
  buildPromptText,
  isFinalTurn,
} from "./process-session-helpers.ts";
export { buildSpawnArgs } from "./process-session-helpers.ts";

// ── Types ──────────────────────────────────────────────────────────────────

/** Upper bound on remembered process records, aligned with sidecar retention. */
export const MAX_RETAINED_PROCESS_RECORDS = MAX_RETAINED_SIDECARS;

// ── Adapter ────────────────────────────────────────────────────────────────

/**
 * ISessionClient adapter that manages sessions by spawning Pi CLI
 * child processes and parsing JSON event output.
 *
 * Read-only operations (list, get, children, todo, diff, fork) delegate
 * to an internal PiSessionAdapter instance. Mutation operations
 * (create, prompt, promptSync, abort, status) use process management.
 */
export class PiProcessSessionAdapter implements ISessionClient {
  /** Map of active and completed process sessions keyed by session ID. */
  private readonly processes: Map<string, ProcessRecord> = new Map();

  /** Read-only delegate for filesystem-backed session queries. */
  private readonly piSession: PiSessionAdapter;

  /** Logger instance scoped to this adapter. */
  private readonly log: Logger<ILogObj>;

  /**
   * Map of named agent configurations keyed by agent identifier.
   * Populated by the caller (e.g., dispatch system) before create().
   */
  private readonly agentConfigs: Map<string, PiProcessAgentConfig> = new Map();

  /** Optional event bridge for emitting canonical events (e.g., session.idle on process exit). */
  private eventBridge?: IEventBridge;

  /** Liveness activity-heartbeat throttle (ms) for this adapter instance. */
  private readonly activityHeartbeatIntervalMs: number;
  /** Per-run child timeout (injectable for deterministic tests). */
  private readonly processTimeoutMs: number;
  /** SIGTERM → SIGKILL grace period for child termination. */
  private readonly sigkillGraceMs: number;
  /** In-flight sidecar transcript replays keyed by record. */
  private readonly sidecarReplays = new WeakMap<ProcessRecord, Promise<void>>();
  /** Session IDs currently being recovered from orphan sidecars. */
  private readonly recoveringSessions = new Set<string>();

  private readonly maxRetainedProcessRecords: number;

  /**
   * @param agentConfigs - Optional pre-configured agent configs keyed by agent name.
   * @param sessionDir   - Optional session directory override (passed to PiSessionAdapter).
   * @param options      - Heartbeat/retention/timeout tuning (injectable for tests).
   */
  constructor(
    agentConfigs?: Map<string, PiProcessAgentConfig>,
    sessionDir?: string | (() => string | undefined),
    options?: {
      activityHeartbeatIntervalMs?: number;
      maxRetainedProcessRecords?: number;
      processTimeoutMs?: number;
      sigkillGraceMs?: number;
    },
  ) {
    this.log = createSubLogger("pi-process-session");
    this.piSession = new PiSessionAdapter(sessionDir);
    // Liveness activity-heartbeat throttle — injectable so tests can force
    // per-event emission (interval 0) or exercise the default cadence.
    this.activityHeartbeatIntervalMs =
      options?.activityHeartbeatIntervalMs ?? ACTIVITY_HEARTBEAT_INTERVAL_MS;
    this.maxRetainedProcessRecords =
      options?.maxRetainedProcessRecords ?? MAX_RETAINED_PROCESS_RECORDS;
    this.processTimeoutMs = options?.processTimeoutMs ?? DEFAULT_PI_PROCESS_TIMEOUT_MS;
    this.sigkillGraceMs = options?.sigkillGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;

    if (agentConfigs) {
      for (const [key, value] of agentConfigs) {
        this.agentConfigs.set(key, value);
      }
    }
  }

  /**
   * Set the event bridge for emitting canonical events.
   * Must be set before any spawn operations to enable completion evaluation
   * when child Pi processes exit.
   */
  setEventBridge(bridge: IEventBridge): void {
    this.eventBridge = bridge;
  }

  /** Whether this adapter currently holds a process record for the session. */
  hasSession(id: string): boolean {
    return this.processes.has(id);
  }

  /** Whether the session currently has a live child process. */
  hasRunningProcess(id: string): boolean {
    const record = this.processes.get(id);
    return Boolean(
      record &&
      record.proc !== null &&
      record.exitCode === null &&
      record.exited !== true &&
      isChildProcessAlive(record.proc),
    );
  }

  /**
   * Ensure a session record exists for a persisted or externally named team
   * session id without spawning a child. An existing record keeps its
   * transcript and process handle; a missing record is created inert with the
   * sidecar path so `messages()` can replay retained history.
   */
  restoreSession(id: string, config?: PiProcessAgentConfig): boolean {
    if (!isValidSessionId(id)) return false;
    let sidecarPath: string;
    try {
      sidecarPath = getSidecarPath(id);
    } catch {
      return false;
    }
    const existing = this.processes.get(id);
    if (existing) {
      if (config && !this.hasRunningProcess(id)) existing.agentConfig = config;
      return true;
    }
    const record: ProcessRecord = {
      id,
      runId: 0,
      proc: null,
      messages: [],
      exitCode: 0,
      stderr: "",
      agentConfig: config ?? {
        ...DEFAULT_AGENT_CONFIG,
        tools: [...DEFAULT_AGENT_CONFIG.tools],
      },
      resolve: null,
      reject: null,
      idleEmitted: false,
      lastActivityEmittedAt: 0,
      sidecarPath,
    };
    this.processes.set(id, record);
    this.pruneProcessRecords(id);
    return true;
  }

  /** Drop an idle session record from the in-memory map (never a live child). */
  dropSession(id: string): boolean {
    if (!this.processes.has(id) || this.hasRunningProcess(id)) return false;
    return this.processes.delete(id);
  }

  /** Wait briefly for a stopped child process to finalize its exit record. */
  async confirmStopped(id: string): Promise<boolean> {
    return this.confirmGraphWorkerStopped(id);
  }

  // Marker scope for "this launch is a graph worker": the ONLY thing it selects
  // now is the worker delivery grant below. The read-root list it used to carry
  // died with rolebox's own OS profile (docs/graph-outcome-protocol.md,
  // "Worker execution boundary").
  private readonly graphDispatch = new AsyncLocalStorage<{ request?: OutcomeDispatchRequest }>();

  runGraphWorker<T>(launch: () => T, request?: OutcomeDispatchRequest): T { return this.graphDispatch.run({ request }, launch); }

  private graphWorkerChannel?: (sessionId: string, agent?: string, config?: PiWorkerToolConfig) => WorkerChannelGrant;
  private graphWorkerToolConfig?: (request: OutcomeDispatchRequest | undefined, baseline: readonly string[]) => PiWorkerToolConfig;

  setGraphWorkerChannel(issue: (sessionId: string, agent?: string, config?: PiWorkerToolConfig) => WorkerChannelGrant): void {
    this.graphWorkerChannel = issue;
  }

  setGraphWorkerToolConfig(resolve: (request: OutcomeDispatchRequest | undefined, baseline: readonly string[]) => PiWorkerToolConfig): void {
    this.graphWorkerToolConfig = resolve;
  }

  /**
   * Evict the oldest completed records once the in-memory registry exceeds its
   * cap. Active/busy records are never evicted; insertion order is oldest-first.
   */
  private pruneProcessRecords(keepId?: string): void {
    if (this.processes.size <= this.maxRetainedProcessRecords) return;
    for (const [id, record] of this.processes) {
      if (this.processes.size <= this.maxRetainedProcessRecords) break;
      if (id === keepId) continue;
      const busy = record.proc !== null && record.exitCode === null && !record.exited;
      if (busy) continue;
      // A brand-new create() record has no terminal exit yet; keep it too.
      if (record.exitCode === null && !record.exited) continue;
      this.processes.delete(id);
    }
  }

  // ── Recovery ──────────────────────────────────────────────────────────────

  /**
   * Scan the sidecar directory for orphaned sessions and reconstruct
   * in-memory ProcessRecords for each one.
   *
   * Each orphaned session's sidecar JSONL file is read and its transcript
   * events replayed through the pure transcript reducer to reconstruct the
   * Message[]. Runtime side effects (completion, idle/error/activity events)
   * are never triggered by recovery. The recovered ProcessRecord has
   * `proc: null` and `exitCode: 0`.
   *
   * This method should be called during startup/recovery, before any
   * new sessions are created.
   *
   * @returns The number of orphaned sessions recovered.
   */
  async recoverOrphanedSessions(): Promise<number> {
    return recoverOrphanedProcessSessions({
      processes: this.processes,
      recoveringSessions: this.recoveringSessions,
      log: this.log,
      prune: (keepId) => this.pruneProcessRecords(keepId),
      replayTranscriptEvent: (event, record) => this._replayTranscriptEvent(event, record),
    });
  }

  // ── Agent config registration ───────────────────────────────────────────

  /**
   * Register or update an agent configuration for a named agent.
   *
   * @param agentId - Agent identifier used in create() options.
   * @param config  - Agent configuration (model, tools, systemPrompt).
   */
  registerAgentConfig(agentId: string, config: PiProcessAgentConfig): void {
    this.agentConfigs.set(agentId, config);
  }

  // ── create() ─────────────────────────────────────────────────────────────

  /**
   * Create a new process session.
   *
   * Generates a UUID as the session ID, allocates a ProcessRecord slot
   * with the matching agent configuration, and returns a synthetic
   * SessionInfo object.
   *
   * No process is spawned at this point — the actual spawn happens
   * when prompt() or promptSync() is called.
   */
  async create(
    options: { directory: string; agent?: string; parentID?: string },
  ): Promise<SessionInfo | null> {
    const id = randomUUID();
    const config = options.agent
      ? this.agentConfigs.get(options.agent)
      : undefined;

    const record: ProcessRecord = {
      id,
      runId: 0,
      proc: null,
      messages: [],
      exitCode: null,
      stderr: "",
      agentConfig: config ?? { ...DEFAULT_AGENT_CONFIG, tools: [...DEFAULT_AGENT_CONFIG.tools] },
      resolve: null,
      reject: null,
      idleEmitted: false,
      lastActivityEmittedAt: 0,
      sidecarPath: null,
    };

    this.processes.set(id, record);
    this.pruneProcessRecords(id);

    this.log.debug("Created process session", { id, agent: options.agent });

    return {
      id,
      directory: options.directory,
      parentID: options.parentID,
      summary: { additions: 0, deletions: 0, files: 0 },
      title: `Pi Process Session ${id.slice(0, 8)}`,
      version: config?.model ?? "1.0",
      time: { created: Date.now(), updated: Date.now() },
    };
  }

  // ── prompt() — async fire-and-forget ────────────────────────────────────

  /**
   * Prompt a session asynchronously (fire-and-forget).
   *
   * Extracts model and tools from the session's ProcessRecord agentConfig,
   * writes the system prompt to a temporary file, spawns the Pi CLI with
   * `--mode json`, and parses stdout line-by-line as JSON events to
   * accumulate Message objects.
   *
   * The process continues running in the background. Use status() to
   * check completion and messages() to read accumulated output.
   *
   * Returns the session ID on successful spawn, or null on failure.
   */
  async prompt(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
    },
  ): Promise<{ id: string } | null> {
    const record = this.processes.get(id);
    if (!record) {
      this.log.warn("prompt() — session not found", { id });
      return null;
    }

    // If a previous process is still running, reject the new prompt.
    if (record.proc && record.exitCode === null && !record.exited) {
      this.log.warn("prompt() — session already has a running process", { id });
      return null;
    }

    const promptText = buildPromptText(options.parts);
    // Honor the per-prompt agent selection: the dispatch layer passes the
    // subagent's full id via `options.agent` to BOTH create() and prompt().
    // Resolve that agent's registered config so the correct model + system
    // prompt are applied, and remember it on the record for continuation.
    const agentConfig = options.agent
      ? this.agentConfigs.get(options.agent)
      : undefined;
    if (agentConfig) record.agentConfig = agentConfig;
    const sysPrompt = options.system ?? record.agentConfig.systemPrompt;
    const model = record.agentConfig.model;
    const tools = record.agentConfig.tools;

    // The system prompt is delivered via `--append-system-prompt` inside
    // _spawnProcess (not prepended to the user text), so it is applied exactly
    // once. This mirrors reopenForContinuation().
    try {
      await this._spawnProcess(id, model, tools, promptText, record, options.agent, sysPrompt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("prompt() — spawn failed", { id, error: msg });
      const rawStderr = record.stderr;
      const stderrTail = sanitizePiDiagnosticText(rawStderr);
      record.exitCode = 1;
      record.signal = null;
      record.exited = true;
      record.failure = { message: msg, exitCode: 1, signal: null, stderr: stderrTail };
      record.proc = null;
      record.resolve = null;
      record.reject = null;
      record.stderr += `${record.stderr.length > 0 ? "\n" : ""}Spawn error: ${msg}`;
      const diagnostic = appendPiProcessFailureDetail(msg, {
        exitCode: 1,
        signal: null,
        stderr: rawStderr,
      });

      // Emit a session.error so dispatchManager transitions to error state
      // immediately instead of waiting for the watchdog timeout.
      if (this.eventBridge) {
        void this.eventBridge.emit({
          type: "session.error",
          rawType: "process.spawn_error",
          properties: { sessionID: id, error: diagnostic },
        }).catch((emitErr: unknown) => {
          this.log.debug("Failed to emit session.error for spawn failure", {
            id,
            error: emitErr instanceof Error ? emitErr.message : String(emitErr),
          });
        });
      }

      return null;
    }

    return { id };
  }

  // ── promptSync() ────────────────────────────────────────────────────────

  /**
   * Prompt a session synchronously — spawns the Pi CLI and awaits
   * process exit before returning the last assistant text part.
   *
   * Accepts an optional AbortSignal for cancellation.
   */
  async promptSync(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    const record = this.processes.get(id);
    if (!record) {
      this.log.warn("promptSync() — session not found", { id });
      return null;
    }

    // A pre-aborted signal must never spawn an expensive child (an already
    // aborted AbortSignal will not fire a future "abort" event).
    if (options.signal?.aborted) {
      this.log.debug("promptSync() — signal already aborted; skipping spawn", { id });
      return null;
    }

    // If already running, reject.
    if (record.proc && record.exitCode === null && !record.exited) {
      this.log.warn("promptSync() — session already has a running process", {
        id,
      });
      return null;
    }

    const promptText = buildPromptText(options.parts);
    // Honor the per-prompt agent selection (see prompt()): resolve the
    // subagent's registered config so its model + system prompt are applied.
    const agentConfig = options.agent
      ? this.agentConfigs.get(options.agent)
      : undefined;
    if (agentConfig) record.agentConfig = agentConfig;
    const sysPrompt = record.agentConfig.systemPrompt;
    const model = record.agentConfig.model;
    const tools = record.agentConfig.tools;

    // Register abort signal handler.
    const abortHandler = (): void => {
      const p = record.proc;
      if (
        !p ||
        record.exitCode !== null ||
        record.exited === true ||
        !isChildProcessAlive(p)
      ) {
        return;
      }
      this.log.debug("promptSync() — abort signal received, killing process", { id });
      const requested = terminateChildProcess(p, {
        graceMs: this.sigkillGraceMs,
        onEscalation: () => {
          this.log.debug("promptSync() — sent SIGKILL after fallback", { id });
        },
        onKillError: (error) => {
          this.log.error("promptSync() — process termination failed", {
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      if (!requested) {
        this.log.debug("promptSync() — process was no longer running on abort", { id });
        return;
      }
      record.abortRequested = true;
    };

    if (options.signal) {
      options.signal.addEventListener("abort", abortHandler, { once: true });
    }

    // Register the completion resolvers BEFORE spawning: a fast spawn error
    // can finalize the process before the continuation after `_spawnProcess`.
    let settleResolve!: (value: { parts: Array<{ type: string; text?: string }> } | null) => void;
    const completion = new Promise<{ parts: Array<{ type: string; text?: string }> } | null>(
      (resolve, reject) => {
        settleResolve = resolve;
        record.resolve = resolve;
        record.reject = reject;
      },
    );

    try {
      try {
        await this._spawnProcess(id, model, tools, promptText, record, options.agent, sysPrompt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.error("promptSync() — failed", { id, error: msg });
        const rawStderr = record.stderr;
        record.exitCode = 1;
        record.signal = null;
        record.exited = true;
        record.failure = {
          message: msg,
          exitCode: 1,
          signal: null,
          stderr: sanitizePiDiagnosticText(rawStderr),
        };
        record.proc = null;
        record.resolve = null;
        record.reject = null;
        record.stderr += `${record.stderr.length > 0 ? "\n" : ""}Spawn error: ${msg}`;
        return null;
      }

      // An abort that landed while spawn preparation was still running.
      if (options.signal?.aborted) abortHandler();

      // Await completion via the stored resolver promise.
      return await completion;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("promptSync() — failed", { id, error: msg });
      return null;
    } finally {
      if (record.resolve === settleResolve) {
        record.resolve = null;
        record.reject = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", abortHandler);
      }
    }
  }

  // ── messages() ──────────────────────────────────────────────────────────

  /**
   * Return a snapshot copy of accumulated messages for a session.
   * Delegates to PiSessionAdapter for sessions not managed by this adapter.
   */
  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    const record = this.processes.get(id);
    if (!record) {
      return this.piSession.messages(id, options);
    }

    // If the record has a sidecar path and no in-memory messages, attempt a
    // pure transcript replay (recovery path). Concurrent callers share one
    // in-flight replay; live process records are never replayed into while
    // their stdout events may still be mutating the transcript.
    if (record.messages.length === 0 && record.sidecarPath) {
      await this._restoreMessagesFromSidecar(record);
    }

    const msgs = [...record.messages];
    if (options?.limit && options.limit > 0) {
      return msgs.slice(-options.limit);
    }
    return msgs;
  }

  /**
   * Rehydrate an idle/recovered record's transcript from its sidecar without
   * firing runtime events. Deduplicated per record while a read is in flight;
   * malformed events are skipped individually.
   */
  private async _restoreMessagesFromSidecar(record: ProcessRecord): Promise<void> {
    if (record.messages.length > 0 || !record.sidecarPath) return;
    const liveOrSpawning =
      record.exitCode === null &&
      !record.exited &&
      (record.proc !== null || record.runId > 0);
    if (liveOrSpawning) {
      // Live/spawning child: events arrive through the runner; mixing replay
      // with live transcript mutations would duplicate/corrupt messages.
      return;
    }

    const inFlight = this.sidecarReplays.get(record);
    if (inFlight) {
      await inFlight;
      return;
    }

    const runId = record.runId;
    const replay = (async (): Promise<void> => {
      const sidecarEvents = await readSession(record.id);
      if (!sidecarEvents || sidecarEvents.length === 0) return;
      if (record.messages.length > 0 || record.runId !== runId) return;

      const replayed = buildReplayedSidecarMessages(sidecarEvents, record.id, this.log);
      if (record.messages.length === 0 && record.runId === runId) {
        record.messages = replayed;
      }
    })();

    this.sidecarReplays.set(record, replay);
    try {
      await replay;
    } finally {
      if (this.sidecarReplays.get(record) === replay) {
        this.sidecarReplays.delete(record);
      }
    }
  }

  // ── status() ────────────────────────────────────────────────────────────

  /**
   * Get the session's current status.
   *
   * - Process-managed sessions: busy while the child is live (`proc` set,
   *   `exitCode === null`, and not `exited`) or while the last message still
   *   carries an in-flight tool part; otherwise idle.
   * - Unknown sessions: delegates to PiSessionAdapter.
   */
  async status(
    id: string,
    _directory?: string,
  ): Promise<SessionStatus | null> {
    const record = this.processes.get(id);
    if (!record) {
      return this.piSession.status(id, _directory);
    }

    if (record.proc && record.exitCode === null && !record.exited) {
      return { type: "busy" };
    }

    // Even when the process is no longer alive (exited or recovered), if the
    // last accumulated message still contains an in-flight tool/shell command,
    // the session is actively executing — report busy rather than idle.
    const lastMsg = record.messages[record.messages.length - 1];
    if (hasInFlightToolPart(lastMsg)) {
      return { type: "busy" };
    }

    return { type: "idle" };
  }

  observeGraphWorker(id: string): HostExecutionObservation {
    const record = this.processes.get(id);
    if (!record?.proc) return readPiGraphObservation(process.cwd(), id);
    const failureReason = (base: string): string =>
      appendPiProcessFailureDetail(base, {
        exitCode: record.failure?.exitCode ?? record.exitCode,
        signal: record.failure?.signal ?? record.signal ?? null,
        stderr: record.failure?.stderr ?? record.stderr,
      });
    const last = record.messages[record.messages.length - 1];
    const terminal = classifyPiGraphStopReason(last?.info.finish);
    if (last?.info.error || terminal?.kind === "failed") {
      return terminal?.kind === "failed"
        ? { kind: "failed", reason: failureReason(terminal.reason) }
        : {
            kind: "failed",
            reason: failureReason("Pi reported an unsuccessful terminal response"),
          };
    }
    if (isFinalTurn(record.messages)) return { kind: "completed" };
    if (record.exited) {
      return {
        kind: "failed",
        reason: failureReason("Pi process exited without a successful final response"),
      };
    }
    return { kind: "running" };
  }

  async confirmGraphWorkerStopped(id: string): Promise<boolean> {
    const record = this.processes.get(id);
    if (!record?.proc) return record?.exited === true;
    const deadline = Date.now() + 2_000;
    while (!record.exited && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    return record.exited === true;
  }

  // ── abort() ─────────────────────────────────────────────────────────────

  /**
   * Abort a running process session.
   *
   * Treats the child as running based on its real exit state (not
   * `ChildProcess.killed`), sends SIGTERM, and escalates to an unconditional
   * SIGKILL backstop after the grace period.
   */
  async abort(id: string): Promise<boolean> {
    const record = this.processes.get(id);
    if (!record) {
      this.log.debug("abort() — session not found", { id });
      return false;
    }

    const proc = record.proc;
    if (
      !proc ||
      record.exitCode !== null ||
      record.exited === true ||
      !isChildProcessAlive(proc)
    ) {
      this.log.debug("abort() — no running process to abort", { id });
      return false;
    }

    const requested = terminateChildProcess(proc, {
      graceMs: this.sigkillGraceMs,
      onEscalation: () => {
        this.log.debug("abort() — sent SIGKILL after fallback", { id });
      },
      onKillError: (error) => {
        this.log.error("abort() — failed", {
          id,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    if (!requested) {
      this.log.debug("abort() — failed to deliver SIGTERM", { id });
      return false;
    }
    record.abortRequested = true;
    this.log.debug("abort() — sent SIGTERM", { id });
    return true;
  }

  // ── compact() ──────────────────────────────────────────────────────────

  /**
   * Pi does not support session compaction — always returns false.
   */
  async compact(_id: string): Promise<boolean> {
    this.log.debug("compact() is unsupported on Pi — returning false");
    return false;
  }

  // ── reopenForContinuation() ─────────────────────────────────────────────

  /**
   * Reopen a session for continuation by spawning a fresh Pi child on the
   * same native session file.
   *
   * The child receives the same `--session <file>` as the first run, so the
   * host loads the persisted conversation itself. Only the new prompt is sent:
   * re-serializing `record.messages` into the prompt would duplicate history
   * in the model context on every retry.
   *
   * This is used by the dispatch system's task retry mechanism.
   *
   * @param id      - The session ID to reopen.
   * @param newPrompt - The new prompt text to send.
   * @returns The session ID on success, or null on failure.
   */
  async reopenForContinuation(
    id: string,
    newPrompt: string,
  ): Promise<string | null> {
    const record = this.processes.get(id);
    if (!record) {
      this.log.warn("reopenForContinuation() — session not found", { id });
      return null;
    }

    // If there's an active process, abort it first.
    if (record.proc && record.exitCode === null && !record.exited) {
      record.abortRequested = true;
      terminateChildProcess(record.proc, {
        graceMs: this.sigkillGraceMs,
        onEscalation: () => {
          this.log.debug("reopenForContinuation() — sent SIGKILL after fallback", { id });
        },
        onKillError: (error) => {
          this.log.error("reopenForContinuation() — failed to stop previous process", {
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      record.proc = null;
    }

    const model = record.agentConfig.model;
    const tools = record.agentConfig.tools;
    const sysPrompt = record.agentConfig.systemPrompt;

    // Reset state for the new process.
    record.exitCode = null;
    record.exited = false;
    record.stderr = "";

    try {
      await this._spawnProcess(id, model, tools, newPrompt, record);
      return id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("reopenForContinuation() — spawn failed", {
        id,
        error: msg,
      });
      const rawStderr = record.stderr;
      record.exitCode = 1;
      record.signal = null;
      record.exited = true;
      record.proc = null;
      record.resolve = null;
      record.reject = null;
      record.failure = {
        message: msg,
        exitCode: 1,
        signal: null,
        stderr: sanitizePiDiagnosticText(rawStderr),
      };
      record.stderr += `\nSpawn error: ${msg}`;
      return null;
    }
  }

  // ── Delegated read-only methods ─────────────────────────────────────────

  /**
   * List sessions. Delegates to PiSessionAdapter.
   */
  async list(directory?: string): Promise<SessionInfo[]> {
    return this.piSession.list(directory);
  }

  /**
   * Get a single session. Delegates to PiSessionAdapter.
   */
  async get(
    id: string,
    directory?: string,
  ): Promise<SessionInfo | null> {
    return this.piSession.get(id, directory);
  }

  /**
   * Get child sessions. Delegates to PiSessionAdapter.
   */
  async children(
    id: string,
    directory?: string,
  ): Promise<SessionInfo[]> {
    return this.piSession.children(id, directory);
  }

  /**
   * Get todo items. Delegates to PiSessionAdapter.
   */
  async todo(
    id: string,
    directory?: string,
  ): Promise<Todo[]> {
    return this.piSession.todo(id, directory);
  }

  /**
   * Get file diffs. Delegates to PiSessionAdapter.
   */
  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    return this.piSession.diff(id, options);
  }

  /**
   * Fork a session. Delegates to PiSessionAdapter (returns null
   * as forking via process is not supported).
   */
  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    return this.piSession.fork(id, options);
  }

  // ── Private methods ─────────────────────────────────────────────────────

  /**
   * Write the system prompt to a temporary file, spawn the Pi CLI
   * process, and set up stdout/stderr/data/close handlers.
   *
   * The spawned process uses:
   *   pi --mode json -p --session <nativeSessionFile> --model <model>
   *      --tools <tools> --append-system-prompt <tmpfile> "Task: <prompt>"
   */
  private async _spawnProcess(
    id: string,
    model: string,
    tools: string[],
    promptText: string,
    record: ProcessRecord,
    agentId?: string,
    systemPrompt?: string,
  ): Promise<void> {
    const graphDispatch = this.graphDispatch.getStore();
    await spawnPiProcessSession({
      id,
      model,
      tools,
      promptText,
      record,
      ...(agentId === undefined ? {} : { agentId }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      log: this.log,
      ...(this.eventBridge === undefined ? {} : { eventBridge: this.eventBridge }),
      ...(graphDispatch === undefined ? {} : { graphDispatch }),
      ...(this.graphWorkerChannel === undefined
        ? {}
        : { graphWorkerChannel: this.graphWorkerChannel }),
      ...(this.graphWorkerToolConfig === undefined
        ? {}
        : { graphWorkerToolConfig: this.graphWorkerToolConfig }),
      processTimeoutMs: this.processTimeoutMs,
      sigkillGraceMs: this.sigkillGraceMs,
      onEvent: (event) => {
        this._handleJsonEvent(event, record);
      },
    });
  }

  /**
   * Handle a single parsed JSON event from the Pi CLI's JSON mode stdout.
   * Mutates the ProcessRecord's messages array in place.
   */
  private _handleJsonEvent(event: PiJsonEvent, record: ProcessRecord): void {
    handlePiJsonEvent(event, record, {
      log: this.log,
      eventBridge: this.eventBridge,
      activityHeartbeatIntervalMs: this.activityHeartbeatIntervalMs,
      completeTurn: (target) => this._completeTurn(target),
    });
  }

  /**
   * Pure transcript replay for retained sidecar events (recovery and
   * messages() rehydration). Never triggers completion, heartbeat or bridge
   * emissions, and validates the event shape before applying it.
   */
  private _replayTranscriptEvent(rawEvent: unknown, record: ProcessRecord): void {
    applyRecoveredTranscriptEvent(rawEvent, record, this.log);
  }

  private _applyReplayTranscriptEvent(
    rawEvent: unknown,
    messages: Message[],
    id: string,
  ): void {
    applyPiReplayTranscriptEvent(rawEvent, messages, id, this.log);
  }

  /**
   * Complete the session from the JSON event stream (turn_end) — resolves the
   * pending waiter, stops the idling child, and emits idle/status events once.
   */
  private _completeTurn(record: ProcessRecord): void {
    completePiTurn(record, {
      log: this.log,
      ...(this.eventBridge === undefined ? {} : { eventBridge: this.eventBridge }),
      sigkillGraceMs: this.sigkillGraceMs,
    });
  }
}
