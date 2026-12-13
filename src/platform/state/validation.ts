/**
 * Validated views over the persisted monitor state files: dispatch/function
 * state documents plus notification, recovery, progress and checkpoint sidecars.
 *
 * The monitor reader and the TUI event bridge consume the same on-disk files.
 * Validation belongs here so a malformed row is rejected (and logged) at one
 * boundary instead of being cast into a typed snapshot by each consumer.
 */

import type { NotificationState, RecoveryMetrics } from "./types.ts";

const DISPATCH_TASK_STATUSES = [
  "pending", "running", "completed", "awaiting_approval", "error", "cancelled", "timeout",
] as const;
export type DispatchTaskStatusRecord = (typeof DISPATCH_TASK_STATUSES)[number];

function isDispatchTaskStatus(value: unknown): value is DispatchTaskStatusRecord {
  return typeof value === "string" && DISPATCH_TASK_STATUSES.some((status) => status === value);
}

const FUNCTION_PHASES = ["active", "gated", "complete"] as const;
export type FunctionPhaseRecord = (typeof FUNCTION_PHASES)[number];

function isFunctionPhase(value: unknown): value is FunctionPhaseRecord {
  return typeof value === "string" && FUNCTION_PHASES.some((phase) => phase === value);
}

export interface DispatchTaskRecord {
  id: string;
  sessionId?: string;
  status: DispatchTaskStatusRecord;
  agent: string;
  description?: string;
  startedAt: string;
  completedAt?: string;
  error?: string;
  depth?: number;
  mode?: "background" | "sync";
  result?: { sidecarPath: string; totalChars?: number };
  /** Tool calls observed in the current run (`progress.toolCalls`). */
  toolCalls?: number;
}

export interface TaskEventStateRecord {
  lastMessageCount: number;
  lastProgressUpdate: number;
  hasProducedOutput: boolean;
  messageCountAtStart: number;
  lastEventAt: number;
  pendingConfirm?: { messageCount: number; at: number };
  consecutiveFetchFailures: number;
}

export interface DispatchFileRecord {
  tasks: DispatchTaskRecord[];
  eventState: Record<string, TaskEventStateRecord>;
  /** Rows rejected because they were not shaped like a dispatch task. */
  rejectedTasks: number;
  /** eventState entries rejected for missing/invalid fields. */
  rejectedEventStates: number;
  /** True when `eventState` was present but not a plain record. */
  malformedEventState: boolean;
}

export interface FunctionStateRecord {
  phase: FunctionPhaseRecord;
  continuationCount?: number;
  currentTurn?: number;
  activatedAtTurn?: number;
  gateSatisfied?: boolean;
  cooldownUntilTurn?: number;
  toolsObserved?: string[];
  evidenceObserved?: Record<string, unknown>;
}

export interface FunctionEntryRecord {
  name: string;
  state: FunctionStateRecord;
}

export interface FunctionSessionRecord {
  sessionId: string;
  fns: FunctionEntryRecord[];
}

export interface FunctionStateFileRecord {
  sessions: FunctionSessionRecord[];
  rejectedSessions: number;
  rejectedFunctions: number;
}

/** Inclusive ECMAScript `Date` range (±100,000,000 days in epoch milliseconds). */
const MAX_DATE_MS = 8.64e15;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A persisted epoch-millisecond value that `new Date(ms).toISOString()` can
 * safely represent: a safe integer within the ECMAScript Date range.
 */
export function epochMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  return Math.abs(value) <= MAX_DATE_MS ? value : undefined;
}

/** Whether `value` is a non-empty string that parses to a representable date. */
export function isValidDateString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
}

/** Convert a persisted epoch-ms value to ISO only when it is safe to do so. */
export function epochMsToIso(value: number): string | undefined {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((entry): entry is string => typeof entry === "string")
    ? [...value]
    : undefined;
}

/** Parse the result sidecar pointer stored on a task row. */
function parseResultRef(value: unknown): DispatchTaskRecord["result"] | undefined {
  if (!isRecord(value) || typeof value.sidecarPath !== "string") return undefined;
  const totalChars = finiteNumber(value.totalChars);
  return totalChars === undefined
    ? { sidecarPath: value.sidecarPath }
    : { sidecarPath: value.sidecarPath, totalChars };
}

/** Validate one dispatch task row, or return null when a required field is unusable. */
export function parseDispatchTask(value: unknown): DispatchTaskRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (!isDispatchTaskStatus(value.status)) return null;
  if (typeof value.agent !== "string") return null;
  if (!isValidDateString(value.startedAt)) return null;
  if (value.completedAt !== undefined && !isValidDateString(value.completedAt)) return null;
  const task: DispatchTaskRecord = {
    id: value.id,
    status: value.status,
    agent: value.agent,
    startedAt: value.startedAt,
  };
  if (typeof value.sessionId === "string" && value.sessionId.length > 0) {
    task.sessionId = value.sessionId;
  }
  if (typeof value.description === "string") task.description = value.description;
  if (value.completedAt !== undefined) task.completedAt = value.completedAt;
  if (typeof value.error === "string") task.error = value.error;
  const depth = finiteNumber(value.depth);
  if (depth !== undefined) task.depth = depth;
  if (value.mode === "background" || value.mode === "sync") task.mode = value.mode;
  const result = parseResultRef(value.result);
  if (result !== undefined) task.result = result;
  if (isRecord(value.progress)) {
    const toolCalls = finiteNumber(value.progress.toolCalls);
    if (toolCalls !== undefined) task.toolCalls = toolCalls;
  }
  return task;
}

/** Validate one per-task event-tracking row. */
export function parseTaskEventState(value: unknown): TaskEventStateRecord | null {
  if (!isRecord(value)) return null;
  const lastMessageCount = finiteNumber(value.lastMessageCount);
  const lastProgressUpdate = epochMs(value.lastProgressUpdate);
  const messageCountAtStart = finiteNumber(value.messageCountAtStart);
  const lastEventAt = epochMs(value.lastEventAt);
  const consecutiveFetchFailures = finiteNumber(value.consecutiveFetchFailures);
  if (
    lastMessageCount === undefined ||
    lastProgressUpdate === undefined ||
    messageCountAtStart === undefined ||
    lastEventAt === undefined ||
    consecutiveFetchFailures === undefined ||
    typeof value.hasProducedOutput !== "boolean"
  ) {
    return null;
  }
  const state: TaskEventStateRecord = {
    lastMessageCount,
    lastProgressUpdate,
    hasProducedOutput: value.hasProducedOutput,
    messageCountAtStart,
    lastEventAt,
    consecutiveFetchFailures,
  };
  if (value.pendingConfirm !== undefined) {
    if (!isRecord(value.pendingConfirm)) return null;
    const messageCount = finiteNumber(value.pendingConfirm.messageCount);
    const at = epochMs(value.pendingConfirm.at);
    if (messageCount === undefined || at === undefined) return null;
    state.pendingConfirm = { messageCount, at };
  }
  return state;
}

/** Validate a whole dispatch state document. Returns null when it has no task array. */
export function parseDispatchFile(value: unknown): DispatchFileRecord | null {
  if (!isRecord(value) || !Array.isArray(value.tasks)) return null;
  const tasks: DispatchTaskRecord[] = [];
  let rejectedTasks = 0;
  for (const row of value.tasks) {
    const task = parseDispatchTask(row);
    if (task === null) rejectedTasks += 1;
    else tasks.push(task);
  }
  const eventState: Record<string, TaskEventStateRecord> = {};
  let rejectedEventStates = 0;
  let malformedEventState = false;
  if (value.eventState !== undefined) {
    if (!isRecord(value.eventState)) {
      malformedEventState = true;
    } else {
      for (const [taskId, row] of Object.entries(value.eventState)) {
        const state = parseTaskEventState(row);
        if (state === null) rejectedEventStates += 1;
        else eventState[taskId] = state;
      }
    }
  }
  return { tasks, eventState, rejectedTasks, rejectedEventStates, malformedEventState };
}

function parseFunctionState(value: unknown): FunctionStateRecord | null {
  if (!isRecord(value) || !isFunctionPhase(value.phase)) return null;
  const state: FunctionStateRecord = { phase: value.phase };
  const continuationCount = finiteNumber(value.continuationCount);
  if (continuationCount !== undefined) state.continuationCount = continuationCount;
  const currentTurn = finiteNumber(value.currentTurn);
  if (currentTurn !== undefined) state.currentTurn = currentTurn;
  const activatedAtTurn = finiteNumber(value.activatedAtTurn);
  if (activatedAtTurn !== undefined) state.activatedAtTurn = activatedAtTurn;
  if (typeof value.gateSatisfied === "boolean") state.gateSatisfied = value.gateSatisfied;
  const cooldownUntilTurn = finiteNumber(value.cooldownUntilTurn);
  if (cooldownUntilTurn !== undefined) state.cooldownUntilTurn = cooldownUntilTurn;
  const toolsObserved = stringArray(value.toolsObserved);
  if (toolsObserved !== undefined) state.toolsObserved = toolsObserved;
  if (isRecord(value.evidenceObserved)) {
    state.evidenceObserved = { ...value.evidenceObserved };
  }
  return state;
}

/** Validate a whole function-runtime state document. Returns null without a sessions array. */
export function parseFunctionStateFile(value: unknown): FunctionStateFileRecord | null {
  if (!isRecord(value) || !Array.isArray(value.sessions)) return null;
  const sessions: FunctionSessionRecord[] = [];
  let rejectedSessions = 0;
  let rejectedFunctions = 0;
  for (const session of value.sessions) {
    if (
      !isRecord(session) ||
      typeof session.sessionId !== "string" ||
      session.sessionId.length === 0 ||
      !Array.isArray(session.fns)
    ) {
      rejectedSessions += 1;
      continue;
    }
    const fns: FunctionEntryRecord[] = [];
    for (const entry of session.fns) {
      if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0) {
        rejectedFunctions += 1;
        continue;
      }
      const state = parseFunctionState(entry.state);
      if (state === null) {
        rejectedFunctions += 1;
        continue;
      }
      fns.push({ name: entry.name, state });
    }
    sessions.push({ sessionId: session.sessionId, fns });
  }
  return { sessions, rejectedSessions, rejectedFunctions };
}

// ── Progress / checkpoint sidecars ───────────────────────────────

export interface ProgressSnapshotRecord {
  latest_stage: string;
  percentage?: number;
  message: string;
  event_count: number;
}

export interface CheckpointSnapshotRecord {
  checkpoint_id: string;
  phase: string;
  completed_count: number;
  remaining_count: number;
  created_at: string;
}

interface ParsedProgressEvent {
  stage: string;
  message: string;
  percentage?: number;
}

interface ParsedCheckpointEntry extends CheckpointSnapshotRecord {
  createdAtMs: number;
}

function parseProgressEvent(value: unknown): ParsedProgressEvent | null {
  if (!isRecord(value)) return null;
  if (typeof value.stage !== "string" || typeof value.message !== "string") return null;
  if (value.task_id !== undefined && typeof value.task_id !== "string") return null;
  if (value.timestamp !== undefined && typeof value.timestamp !== "string") return null;
  if (value.percentage === undefined) {
    return { stage: value.stage, message: value.message };
  }
  const percentage = finiteNumber(value.percentage);
  if (percentage === undefined) return null;
  return { stage: value.stage, message: value.message, percentage };
}

/** Parse one progress sidecar file into its latest valid event summary. */
export function parseProgressFile(value: unknown): ProgressSnapshotRecord | null {
  if (!Array.isArray(value)) return null;
  let validCount = 0;
  let latest: ParsedProgressEvent | null = null;
  for (const entry of value) {
    const parsed = parseProgressEvent(entry);
    if (parsed === null) continue;
    validCount += 1;
    latest = parsed;
  }
  if (latest === null) return null;
  return {
    latest_stage: latest.stage,
    ...(latest.percentage === undefined ? {} : { percentage: latest.percentage }),
    message: latest.message,
    event_count: validCount,
  };
}

function parseCheckpointEntry(value: unknown): ParsedCheckpointEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.checkpoint_id !== "string" || typeof value.phase !== "string") return null;
  if (!isValidDateString(value.created_at)) return null;
  const completed = stringArray(value.completed_items);
  const remaining = stringArray(value.remaining_items);
  if (completed === undefined || remaining === undefined) return null;
  const createdAtMs = Date.parse(value.created_at);
  if (!Number.isFinite(createdAtMs)) return null;
  return {
    checkpoint_id: value.checkpoint_id,
    phase: value.phase,
    completed_count: completed.length,
    remaining_count: remaining.length,
    created_at: value.created_at,
    createdAtMs,
  };
}

/** Parse one checkpoint sidecar file into its latest valid summary. */
export function parseCheckpointFile(value: unknown): CheckpointSnapshotRecord | null {
  if (!Array.isArray(value)) return null;
  let latest: ParsedCheckpointEntry | null = null;
  for (const entry of value) {
    const parsed = parseCheckpointEntry(entry);
    if (parsed === null) continue;
    if (latest === null || parsed.createdAtMs > latest.createdAtMs) {
      latest = parsed;
    }
  }
  if (latest === null) return null;
  return {
    checkpoint_id: latest.checkpoint_id,
    phase: latest.phase,
    completed_count: latest.completed_count,
    remaining_count: latest.remaining_count,
    created_at: latest.created_at,
  };
}

// ── Notification / recovery sidecars ─────────────────────────────

/** Parse the persisted notification sidecar payload. */
export function parseNotificationState(value: unknown): NotificationState | null {
  if (!isRecord(value)) return null;
  const enabled = typeof value.enabled === "boolean" ? value.enabled : true;
  let quietHoursActive = false;
  if (isRecord(value.quietHours) && value.quietHours.enabled === true) {
    quietHoursActive = true;
  }

  let throttleStats: { recentCount: number; windowMs: number } | undefined;
  if (isRecord(value.throttle)) {
    const windowMs = finiteNumber(value.throttle.windowMs);
    const maxPerWindow = finiteNumber(value.throttle.maxPerWindow);
    if (windowMs !== undefined && maxPerWindow !== undefined) {
      throttleStats = {
        recentCount: maxPerWindow,
        windowMs,
      };
    }
  }

  const recentEvents: Array<{ ts: string; type: string }> = [];
  if (Array.isArray(value.recentEvents)) {
    for (const evt of value.recentEvents) {
      if (isRecord(evt) && typeof evt.ts === "string" && typeof evt.type === "string") {
        recentEvents.push({ ts: evt.ts, type: evt.type });
      }
    }
  }

  return { enabled, quietHoursActive, recentEvents, throttleStats };
}

function parseRecoveryBreakdown(
  value: unknown,
  field: string,
  source: string,
  warnings: string[],
): Record<string, { attempts: number; successes: number }> | null {
  if (!isRecord(value)) return null;
  const breakdown: Record<string, { attempts: number; successes: number }> = {};
  for (const [key, row] of Object.entries(value)) {
    if (!isRecord(row)) {
      warnings.push(`${source}: skipped recovery.${field}.${key} (not an object)`);
      continue;
    }
    const attempts = finiteNumber(row.attempts);
    const successes = finiteNumber(row.successes);
    if (attempts === undefined || successes === undefined) {
      warnings.push(`${source}: skipped recovery.${field}.${key} (missing finite counts)`);
      continue;
    }
    breakdown[key] = { attempts, successes };
  }
  return breakdown;
}

function parseRecoveryErrorTypeFrequency(
  value: unknown,
  source: string,
  warnings: string[],
): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const frequencies: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    const finite = finiteNumber(count);
    if (finite === undefined) {
      warnings.push(`${source}: skipped recovery.errorTypeFrequency.${key} (not finite)`);
      continue;
    }
    frequencies[key] = finite;
  }
  return frequencies;
}

export interface ParsedRecoveryMetrics {
  metrics: RecoveryMetrics | null;
  /** Per-row skip diagnostics, formatted with the sidecar source path. */
  warnings: string[];
}

/** Validate the persisted recovery metrics payload and collect row diagnostics. */
export function parseRecoveryMetrics(value: unknown, source: string): ParsedRecoveryMetrics {
  if (!isRecord(value)) return { metrics: null, warnings: [] };
  const totalAttempts = finiteNumber(value.totalAttempts);
  const successfulRecoveries = finiteNumber(value.successfulRecoveries);
  const abortedChains = finiteNumber(value.abortedChains);
  const exhaustedChains = finiteNumber(value.exhaustedChains);
  if (
    totalAttempts === undefined ||
    successfulRecoveries === undefined ||
    abortedChains === undefined ||
    exhaustedChains === undefined
  ) {
    return { metrics: null, warnings: [] };
  }
  const warnings: string[] = [];
  const byCategory = parseRecoveryBreakdown(value.byCategory, "byCategory", source, warnings);
  const byStrategy = parseRecoveryBreakdown(value.byStrategy, "byStrategy", source, warnings);
  const errorTypeFrequency = parseRecoveryErrorTypeFrequency(value.errorTypeFrequency, source, warnings);
  if (byCategory === null || byStrategy === null || errorTypeFrequency === null) {
    return { metrics: null, warnings };
  }
  return {
    metrics: {
      totalAttempts,
      successfulRecoveries,
      abortedChains,
      exhaustedChains,
      byCategory,
      byStrategy,
      errorTypeFrequency,
    },
    warnings,
  };
}
