/**
 * Dispatch domain types and lifecycle contract.
 *
 * ── Task status state machine ─────────────────────────────────────────
 *
 *   pending ──► running ──► completed | error | cancelled | timeout
 *      │           │
 *      │           ├──► awaiting_approval (non-terminal HITL pause)
 *      │           │         │
 *      │           │         ├──► completed  (approveTask)
 *      │           │         ├──► error      (rejectTask)
 *      │           │         └──► cancelled  (cancelTask)
 *      │           │
 *      │           └──► cancelled (background cancel) / error (fetch-failure escalation)
 *      ├──► error     (launch failure before a session was established)
 *      └──► cancelled (cancelled before running)
 *
 *   completed | error | timeout ──► running (reopenForContinuation)
 *
 * `awaiting_approval` is deliberately NOT terminal: `completedAt` stays
 * cleared, the watchdog is released for the pause, and terminal listeners do
 * not fire until approve/reject/cancel resolves the pause. Sync-mode tasks run
 * through the same pending → running → terminal transitions but are removed
 * from the manager's task map by the sync executor when the call settles.
 */

/**
 * Lifecycle status of a dispatched sub-agent task.
 * See the module-level state machine contract above.
 */
export type DispatchTaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "awaiting_approval"
  | "error"
  | "cancelled"
  | "timeout";

// ── Task records & result references ───────────────────────────────────

/**
 * Runtime progress snapshot for an in-flight task.
 * Tracks recency of activity and cumulative tool usage.
 */
export interface TaskProgress {
  /** Date/time of the most recent status update or heartbeat */
  lastUpdate: Date;
  /** Tool calls observed in the current run's transcript (refreshed from
   *  fetched session messages during evaluation, events, sampling, and
   *  materialization; reset when a task is reopened for continuation). */
  toolCalls: number;
}

/**
 * Reference to materialized (persisted) task output.
 * Carries path + metadata so readers can decide whether to fetch the
 * sidecar without loading the full text into memory.
 */
export interface MaterializedResultRef {
  /** Absolute path to state/results/{taskId}.txt sidecar file */
  sidecarPath: string;
  /** Total character count of the materialized full text */
  totalChars: number;
  /** Whether the output contained a ```result fence */
  hadFence: boolean;
  /** Set when materialization failed (timeout/SDK error); sidecar may be empty */
  fetchError?: string;
  /** Epoch ms timestamp of when materialization completed */
  materializedAt: number;
}

/**
 * Full state record for a dispatched task.
 * Created when a parent agent dispatches a sub-agent and updated throughout
 * the lifecycle by the dispatch manager and its event-driven completion
 * pipeline.
 */
export interface DispatchTask {
  /** Unique identifier for this task instance */
  id: string;
  /** The session ID where this sub-agent runs (empty before session creation) */
  sessionId: string;
  /** Session ID of the parent agent that dispatched this task */
  parentSessionId: string;
  /** Nesting depth: 0 for direct dispatch, 1 for sub-sub-agent, etc. */
  depth: number;
  /** Current lifecycle status (see the module-level state machine contract) */
  status: DispatchTaskStatus;
  /** Sub-agent name (matches the resolved sub-agent ID) */
  agent: string;
  /** Prompt text sent to the sub-agent */
  prompt: string;
  /** Optional human-readable description of the task's purpose */
  description?: string;
  /** Date/time the task was created */
  startedAt: Date;
  /** Date/time the task reached a terminal state (completed, error, cancelled,
   *  timeout); cleared when a non-terminal transition (including reopen) runs. */
  completedAt?: Date;
  /** Error message when status is "error" (or timeout/cancel detail) */
  error?: string;
  /** Runtime progress metrics */
  progress: TaskProgress;
  /** Task ID this continues from (set on re-prompt continuation) */
  continuationOf?: string;
  /** Message count at continuation time — used as lower bound for output detection */
  messageCountAtStart?: number;
  /** Per-task timeout in ms. Overrides background default. Set from DispatchInput.timeout_ms. */
  timeoutMs?: number;
  /** Agent ID of the parent session that dispatched this task */
  parentAgent?: string;
  /** Graph runs own their aggregate notification; internal launch option. */
  suppressCompletionNotification?: boolean;
  /** Execution mode: "background" (async, default) or "sync" (blocks caller). */
  mode?: "background" | "sync";
  /** Reference to materialized output once the task completes.
   *  Populated by the completion/harvest pipeline after `result` signal
   *  is emitted. Absent until then. */
  result?: MaterializedResultRef;
  /** Priority hint: lower number = higher priority (default 0). Stored as
   *  task metadata; no concurrency queue currently schedules on this value. */
  priority: number;
  /**
   * The terminating signal observed for this task's completion (e.g.
   * `revise_needed`, `escalate`, `answer`) as recorded in the function runtime
   * signal ledger, defaulting to the synthetic answer signal when the
   * sub-agent never called `signal()`.
   *
   * Populated by the completion evaluator (and host adapters) when a task
   * finishes normally; cleared on continuation. Absent on error/timeout/cancelled
   * paths.
   *
   * This is the dispatch-level runtime record of the outcome; it is not
   * serialized to the state file, so restart-recovered tasks do not carry it.
   */
  terminatingSignal?: { type: string; payload: unknown };
}

// ── Dispatch inputs & results ──────────────────────────────────────────

/**
 * Input parameters for the dispatch tool (task() call).
 * Maps directly to the tool's argument schema.
 */
export interface DispatchInput {
  /** Sub-agent identifier to dispatch to */
  subagent: string;
  /** Prompt text for the sub-agent to execute */
  prompt: string;
  /** Whether to run asynchronously in the background */
  run_in_background: boolean;
  /** Optional description surfaced in the UI or logs */
  description?: string;
  /** Optional session ID to reuse (creates a new session if omitted) */
  session_id?: string;
  /** Optional per-task timeout in milliseconds (overrides background default). Only applies to background tasks. */
  timeout_ms?: number;
  /** Timeout for the prompt phase of sync dispatch. Overrides syncPromptTimeoutMs config. */
  sync_timeout_ms?: number;
  /** When true, the dispatched session is created without parentID — it does NOT inherit the parent session's conversation history. Used by the loop system to ensure each round starts fresh. */
  noParentInherit?: boolean;
  /** Internal graph dispatch option, not exposed by the dispatch tool. */
  suppressCompletionNotification?: boolean;
  /** Priority hint: lower number = higher priority (default 0). Stored as
   *  task metadata; no concurrency queue currently schedules on this value. */
  priority?: number;
}

/**
 * Result returned by the dispatch tool after submitting a task.
 * Provides the caller with a handle for tracking progress.
 */
export interface DispatchResult {
  /** Task ID assigned by the dispatch manager */
  task_id: string;
  /** Session ID where the sub-agent is running */
  session_id: string;
  /** Final output text if the task completed synchronously */
  output?: string;
  /** Final or current task lifecycle status */
  status: DispatchTaskStatus;
}

/**
 * Configurable limits and intervals for the dispatch manager.
 * Re-exported from config.ts for backward compatibility.
 */
export type { DispatchManagerConfig } from "./config.ts";

// ── Notifications ──────────────────────────────────────────────────────

/**
 * Payload for task lifecycle notifications emitted to the parent agent.
 * Sent when a background task completes or fails.
 */
export interface NotificationPayload {
  /** Task ID that triggered this notification */
  taskId: string;
  /** Optional description from the original dispatch call */
  description?: string;
  /** Human-readable duration string (e.g., "2.3s", "1m 5s") */
  duration: string;
  /** Final task status */
  status: DispatchTaskStatus;
  /** Number of remaining in-flight (running) background tasks */
  remainingTasks: number;
  /** Truncated result text included in the final (remainingTasks=0) notification */
  resultText?: string;
}

// ── Dispatch event-tracking types ──────────────────────────────────────

/**
 * Signal emitted by the pure completion detector.
 *
 * `stabilizing` is only produced by the legacy stability-gated mode
 * (`skipStabilityGating` false); the event-driven evaluator calls the detector
 * with stability gating skipped, so its narrowed overload cannot emit it.
 */
export type CompletionSignal =
  | { type: "completed" }
  | { type: "error"; message: string }
  | { type: "not_ready" }
  | { type: "stabilizing" };

/** Structured message data for completion detection */
export interface SessionMessageSnapshot {
  info: { role: string; id: string; finish?: string; error?: unknown };
  parts: Array<{ type: string; state?: string; text?: string }>;
}

/**
 * Per-task event-tracking metadata (replaces poll-era TaskPollState).
 * Owned by the event-driven completion pipeline; reset on reopen as needed.
 */
export interface TaskEventState {
  /** Number of session messages observed in the latest transcript check. */
  lastMessageCount: number;
  /** Epoch ms of the last observed progress (status/tool/message heartbeat). */
  lastProgressUpdate: number;
  /** True once output/heartbeat proves the current run produced progress. */
  hasProducedOutput: boolean;
  /** Lower bound for completion detection — only messages after this count are from the current run */
  messageCountAtStart: number;
  /** Timestamp of the last routed event for this task (liveness). */
  lastEventAt: number;
  /** One-shot idle-debounce re-confirmation marker: the first idle-debounce
   *  completion signal records the observed message count and re-arms the
   *  debounce; the next signal completes only if the count is unchanged, else
   *  the marker is cleared and the task stays running. */
  pendingConfirm?: { messageCount: number; at: number };
  /** Consecutive fetch failures since the last successful transcript fetch.
   *  Reset to 0 on each successful fetch. Used by the stale-detection
   *  subsystem to distinguish transient blips from genuine hangs. */
  consecutiveFetchFailures: number;
}
