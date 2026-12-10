/**
 * Validated views over the persisted dispatch/function state files.
 *
 * The monitor reader and the TUI event bridge consume the same on-disk files.
 * Validation belongs here so a malformed row is rejected (and logged) at one
 * boundary instead of being cast into a typed snapshot by each consumer.
 */

export type DispatchTaskStatusRecord =
  | "pending"
  | "running"
  | "completed"
  | "awaiting_approval"
  | "error"
  | "cancelled"
  | "timeout";

const DISPATCH_TASK_STATUSES: ReadonlySet<string> = new Set([
  "pending", "running", "completed", "awaiting_approval", "error", "cancelled", "timeout",
]);

export type FunctionPhaseRecord = "active" | "gated" | "complete";
const FUNCTION_PHASES: ReadonlySet<string> = new Set(["active", "gated", "complete"]);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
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
  if (typeof value.status !== "string" || !DISPATCH_TASK_STATUSES.has(value.status)) return null;
  if (typeof value.agent !== "string") return null;
  if (typeof value.startedAt !== "string") return null;
  const task: DispatchTaskRecord = {
    id: value.id,
    status: value.status as DispatchTaskStatusRecord,
    agent: value.agent,
    startedAt: value.startedAt,
  };
  if (typeof value.sessionId === "string" && value.sessionId.length > 0) {
    task.sessionId = value.sessionId;
  }
  if (typeof value.description === "string") task.description = value.description;
  if (typeof value.completedAt === "string") task.completedAt = value.completedAt;
  if (typeof value.error === "string") task.error = value.error;
  const depth = finiteNumber(value.depth);
  if (depth !== undefined) task.depth = depth;
  if (value.mode === "background" || value.mode === "sync") task.mode = value.mode;
  const result = parseResultRef(value.result);
  if (result !== undefined) task.result = result;
  return task;
}

/** Validate one per-task event-tracking row. */
export function parseTaskEventState(value: unknown): TaskEventStateRecord | null {
  if (!isRecord(value)) return null;
  const lastMessageCount = finiteNumber(value.lastMessageCount);
  const lastProgressUpdate = finiteNumber(value.lastProgressUpdate);
  const messageCountAtStart = finiteNumber(value.messageCountAtStart);
  const lastEventAt = finiteNumber(value.lastEventAt);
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
  if (isRecord(value.pendingConfirm)) {
    const messageCount = finiteNumber(value.pendingConfirm.messageCount);
    const at = finiteNumber(value.pendingConfirm.at);
    if (messageCount !== undefined && at !== undefined) {
      state.pendingConfirm = { messageCount, at };
    }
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
  if (isRecord(value.eventState)) {
    for (const [taskId, row] of Object.entries(value.eventState)) {
      const state = parseTaskEventState(row);
      if (state === null) rejectedEventStates += 1;
      else eventState[taskId] = state;
    }
  }
  return { tasks, eventState, rejectedTasks, rejectedEventStates };
}

function parseFunctionState(value: unknown): FunctionStateRecord | null {
  if (!isRecord(value) || typeof value.phase !== "string" || !FUNCTION_PHASES.has(value.phase)) return null;
  const state: FunctionStateRecord = { phase: value.phase as FunctionPhaseRecord };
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
