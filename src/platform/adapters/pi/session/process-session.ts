import type { HostExecutionObservation } from "../../../../graph/host/outcome-host.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkerChannelGrant } from "../../../../graph/application/worker-channel.ts";
import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import { piWorkerToolAllowed, type PiWorkerToolConfig } from "../tools/worker-tools.ts";
import { childSessionFile } from "./child-session.ts";
import { readPiGraphObservation } from "../execution/graph-observation.ts";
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
 * MUST NOT import the pi host package (@earendil-works/pi-coding-agent) — the
 * JSON-stream vocabulary is consumed as types from ./event-bridge.ts, which imports
 * the host type-only.
 */

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSubLogger } from "../../../../logger.ts";
import type { Logger } from "../../../../logger.ts";
import type { ILogObj } from "../../../../logger.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import { resolveSpawnCommand } from "../../../system/spawn-command.ts";
import { PiSessionAdapter, hasInFlightToolPart } from "./session.ts";
import {
  getSidecarPath,
  scanOrphanedSessions,
  readSession,
  MAX_RETAINED_SIDECARS,
  writeSystemPrompt,
} from "./sidecar-persister.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../../types.ts";
import type {
  PiJsonEvent,
  PiProcessAgentConfig,
  ProcessRecord,
} from "./process-session-types.ts";
import { DEFAULT_AGENT_CONFIG } from "./process-session-types.ts";
export type { PiProcessAgentConfig } from "./process-session-types.ts";
import { buildProcessSystemPrompt } from "../../../../prompt/process-system-prompt.ts";
import { createRecoveredProcessRecord, replayRecoveredSessionEvents } from "./sidecar-recovery.ts";
import { launchPiProcess } from "./process-runner.ts";
import { ACTIVITY_HEARTBEAT_INTERVAL_MS, handlePiJsonEvent } from "./process-events.ts";
import {
  buildContinuationPrompt,
  buildPromptText,
  buildSpawnArgs,
  cleanupTempDir,
  extractLastAssistantText,
  isFinalTurn,
  resolvePiBinary,
  unrefHandle,
} from "./process-session-helpers.ts";
export { buildSpawnArgs };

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

  /**
   * @param agentConfigs - Optional pre-configured agent configs keyed by agent name.
   * @param sessionDir   - Optional session directory override (passed to PiSessionAdapter).
   */
  private readonly maxRetainedProcessRecords: number;

  constructor(
    agentConfigs?: Map<string, PiProcessAgentConfig>,
    sessionDir?: string,
    options?: { activityHeartbeatIntervalMs?: number; maxRetainedProcessRecords?: number },
  ) {
    this.log = createSubLogger("pi-process-session");
    this.piSession = new PiSessionAdapter(sessionDir);
    // Liveness activity-heartbeat throttle — injectable so tests can force
    // per-event emission (interval 0) or exercise the default cadence.
    this.activityHeartbeatIntervalMs =
      options?.activityHeartbeatIntervalMs ?? ACTIVITY_HEARTBEAT_INTERVAL_MS;
    this.maxRetainedProcessRecords =
      options?.maxRetainedProcessRecords ?? MAX_RETAINED_PROCESS_RECORDS;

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
   * Each orphaned session's sidecar JSONL file is read and its events
   * replayed through _handleJsonEvent() to reconstruct the Message[].
   * The recovered ProcessRecord has `proc: null` and `exitCode: 0`.
   *
   * This method should be called during startup/recovery, before any
   * new sessions are created.
   *
   * @returns The number of orphaned sessions recovered.
   */
  async recoverOrphanedSessions(): Promise<number> {
    const orphanedIds = scanOrphanedSessions();
    let recovered = 0;

    for (const id of orphanedIds) {
      // Skip sessions already in memory.
      if (this.processes.has(id)) continue;

      const events = await readSession(id);
      if (!events || events.length === 0) continue;

      const record = createRecoveredProcessRecord(id);

      // Replay events through the handler to reconstruct messages.
      replayRecoveredSessionEvents(record, events, {
        handleEvent: (event, target) => this._handleJsonEvent(event, target),
        onEventError: () => {
          this.log.debug("Recovery — failed to replay event for session", { id });
        },
      });

      this.processes.set(id, record);
      this.pruneProcessRecords(id);
      recovered++;
      this.log.debug("Recovered orphaned Pi session", { id, messageCount: record.messages.length });
    }

    return recovered;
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
      proc: null,
      messages: [],
      exitCode: null,
      stderr: "",
      agentConfig: config ?? { ...DEFAULT_AGENT_CONFIG },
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
      record.exitCode = 1;
      record.exited = true;
      record.proc = null;
      record.resolve = null;
      record.reject = null;

      // Emit a session.error so dispatchManager transitions to error state
      // immediately instead of waiting for the watchdog timeout.
      if (this.eventBridge) {
        void this.eventBridge.emit({
          type: "session.error",
          rawType: "process.spawn_error",
          properties: { sessionID: id, error: msg },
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
      if (p && !p.killed) {
        this.log.debug("promptSync() — abort signal received, killing process", { id });
        p.kill("SIGTERM");
        const sigkillHandle = setTimeout(() => {
          try {
            if (p && !p.killed) {
              p.kill("SIGKILL");
            }
          } catch {
            // Best-effort SIGKILL after timeout.
          }
        }, 5000);
        unrefHandle(sigkillHandle);
      }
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
      await this._spawnProcess(id, model, tools, promptText, record, options.agent, sysPrompt);

      // Await completion via the stored resolver promise.
      const result = await completion;

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("promptSync() — failed", { id, error: msg });
      record.exitCode = 1;
      record.exited = true;
      record.proc = null;
      record.resolve = null;
      record.reject = null;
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

    // If the record has a sidecar path and no in-memory messages,
    // attempt to read from the sidecar (recovery path).
    if (record.messages.length === 0 && record.sidecarPath) {
      const sidecarEvents = await readSession(id);
      if (sidecarEvents && sidecarEvents.length > 0) {
        for (const event of sidecarEvents) {
          this._handleJsonEvent(event as PiJsonEvent, record);
        }
      }
    }

    const msgs = [...record.messages];
    if (options?.limit && options.limit > 0) {
      return msgs.slice(-options.limit);
    }
    return msgs;
  }

  // ── status() ────────────────────────────────────────────────────────────

  /**
   * Get the session's current status.
   *
   * - For process-managed sessions: checks proc.exitCode.
   *   null = busy (process still running), non-null = idle.
   * - For unknown sessions: delegates to PiSessionAdapter.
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
    const last = record.messages[record.messages.length - 1];
    if (last?.info.error || last?.info.finish === "error" || last?.info.finish === "aborted") {
      return { kind: "failed", reason: "Pi reported an unsuccessful terminal response" };
    }
    if (isFinalTurn(record.messages)) return { kind: "completed" };
    if (record.exited) return { kind: "failed", reason: "Pi process exited without a successful final response" };
    return record.proc ? { kind: "running" } : { kind: "unknown", reason: "A retained Pi transcript does not prove the process has ended" };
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
   * Sends SIGTERM to the child process, with a 5-second fallback to
   * SIGKILL if the process does not terminate gracefully.
   */
  async abort(id: string): Promise<boolean> {
    const record = this.processes.get(id);
    if (!record) {
      this.log.debug("abort() — session not found", { id });
      return false;
    }

    const proc = record.proc;
    if (!proc || proc.killed) {
      this.log.debug("abort() — no running process to abort", { id });
      return false;
    }

    try {
      proc.kill("SIGTERM");

      // 5-second SIGKILL fallback.
      const sigkillHandle = setTimeout(() => {
        try {
          if (proc && !proc.killed) {
            proc.kill("SIGKILL");
            this.log.debug("abort() — sent SIGKILL after fallback", { id });
          }
        } catch {
          // Best-effort: process may have already exited.
        }
      }, 5000);
      unrefHandle(sigkillHandle);

      this.log.debug("abort() — sent SIGTERM", { id });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("abort() — failed", { id, error: msg });
      return false;
    }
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
   * Reopen a session for continuation by reading its accumulated
   * messages, constructing a context-inclusive prompt that includes
   * the prior conversation, and spawning a fresh process.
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
      try {
        record.proc.kill("SIGTERM");
      } catch {
        // Process may already be exiting.
      }
      record.proc = null;
    }

    // Build the continuation prompt: prior context + separator + new prompt.
    const continuationPrompt = buildContinuationPrompt(record.messages, newPrompt);

    const model = record.agentConfig.model;
    const tools = record.agentConfig.tools;
    const sysPrompt = record.agentConfig.systemPrompt;

    // Reset state for the new process.
    record.exitCode = null;
    record.exited = false;
    record.stderr = "";

    try {
      await this._spawnProcess(id, model, tools, continuationPrompt, record);
      return id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error("reopenForContinuation() — spawn failed", {
        id,
        error: msg,
      });
      record.exitCode = 1;
      record.exited = true;
      record.proc = null;
      record.resolve = null;
      record.reject = null;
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
   * process, and set up stdout/stderr/data/exit handlers.
   *
   * The spawned process uses:
   *   pi --mode json -p --no-session --model <model> --tools <tools>
   *      --append-system-prompt <tmpfile> "Task: <prompt>"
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
    // Set up the sidecar path before spawning.
    record.sidecarPath = getSidecarPath(id);
    record.exitCode = null;
    record.exited = false;
    record.idleEmitted = false;

    // Create a temp directory for this session's artifacts.
    const tmpDir = mkdtempSync(join(tmpdir(), `pi-process-${id.slice(0, 8)}-`));
    const sysPromptPath = join(tmpDir, "system-prompt.txt");

    // Write the effective system prompt to the temp file (delivered via
    // --append-system-prompt). Falls back to the record's config when no
    // explicit prompt is passed (e.g. reopenForContinuation).
    // If there is no system prompt, an empty file is written.
    const graphDispatch = this.graphDispatch.getStore();
    const workerTools = graphDispatch && this.graphWorkerToolConfig?.(graphDispatch.request, tools);
    const effectivePrompt = buildProcessSystemPrompt({
      agentConfig: record.agentConfig,
      agentId,
      systemPrompt,
      graphWorkerActive: graphDispatch !== undefined,
      graphDispatchAgent: graphDispatch?.request?.agent,
      workerTools,
      workerToolAllowed: workerTools ? (name) => piWorkerToolAllowed(name, workerTools) : undefined,
      log: this.log,
    });
    await writeFile(sysPromptPath, effectivePrompt, "utf-8");

    // Persist the effective system prompt NEXT TO the transcript
    // (`.rolebox/pi-sessions/{id}.systemprompt.txt`) so a completed or
    // failed child's prompt can be inspected after the temp dir is cleaned
    // up on exit. Best-effort; pruned in lockstep with the sidecar by
    // pruneSidecars().
    void writeSystemPrompt(id, effectivePrompt).then((ok) => {
      if (ok === false) {
        this.log.warn("Failed to persist Pi session system prompt", { id });
      }
    });

    // Build CLI arguments (ordering locked by buildSpawnArgs + unit tests).
    const nativeSessionFile = await childSessionFile(process.cwd(), id);
    const args = buildSpawnArgs(model, workerTools ? [...workerTools.baseline] : tools, sysPromptPath, promptText, undefined, nativeSessionFile);

    this.log.debug("Spawning Pi process", { id, model, toolCount: tools.length, agent: agentId });

    // Seed the child process with its own agent identity so that its dispatch
    // tool (which sees an empty `context.agent` on Pi) can resolve *its* direct
    // children for nested dispatch. Read back in pi-extension.ts at startup.
    const childEnv = { ...process.env };
    if (agentId) {
      childEnv.ROLEBOX_ACTIVE_AGENT = agentId;
    }

    // How THIS system starts that binary. An npm-installed pi on Windows is a
    // `pi.cmd` batch shim, which CreateProcess cannot start at all, so the
    // resolved path goes through the shell the system descriptor names
    // (COMSPEC) with every argument quoted for it; every other system — and
    // every non-batch binary — keeps the direct `[executable, ...args]` vector.
    const command = resolveSpawnCommand(resolvePiBinary(), args);
    if (this.graphWorkerChannel && this.graphDispatch.getStore()) {
      const grant = this.graphWorkerChannel(id, agentId, workerTools);
      childEnv.ROLEBOX_GRAPH_WORKER_ENDPOINT = grant.endpoint;
      childEnv.ROLEBOX_GRAPH_WORKER_TOKEN = grant.token;
      if (grant.routeFile) childEnv.ROLEBOX_GRAPH_WORKER_ROUTE = grant.routeFile;
      if (workerTools) childEnv.ROLEBOX_GRAPH_WORKER_TOOLS = JSON.stringify(workerTools);
      // NO OS PROFILE IS APPLIED HERE. This path has no host sandbox service to
      // resolve the session's policy, so rolebox no longer wraps the child in a
      // boundary of its own: it spawns the resolved pi binary directly and the
      // child's boundary is whatever the host session gives that process. See
      // docs/graph-outcome-protocol.md, "Worker execution boundary".
    }

    await launchPiProcess({
      id,
      record,
      command,
      env: childEnv,
      tmpDir,
      sysPromptPath,
      log: this.log,
      eventBridgeOf: () => this.eventBridge,
      onEvent: (event) => this._handleJsonEvent(event, record),
    });
  }

  /** @internal Kept as a test probe; delegates to the shared extractor. */
  private _extractLastAssistantText(messages: Message[]): string {
    return extractLastAssistantText(messages);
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
   * Complete the session from the JSON event stream (turn_end).
   *
   * A live pi 0.81.1 `--mode json -p` child does not exit after the turn
   * finishes (verified empirically: after turn_end/agent_settled the
   * process idles indefinitely), so completion here mirrors what the
   * process exit handler used to do exclusively:
   *
   *   1. Resolve the pending promptSync wait with the accumulated last
   *      assistant text.
   *   2. SIGTERM the still-running child so the record is not left
   *      "busy" until the 600s timeout.
   *   3. Emit session.idle so completion evaluation runs while the
   *      messages are still on the record (the exit handler's own idle
   *      emission is suppressed via record.idleEmitted).
   *
   * Idempotent per record — safe if both turn_end and process exit fire.
   */
  private _completeTurn(record: ProcessRecord): void {
    if (record.idleEmitted) return;
    record.idleEmitted = true;

    const id = record.id;

    // 1. Resolve the pending promptSync/prompt wait.
    if (record.resolve) {
      const lastAssistantText = extractLastAssistantText(record.messages);
      this.log.debug("Completing turn from event stream", {
        id,
        textLength: lastAssistantText.length,
      });
      record.resolve({
        parts: [{ type: "text", text: lastAssistantText }],
      });
      record.resolve = null;
      record.reject = null;
    }

    // 2. Terminate the child that would otherwise idle until the timeout.
    const proc = record.proc;
    if (proc && !proc.killed && record.exitCode === null) {
      proc.kill("SIGTERM");
    }

    // The turn is terminal from the adapter's perspective: mark the record
    // non-busy NOW so status() reports idle immediately at idle-event time.
    // The exit handler overwrites this with the child's real exit code once
    // the SIGTERM above lands.

    // The turn is terminal from the adapter's perspective: mark the record
    // non-busy NOW so status() reports idle immediately at idle-event time.
    // The exit handler overwrites this with the child's real exit code once
    // the SIGTERM above lands.
    record.exitCode = 0;

    // 3. Emit session.idle so completion evaluation triggers immediately.
    if (this.eventBridge) {
      void this.eventBridge.emit({
        type: "session.idle",
        rawType: "pi.turn_end",
        properties: { sessionID: id },
      }).catch((err: unknown) => {
        this.log.debug("Failed to emit session.idle for turn_end", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      // 3b. Emit session.status idle so the dispatch status pipeline
      // (pi-extension.ts bridge → dispatchManager.handleSessionStatus)
      // observes the turn-level idle transition too. Additive — the
      // canonical session.idle emission above is unchanged.
      void this.eventBridge.emit({
        type: "session.status",
        rawType: "pi.turn_end",
        properties: { sessionID: id, status: "idle" },
      }).catch((err: unknown) => {
        this.log.debug("Failed to emit session.status for turn_end", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

    }
