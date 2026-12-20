/**
 * TUI live event streaming bridge.
 *
 * Provides an in-memory event buffer that the render cycle reads in addition
 * to the polled snapshot — enabling sub-250ms UI updates without waiting for
 * the 1-second disk poll.
 *
 * Four event sources are merged:
 *   1. Opencode host events via `api.event.on()`
 *   2. Fast-poll (250ms) of dispatch-*.json files for rolebox task transitions
 *   3. Fast-poll (250ms) of fnstate-*.json files for rolebox function transitions
 *   4. Fast-poll (250ms) of graph-events-*.ndjson files for rolebox graph-engine
 *      transitions, read with a monotonic per-file line-offset delta so each
 *      appended line surfaces exactly one event.
 *
 * Attention notifications are dispatched for error/timeout events.
 *
 * @module
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  tryReadJson,
  listStateFiles,
  listNDJSONFiles,
} from "../platform/state/reader-utils.ts";
import { parseDispatchFile, parseFunctionStateFile } from "../platform/state/validation.ts";
import { parseGraphEventLine } from "../platform/state/graph.ts";
import type { GraphEvent } from "../platform/state/types.ts";
import { createLogger } from "../log/index.ts";
import { stateDirFor } from "../utils/state-paths.ts";

/**
 * Minimal structural view of the host TUI API fields this bridge uses.
 *
 * Kept local so the TUI module has no runtime or type dependency on a
 * version-specific host plugin package. The OpenCode v2 adapter feeds events
 * through `event.on` in the canonical `{ type, properties }` shape.
 */
export interface TuiEventBridgeEvent {
  type: string;
  properties: {
    sessionID?: string;
    status?: { type: string } | null;
    error?: unknown;
  };
}

export interface TuiEventBridgeAttentionOptions {
  title: string;
  message: string;
  notification: { when: string };
  sound: { name: string };
}

export interface TuiEventBridgeApi {
  attention?: {
    notify(options: TuiEventBridgeAttentionOptions): unknown;
  };
  tuiConfig?: {
    attention?: { enabled?: boolean };
  };
  event: {
    on(type: string, handler: (event: TuiEventBridgeEvent) => void): () => void | void;
  };
  lifecycle: {
    signal: AbortSignal;
    onDispose(callback: () => void): unknown;
  };
}

// ── Diagnostics ────────────────────────────────────────────────────────────

/**
 * The TUI bridge's logging channel. What this module records is a DEGRADED
 * CAPABILITY — a notification that did not go out, a host subscription that is
 * not available — never user-visible output: the event buffer is the UI, and
 * this channel is the diagnostic beside it. The kernel gates the records
 * (console at "warn" and above by default) and writes its file and memory
 * destinations like every other channel.
 */
const log = createLogger("tui");

/** The reason a failed call states: the error's message, never a payload or a stack. */
function describeFailure(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : String(err);
}

// ── Event types ────────────────────────────────────────────────────────────

export interface DispatchStartEvent {
  type: "dispatch_start";
  ts: string;
  taskId: string;
  agent: string;
  description?: string;
  sessionId: string;
}

export interface DispatchEndEvent {
  type: "dispatch_end";
  ts: string;
  taskId: string;
  agent: string;
  status: "completed" | "cancelled";
}

export interface DispatchErrorEvent {
  type: "dispatch_error";
  ts: string;
  taskId: string;
  agent: string;
  error: string;
  status: "error" | "timeout";
}

export interface FunctionActivateEvent {
  type: "function_activate";
  ts: string;
  name: string;
  sessionId: string;
  phase: string;
}

export interface FunctionDeactivateEvent {
  type: "function_deactivate";
  ts: string;
  name: string;
  sessionId: string;
}

export interface SessionOpenEvent {
  type: "session_status";
  ts: string;
  sessionId: string;
  opencodeStatus: string;
}

export interface SessionErrorEvent {
  type: "session_error";
  ts: string;
  sessionId?: string;
  errorMessage?: string;
}

export interface GraphNodeStartEvent {
  type: "graph_node_start";
  graphId: string;
  nodeId: string;
  agent: string;
  /** Node lifecycle status — `node_dispatched` lines always carry `running`. */
  status: string;
  ts: string;
}

export interface GraphNodeEndEvent {
  type: "graph_node_end";
  graphId: string;
  nodeId: string;
  agent: string;
  status: string;
  signalType?: string;
  ts: string;
}

export interface GraphSignalEvent {
  type: "graph_signal";
  graphId: string;
  status: string;
  ts: string;
}

export type RoleboxEvent =
  | DispatchStartEvent
  | DispatchEndEvent
  | DispatchErrorEvent
  | FunctionActivateEvent
  | FunctionDeactivateEvent
  | SessionOpenEvent
  | SessionErrorEvent
  | GraphNodeStartEvent
  | GraphNodeEndEvent
  | GraphSignalEvent;

// ── Ring buffer ────────────────────────────────────────────────────────────

const DEFAULT_BUFFER_CAPACITY = 100;

/**
 * Lightweight ring buffer for rolebox events.
 *
 * Supports push, drain, and peek operations. The render cycle calls
 * `drain()` to consume new events since the last read.
 */
export class EventBuffer {
  private buffer: RoleboxEvent[] = [];
  private readonly capacity: number;

  constructor(capacity = DEFAULT_BUFFER_CAPACITY) {
    this.capacity = capacity;
  }

  /** Push one or more events into the buffer, evicting oldest if over capacity. */
  push(...events: RoleboxEvent[]): void {
    for (const evt of events) {
      if (this.buffer.length >= this.capacity) {
        this.buffer.shift();
      }
      this.buffer.push(evt);
    }
  }

  /** Return all buffered events and clear the buffer. */
  drain(): RoleboxEvent[] {
    const events = [...this.buffer];
    this.buffer = [];
    return events;
  }

  /** Peek at buffered events without clearing them. */
  peek(): readonly RoleboxEvent[] {
    return this.buffer;
  }

  /** Number of events currently in the buffer. */
  get size(): number {
    return this.buffer.length;
  }

  /** Clear all events. */
  clear(): void {
    this.buffer = [];
  }
}

/**
 * Map a parsed graph-event line onto the TUI {@link RoleboxEvent} vocabulary.
 *
 * - `node_dispatched` → `graph_node_start` (carrying `status: "running"`)
 * - `node_completed`  → `graph_node_end` (carrying `status` / `signalType`)
 * - `phase_change`    → `graph_signal`
 *
 * `budget_update` and any unknown event kinds have no TUI surface and are
 * skipped (null). Node events missing a `nodeId` are dropped.
 */
function toGraphEvent(record: GraphEvent): RoleboxEvent | null {
  const date = new Date(record.ts);
  if (Number.isNaN(date.getTime())) return null;
  const ts = date.toISOString();
  switch (record.event) {
    case "node_dispatched":
      if (record.nodeId === undefined) return null;
      return {
        type: "graph_node_start",
        graphId: record.graphId,
        nodeId: record.nodeId,
        agent: record.agent ?? "",
        // `node_dispatched` lines always carry status "running" (the deleted
        // legacy recorder's GraphEventRecorder.nodeDispatched wrote them).
        status: record.status ?? "running",
        ts,
      };
    case "node_completed":
      if (record.nodeId === undefined) return null;
      return {
        type: "graph_node_end",
        graphId: record.graphId,
        nodeId: record.nodeId,
        agent: record.agent ?? "",
        status: record.status ?? "completed",
        ...(record.signalType !== undefined ? { signalType: record.signalType } : {}),
        ts,
      };
    case "phase_change":
      return {
        type: "graph_signal",
        graphId: record.graphId,
        status: record.status ?? "",
        ts,
      };
    default:
      // budget_update and unknown event kinds — no TUI surface.
      return null;
  }
}

/**
 * Fold drained graph events into the live-signal maps the engine-graph
 * display reads between disk snapshots (the 1s snapshot lags the 250ms poll).
 *
 * Two maps are maintained, one per event scope, so unrelated vocabularies
 * never share a slot:
 *
 * - **graph-level** `graphId → status`: fed ONLY by `graph_signal` events,
 *   whose `status` is the engine phase (`idle` / `executing` / `complete`).
 *   Node events are deliberately excluded so `signalType` (`answer` /
 *   `revise_needed`) can never be conflated with engine phase.
 * - **node-scoped** `` `${graphId}::${nodeId}` → status ``: fed by
 *   `graph_node_start` (status `running`) and `graph_node_end` (its terminal
 *   `status` field).
 *
 * The fold mutates the caller-owned maps IN PLACE and returns them, avoiding a
 * full-map copy on every 250ms batch. `changed` says whether any stored value
 * actually changed so the caller can avoid publishing a no-op render update.
 * Total — never throws.
 */
export function foldGraphSignals(
  events: readonly RoleboxEvent[],
  graphSignals: Map<string, string>,
  nodeSignals: Map<string, string>,
): { graphSignals: Map<string, string>; nodeSignals: Map<string, string>; changed: boolean } {
  let changed = false;
  const setIfChanged = (map: Map<string, string>, key: string, status: string): void => {
    if (map.get(key) === status) return;
    map.set(key, status);
    changed = true;
  };
  for (const e of events) {
    switch (e.type) {
      case "graph_signal":
        if (e.status) setIfChanged(graphSignals, e.graphId, e.status);
        break;
      case "graph_node_start":
      case "graph_node_end":
        setIfChanged(nodeSignals, `${e.graphId}::${e.nodeId}`, e.status);
        break;
      default:
        break;
    }
  }
  return { graphSignals, nodeSignals, changed };
}

/**
 * Prune live graph/node signals against the current snapshot (plus any graph
 * events observed this tick, so a graph that just appeared is not dropped
 * before the snapshot catches up). Mutates the maps; returns whether anything
 * was removed.
 */
export function pruneGraphSignals(
  graphSignals: Map<string, string>,
  nodeSignals: Map<string, string>,
  keepGraphIds: ReadonlySet<string>,
  keepNodeKeys: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const graphId of graphSignals.keys()) {
    if (!keepGraphIds.has(graphId)) {
      graphSignals.delete(graphId);
      changed = true;
    }
  }
  for (const key of nodeSignals.keys()) {
    if (!keepNodeKeys.has(key)) {
      nodeSignals.delete(key);
      changed = true;
    }
  }
  return changed;
}

/**
 * Monotonic per-file line-offset delta reader over `graph-events-*.ndjson`.
 *
 * Each {@link poll} scans every `graph-events-*.ndjson` file in `stateDir` and
 * emits exactly one {@link RoleboxEvent} per newly-appended complete line. A
 * per-file character offset is advanced past the last complete line (one that
 * ends with `\n`); any trailing partial line is left unread and re-read on the
 * next poll until its terminating newline arrives, so a partial or corrupted
 * final line is never double-emitted. Independent of the snapshot-oriented
 * {@link readGraphEvents} (which returns the last N events regardless of read
 * position) — this reader is purely incremental.
 *
 * Never throws: a missing directory / unreadable file degrades to no events.
 */
/** One window read per poll step keeps memory bounded for large event logs. */
const READ_WINDOW_BYTES = 64 * 1024;

/** Bound on tracked graph-event files; oldest entries are evicted past this cap. */
const MAX_TRACKED_GRAPH_FILES = 64;

interface GraphFileCursor {
  /** Byte offset of the first byte after the last complete line consumed. */
  offset: number;
  /** File size observed on the previous poll (skip unchanged files). */
  size: number;
  mtimeMs: number;
  ino: number;
}

export class GraphEventPoll {
  private readonly stateDir: string;
  private readonly offsets = new Map<string, GraphFileCursor>();
  private bytesReadTotal = 0;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  /** Number of files currently tracked (pruned against the live file set). */
  get trackedFileCount(): number {
    return this.offsets.size;
  }

  /** Total bytes read from disk by this poller (diagnostic/test probe). */
  get totalBytesRead(): number {
    return this.bytesReadTotal;
  }

  /** Return new {@link RoleboxEvent}s since the last poll (empty on none). */
  poll(): RoleboxEvent[] {
    const events: RoleboxEvent[] = [];
    const paths = listNDJSONFiles(this.stateDir, "graph-events-");
    const present = new Set(paths);

    // Prune cursors for files that disappeared (GC/rotation).
    for (const trackedPath of this.offsets.keys()) {
      if (!present.has(trackedPath)) this.offsets.delete(trackedPath);
    }

    for (const path of paths) {
      let stat;
      try {
        stat = statSync(path);
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "ENOENT") {
          this.offsets.delete(path);
          continue;
        }
        log.debug("the graph-event file could not be read, so this poll skipped it", {
          path,
          reason: describeFailure(err),
        });
        continue;
      }

      const previous = this.offsets.get(path);
      if (
        previous !== undefined &&
        previous.size === stat.size &&
        previous.mtimeMs === stat.mtimeMs &&
        previous.ino === stat.ino
      ) {
        // Unchanged file: skip opening/reading it entirely.
        continue;
      }

      let offset = previous?.offset ?? 0;
      if (previous !== undefined && (stat.size < previous.offset || stat.ino !== previous.ino)) {
        // File truncated/replaced below the tracked offset — restart at byte 0.
        offset = 0;
      }

      let committed = offset;
      if (stat.size > offset) {
        let fd: number;
        try {
          fd = openSync(path, "r");
        } catch (err) {
          if (err instanceof Error && "code" in err && err.code === "ENOENT") {
            this.offsets.delete(path);
            continue;
          }
          log.debug("the graph-event file could not be opened, so this poll skipped it", {
            path,
            reason: describeFailure(err),
          });
          continue;
        }
        try {
          const window = Buffer.allocUnsafe(READ_WINDOW_BYTES);
          let position = offset;
          let leftover = Buffer.alloc(0);
          while (position < stat.size) {
            const toRead = Math.min(READ_WINDOW_BYTES, stat.size - position);
            let bytes: number;
            try {
              bytes = readSync(fd, window, 0, toRead, position);
            } catch (err) {
              log.debug("the graph-event file could not be read, so this poll skipped its tail", {
                path,
                reason: describeFailure(err),
              });
              break;
            }
            if (bytes <= 0) break;
            this.bytesReadTotal += bytes;
            const chunk = window.subarray(0, bytes);
            const chunkStart = position - leftover.length;
            const combined = leftover.length === 0 ? chunk : Buffer.concat([leftover, chunk]);
            position += bytes;
            const lastNewline = combined.lastIndexOf(0x0a);
            if (lastNewline === -1) {
              leftover = combined;
              continue;
            }
            const complete = combined.subarray(0, lastNewline + 1);
            committed = chunkStart + complete.length;
            consumeCompleteLines(complete, events);
            leftover = combined.subarray(lastNewline + 1);
          }
        } finally {
          closeSync(fd);
        }
      }

      this.offsets.delete(path);
      this.offsets.set(path, {
        offset: committed,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      });
      while (this.offsets.size > MAX_TRACKED_GRAPH_FILES) {
        const oldest = this.offsets.keys().next().value;
        if (oldest === undefined || oldest === path) break;
        this.offsets.delete(oldest);
      }
    }

    return events;
  }

  /** Forget all tracked offsets (e.g. on dispose). */
  reset(): void {
    this.offsets.clear();
  }
}

/** Parse complete newline-terminated lines from one decoded buffer window. */
function consumeCompleteLines(complete: Buffer, events: RoleboxEvent[]): void {
  for (const line of complete.toString("utf-8").split("\n")) {
    if (line.trim() === "") continue;
    const parsed = parseGraphEventLine(line);
    if (!parsed) continue; // corrupted complete line — skip, never re-emit
    const evt = toGraphEvent(parsed);
    if (evt) events.push(evt);
  }
}

// ── Polling state (delta detection) ────────────────────────────────────────

interface TaskState {
  status: string;
  agent: string;
  description?: string;
  sessionId: string;
}

interface FunctionState {
  phase: string;
}

// ── Event bridge ───────────────────────────────────────────────────────────

export interface EventBridge {
  /** The event buffer — read by the render cycle. */
  buffer: EventBuffer;

  /** Stop polling and cleanup subscriptions. */
  dispose: () => void;

  /** Whether attention notifications are enabled (reads from api.attention). */
  attentionEnabled: boolean;
}

/**
 * Create the event bridge for the TUI plugin.
 *
 * Must be called from within the TUI plugin setup function where `api` is
 * available. Returns an EventBridge with the event buffer and dispose handle.
 */
export function createEventBridge(
  api: TuiEventBridgeApi,
  workspaceDir: string,
): EventBridge {
  const buffer = new EventBuffer();
  const stateDir = stateDirFor(workspaceDir);
  const graphEventsPoll = new GraphEventPoll(stateDir);
  const FAST_POLL_MS = 250;
  const ATTENTION_THROTTLE_MS = 1_000;
  const notifyAttention = api.attention?.notify;
  const attentionEnabled =
    typeof notifyAttention === "function" &&
    api.tuiConfig?.attention?.enabled !== false;

  // ── Delta tracking ──
  const knownTasks = new Map<string, TaskState>();
  const knownFunctions = new Map<string, FunctionState>();
  const lastErrorNotify = new Map<string, number>(); // agent → last notification time

  let polling = true;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  // ── Helper: read state files without importing the full monitor reader ──

  function readDispatchEvents(): RoleboxEvent[] {
    const events: RoleboxEvent[] = [];
    const seenTasks = new Set<string>();
    let scanComplete = true;
    try {
      for (const dispatchPath of listStateFiles(stateDir, "dispatch-")) {
        const raw = tryReadJson(dispatchPath);
        if (raw === null) {
          scanComplete = false;
          continue;
        }
        const file = parseDispatchFile(raw);
        if (file === null) {
          scanComplete = false;
          log.warn("a dispatch state file was ignored because it has no tasks array", {
            path: dispatchPath,
          });
          continue;
        }
        if (file.rejectedTasks > 0) {
          log.warn("malformed dispatch task rows were skipped", {
            path: dispatchPath,
            rejected: file.rejectedTasks,
          });
        }

        for (const st of file.tasks) {
          seenTasks.add(st.id);
          const sessionId = st.sessionId ?? "";
          const prev = knownTasks.get(st.id);
          const now: TaskState = {
            status: st.status,
            agent: st.agent,
            description: st.description,
            sessionId,
          };

          if (!prev) {
            // New task appeared
            knownTasks.set(st.id, now);
            const ts = st.startedAt || new Date().toISOString();
            if (st.status === "running" || st.status === "pending") {
              events.push({
                type: "dispatch_start",
                ts,
                taskId: st.id,
                agent: st.agent,
                description: st.description,
                sessionId,
              });
            }
            // If it already terminal, emit error immediately
            if (st.status === "error" || st.status === "timeout") {
              events.push({
                type: "dispatch_error",
                ts: st.completedAt || ts,
                taskId: st.id,
                agent: st.agent,
                error: st.error ?? st.status,
                status: st.status,
              });
            }
          } else if (prev.status !== st.status) {
            // Status transition
            knownTasks.set(st.id, now);

            if (st.status === "running" && prev.status === "pending") {
              events.push({
                type: "dispatch_start",
                ts: st.startedAt || new Date().toISOString(),
                taskId: st.id,
                agent: st.agent,
                description: st.description,
                sessionId,
              });
            } else if (st.status === "completed" || st.status === "cancelled") {
              events.push({
                type: "dispatch_end",
                ts: st.completedAt || new Date().toISOString(),
                taskId: st.id,
                agent: st.agent,
                status: st.status,
              });
            } else if (st.status === "error" || st.status === "timeout") {
              events.push({
                type: "dispatch_error",
                ts: st.completedAt || new Date().toISOString(),
                taskId: st.id,
                agent: st.agent,
                error: st.error ?? st.status,
                status: st.status,
              });
            }
          }
        }
      }
      if (scanComplete) {
        for (const id of knownTasks.keys()) {
          if (!seenTasks.has(id)) knownTasks.delete(id);
        }
      }
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
        log.warn("dispatch state polling failed; this tick skipped task transitions", {
          reason: describeFailure(err),
        });
      }
    }
    return events;
  }

  function readFunctionEvents(): RoleboxEvent[] {
    const events: RoleboxEvent[] = [];
    const seenFunctions = new Set<string>();
    let scanComplete = true;
    try {
      for (const fnstatePath of listStateFiles(stateDir, "fnstate-")) {
        const raw = tryReadJson(fnstatePath);
        if (raw === null) {
          scanComplete = false;
          continue;
        }
        const file = parseFunctionStateFile(raw);
        if (file === null) {
          scanComplete = false;
          log.warn("a function state file was ignored because it has no sessions array", {
            path: fnstatePath,
          });
          continue;
        }
        if (file.rejectedSessions > 0 || file.rejectedFunctions > 0) {
          log.warn("malformed function state rows were skipped", {
            path: fnstatePath,
            rejectedSessions: file.rejectedSessions,
            rejectedFunctions: file.rejectedFunctions,
          });
        }

        for (const session of file.sessions) {
          for (const fn of session.fns) {
            const key = `${session.sessionId}\u0000${fn.name}`;
            seenFunctions.add(key);
            const prev = knownFunctions.get(key);
            const now: FunctionState = { phase: fn.state.phase };

            if (!prev) {
              knownFunctions.set(key, now);
              if (fn.state.phase !== "complete") {
                events.push({
                  type: "function_activate",
                  ts: new Date().toISOString(),
                  name: fn.name,
                  sessionId: session.sessionId,
                  phase: fn.state.phase,
                });
              }
            } else if (prev.phase !== fn.state.phase) {
              knownFunctions.set(key, now);
              if (fn.state.phase === "complete") {
                events.push({
                  type: "function_deactivate",
                  ts: new Date().toISOString(),
                  name: fn.name,
                  sessionId: session.sessionId,
                });
              } else if (prev.phase === "complete") {
                // Reactivation
                events.push({
                  type: "function_activate",
                  ts: new Date().toISOString(),
                  name: fn.name,
                  sessionId: session.sessionId,
                  phase: fn.state.phase,
                });
              }
            }
          }
        }
      }
      if (scanComplete) {
        for (const key of knownFunctions.keys()) {
          if (!seenFunctions.has(key)) knownFunctions.delete(key);
        }
      }
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
        log.warn("function state polling failed; this tick skipped function transitions", {
          reason: describeFailure(err),
        });
      }
    }
    return events;
  }

  // ── Attention notification ──

  function shouldThrottleNotification(agent: string): boolean {
    const last = lastErrorNotify.get(agent);
    const now = Date.now();
    if (last && now - last < ATTENTION_THROTTLE_MS) return true;
    lastErrorNotify.set(agent, now);
    return false;
  }

  async function handleErrorEvent(evt: DispatchErrorEvent): Promise<void> {
    if (!attentionEnabled || typeof notifyAttention !== "function") return;
    if (shouldThrottleNotification(evt.agent)) return;
    try {
      await notifyAttention.call(api.attention, {
        title: `Task ${evt.status}: ${evt.agent}`,
        message: evt.error.length > 120 ? evt.error.slice(0, 120) + "\u2026" : evt.error,
        notification: { when: "always" },
        sound: { name: "error" },
      });
    } catch (err) {
      // The TUI may not support attention notifications in headless mode. The
      // failed dispatch itself is already in the event buffer; this records that
      // nobody was notified of it.
      log.warn("the attention notification call failed, so the operator was not notified of this dispatch failure", {
        capability: "attention.notify",
        agent: evt.agent,
        taskId: evt.taskId,
        status: evt.status,
        reason: describeFailure(err),
      });
    }
  }

  // ── Poll tick ──

  function tick(emit = true): void {
    if (!polling) return;

    const dispatchEvents = readDispatchEvents();
    const functionEvents = readFunctionEvents();
    const graphEvents = graphEventsPoll.poll();
    if (!emit) return;
    const allEvents = [...dispatchEvents, ...functionEvents, ...graphEvents];

    if (allEvents.length === 0) return;

    buffer.push(...allEvents);

    // Fire attention notifications for error/timeout events
    for (const evt of allEvents) {
      if (evt.type === "dispatch_error") {
        void handleErrorEvent(evt).catch(err => {
          log.warn("a dispatch error event could not be processed", {
            taskId: evt.taskId,
            reason: describeFailure(err),
          });
        });
      }
    }
  }

  // ── Opencode event subscriptions ──

  const opencodeCleanups: Array<() => void> = [];

  try {
    // Subscribe to session status changes (session started, error, idle)
    const unsubStatus = api.event.on("session.status", (event) => {
      buffer.push({
        type: "session_status",
        ts: new Date().toISOString(),
        sessionId: event.properties.sessionID ?? "",
        opencodeStatus: event.properties.status?.type ?? "unknown",
      });
    });
    if (typeof unsubStatus === "function") opencodeCleanups.push(unsubStatus);
  } catch (err) {
    // An api.event subscription is not available in every environment; the
    // bridge keeps polling, but live status updates are off.
    log.warn("the TUI could not subscribe to session.status events, so live status updates are off", {
      capability: "event.on(session.status)",
      reason: describeFailure(err),
    });
  }

  try {
    const unsubError = api.event.on("session.error", (event) => {
      buffer.push({
        type: "session_error",
        ts: new Date().toISOString(),
        sessionId: event.properties.sessionID,
        errorMessage: event.properties.error
          ? typeof event.properties.error === "object" && event.properties.error !== null &&
              "type" in event.properties.error
            ? (event.properties.error as { type: string }).type
            : "unknown"
          : undefined,
      });
    });
    if (typeof unsubError === "function") opencodeCleanups.push(unsubError);
  } catch (err) {
    // As above: the bridge keeps polling, but live error events are off.
    log.warn("the TUI could not subscribe to session.error events, so live error events are off", {
      capability: "event.on(session.error)",
      reason: describeFailure(err),
    });
  }

  // ── Start fast-poll ──

  // Prime the delta baseline even when the directory is absent: historical
  // state must never turn into a burst of live events or notifications.
  tick(false);
  pollTimer = setInterval(() => tick(), FAST_POLL_MS);

  // ── Cleanup ──

  let disposed = false;
  let lifecycleRegistered = false;
  let abortFallback: (() => void) | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    polling = false;
    if (abortFallback !== undefined) {
      api.lifecycle.signal.removeEventListener("abort", abortFallback);
      abortFallback = undefined;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const cleanup of opencodeCleanups.splice(0)) {
      try {
        cleanup();
      } catch (err) {
        log.warn("an event subscription cleanup failed during TUI dispose", {
          reason: describeFailure(err),
        });
      }
    }
    buffer.clear();
    knownTasks.clear();
    knownFunctions.clear();
    graphEventsPoll.reset();
    lastErrorNotify.clear();
  };

  // ONE lifecycle registration: the host disposer is authoritative. The abort
  // signal is only a fallback for hosts that expose no disposer, so a normal
  // shutdown never invokes the cleanup twice.
  try {
    api.lifecycle.onDispose(dispose);
    lifecycleRegistered = true;
  } catch (err) {
    log.warn("the TUI lifecycle disposer could not be registered", {
      reason: describeFailure(err),
    });
  }
  if (!lifecycleRegistered) {
    try {
      abortFallback = dispose;
      api.lifecycle.signal.addEventListener("abort", abortFallback, { once: true });
    } catch (err) {
      log.warn("the TUI lifecycle abort fallback could not be registered; call dispose() manually", {
        reason: describeFailure(err),
      });
    }
  }

  return {
    buffer,
    dispose,
    attentionEnabled,
  };
}
