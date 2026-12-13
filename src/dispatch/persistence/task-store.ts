import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { renameWithReplacementSync, uniqueTmpPath } from "../../function/fs-util.ts";
import { createSubLogger } from "../../logger.ts";
import { shortHash } from "../../utils/state-paths.ts";
import { acquireStateLock } from "../concurrency/state-lock.ts";
import type { DispatchTask, TaskEventState } from "../types.ts";
import type {
  SerializedDispatchTask,
  SerializedTaskEventState,
  SerializedTaskProgress,
  DispatchStateFile,
} from "./task-serialization.ts";

export type { SerializedDispatchTask } from "./task-serialization.ts";

// ─── TaskStateStore ─────────────────────────────────────────────────────────

const log = createSubLogger("dispatch:store");

/**
 * File-based persistence for DispatchManager task state.
 *
 * Writes are asynchronous (fs.promises.writeFile) with a serialization lock
 * to prevent concurrent writes from corrupting the state file.  Uses atomic
 * write pattern (.tmp + renameSync) to prevent file corruption from partial writes.
 *
 * Multi-instance isolation: each workspace directory gets its own state file
 * keyed by a 12-character sha256 hash of the directory path.
 */
export class TaskStateStore {
  private directory: string;
  private dirHash: string;
  private _saveLock: Promise<void> = Promise.resolve();
  private _lockState?: ReturnType<typeof acquireStateLock>;
  private _readOnly = false;
  /** Monotonic write sequence and latest committed sequence (sync writes win over older async writes). */
  private _writeSeq = 0;
  private _committedSeq = 0;

  constructor(directory: string) {
    this.directory = directory;
    this.dirHash = shortHash(directory);
  }

  // ── Public API ──────────────────────────────────────────────────────────

  tryLock(): boolean {
    const statePath = this.getStatePath();
    mkdirSync(join(statePath, ".."), { recursive: true });
    const lock = acquireStateLock(statePath);
    if (lock.ok) {
      this._lockState = lock;
      return true;
    }
    this._readOnly = true;
    return false;
  }

  /** Release lock if held. */
  unlock(): void {
    this._lockState?.release();
    this._lockState = undefined;
  }

  /** Is this store in read-only degraded mode? */
  get readOnly(): boolean {
    return this._readOnly;
  }

  /**
   * Persist the current task map to disk asynchronously.
   * Uses atomic write: write to a unique sibling .tmp then rename-replace.
   * Never throws — logs a warning on failure and returns false so callers can
   * retain dirty state and retry. Read-only degraded mode is a successful
   * no-op (true) because another process owns the state file.
   *
   * Serialization lock ensures only one write is in-flight at a time;
   * concurrent callers queue up behind the previous save.
   */
  async save(
    tasks: Map<string, DispatchTask>,
    outbox?: Set<string>,
    eventState?: Map<string, TaskEventState>,
  ): Promise<boolean> {
    if (this._readOnly) return true;
    const seq = ++this._writeSeq;
    // Chain onto the previous save to serialize writes
    const operation = this._saveLock.then(
      () => this._doSave(tasks, outbox, eventState, seq),
      () => this._doSave(tasks, outbox, eventState, seq),
    );
    this._saveLock = operation.then(() => {}, () => {});
    return operation;
  }

  private async _doSave(
    tasks: Map<string, DispatchTask>,
    outbox: Set<string> | undefined,
    eventState: Map<string, TaskEventState> | undefined,
    seq: number,
  ): Promise<boolean> {
    let tmp: string | undefined;
    try {
      const json = this.serialize(tasks, outbox, eventState);
      const statePath = this.getStatePath();
      const stateDir = join(statePath, "..");

      mkdirSync(stateDir, { recursive: true });

      // Unique sibling temp so an in-flight async save can never collide with
      // a concurrent saveSync() or another writer using the same path.
      tmp = uniqueTmpPath(statePath);
      await writeFile(tmp, json, { encoding: "utf-8", flag: "wx" });

      // A newer synchronous save (process exit) already landed — discard this
      // older snapshot instead of overwriting it.
      if (seq < this._committedSeq) {
        try { unlinkSync(tmp); } catch {}
        tmp = undefined;
        return true;
      }

      // Atomic replace: rename-over the destination with the Windows EPERM/
      // EEXIST fallback. POSIX rename is atomic, so a concurrent reader never
      // observes an ENOENT window and a crash never leaves the target missing.
      renameWithReplacementSync(tmp, statePath);
      tmp = undefined;
      this._committedSeq = Math.max(this._committedSeq, seq);
      return true;
    } catch (err) {
      if (tmp) {
        try { unlinkSync(tmp); } catch {}
      }
      log.warn("Failed to persist dispatch state", err);
      return false;
    }
  }

  /**
   * Load task state from disk.
   *
   * Returns null (clean start) in these cases:
   * - File does not exist (ENOENT) — first run
   * - File is corrupt JSON — logged as warning
   * - File has unexpected schema version — logged as warning
   *
   * On success, returns tasks map with ISO strings deserialized to Dates,
   * the outbox string array (empty for v1-v3 or when absent), event state,
   * and `migrated` (true when the file was an older schema upgraded in memory).
   * Loading is a pure read: callers that loaded a migrated file persist the
   * current schema explicitly after recovery settles.
   */
  load(): {
    tasks: Map<string, DispatchTask>;
    outbox: string[];
    eventState: Map<string, TaskEventState>;
    migrated: boolean;
  } | null {
    let raw: string;
    try {
      raw = readFileSync(this.getStatePath(), "utf-8");
    } catch (err: unknown) {
      if (isErrnoException(err) && err.code === "ENOENT") {
        return null;
      }
      log.warn("Failed to read dispatch state file", err);
      return null;
    }

    const parsed = this.deserialize(raw);
    if (!parsed) return null;

    try {
      const { version, tasks } = parsed;
      if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) {
        log.warn(`Unsupported dispatch state schema version ${version}, starting fresh`);
        return null;
      }

      // Collect outbox (v4+) — defaults to empty for v1-v3
      const outbox: string[] = ((version === 4 || version === 5) && Array.isArray(parsed.outbox))
        ? parsed.outbox.filter((x): x is string => typeof x === "string")
        : [];

      // Collect eventState (v5+ optional) — defaults to empty Map for backward compat
      const eventState = new Map<string, TaskEventState>();
      if (version === 5 && parsed.eventState && typeof parsed.eventState === "object") {
        for (const [taskId, es] of Object.entries(parsed.eventState)) {
          eventState.set(taskId, {
            lastMessageCount: es.lastMessageCount,
            lastProgressUpdate: es.lastProgressUpdate,
            hasProducedOutput: es.hasProducedOutput,
            messageCountAtStart: es.messageCountAtStart,
            lastEventAt: es.lastEventAt,
            pendingConfirm: es.pendingConfirm,
            consecutiveFetchFailures: es.consecutiveFetchFailures ?? 0,
          });
        }
      }

      // Build the task map, applying v1→v2/v2→v3 defaults when migrating
      const map = new Map<string, DispatchTask>();
      for (const st of tasks) {
        map.set(st.id, {
          id: st.id,
          sessionId: st.sessionId,
          parentSessionId: st.parentSessionId,
          parentAgent: st.parentAgent,
          suppressCompletionNotification: st.suppressCompletionNotification,
          status: st.status,
          agent: st.agent,
          prompt: st.prompt,
          description: st.description,
          startedAt: new Date(st.startedAt),
          completedAt: st.completedAt ? new Date(st.completedAt) : undefined,
          error: st.error,
          progress: {
            lastUpdate: new Date(st.progress.lastUpdate),
            toolCalls: st.progress.toolCalls,
          },
          continuationOf: version === 1 ? undefined : st.continuationOf,
          messageCountAtStart: version === 1 ? 0 : st.messageCountAtStart,
          timeoutMs: version === 1 || version === 2 ? undefined : st.timeoutMs,
          mode: version === 1 || version === 2 ? "background" : st.mode,
          depth: st.depth ?? 0,
          priority: st.priority ?? 0,
          result: (version === 4 || version === 5) && st.result
            ? {
                sidecarPath: st.result.sidecarPath,
                totalChars: st.result.totalChars,
                hadFence: st.result.hadFence,
                fetchError: st.result.fetchError,
                materializedAt: st.result.materializedAt,
              }
            : undefined,
        });
      }

      // Loading never writes: the caller persists the upgraded schema once
      // recovery settles, avoiding fire-and-forget writes racing recovery.
      return { tasks: map, outbox, eventState, migrated: version !== 5 };
    } catch (err) {
      log.warn("Corrupt dispatch state file content, starting fresh", err);
      return null;
    }
  }

  /**
   * Delete the state file from disk.
   * No-op if the file does not exist. Never throws.
   */
  clear(): void {
    try {
      unlinkSync(this.getStatePath());
    } catch {}
  }

  /**
   * Synchronous version of save() for crash-safe persistence.
   * Mirrors the atomic write pattern from _doSave but fully synchronous.
   *
   * On process exit, this is last-writer-wins versus any in-flight async save(),
   * which is the desired behavior (exit state is authoritative).
   * Never throws — wraps errors in try/catch and logs a warning.
   */
  saveSync(
    tasks: Map<string, DispatchTask>,
    outbox?: Set<string>,
    eventState?: Map<string, TaskEventState>,
  ): boolean {
    if (this._readOnly) return true;
    let tmp: string | undefined;
    const seq = ++this._writeSeq;
    try {
      const json = this.serialize(tasks, outbox, eventState);
      const statePath = this.getStatePath();
      const stateDir = join(statePath, "..");

      mkdirSync(stateDir, { recursive: true });

      tmp = uniqueTmpPath(statePath);
      writeFileSync(tmp, json, { encoding: "utf-8", flag: "wx" });
      // Atomic replace: rename-over the destination (see _doSave note above).
      renameWithReplacementSync(tmp, statePath);
      tmp = undefined;
      this._committedSeq = Math.max(this._committedSeq, seq);
      return true;
    } catch (err) {
      if (tmp) {
        try { unlinkSync(tmp); } catch {}
      }
      log.warn("Failed to persist dispatch state (sync)", err);
      return false;
    }
  }

  // ── Private ─────────────────────────────────────────────────────────────

  private getStatePath(): string {
    return join(this.directory, ".rolebox", "state", `dispatch-${this.dirHash}.json`);
  }

  /** Convert a live task map to a JSON string. */
  private serialize(
    tasks: Map<string, DispatchTask>,
    outbox?: Set<string>,
    eventState?: Map<string, TaskEventState>,
  ): string {
    const serialized: SerializedDispatchTask[] = [];

    for (const task of tasks.values()) {
      const s: SerializedDispatchTask = {
        id: task.id,
        sessionId: task.sessionId,
        parentSessionId: task.parentSessionId,
        parentAgent: task.parentAgent,
        suppressCompletionNotification: task.suppressCompletionNotification,
        status: task.status,
        agent: task.agent,
        prompt: task.prompt,
        description: task.description,
        startedAt: task.startedAt.toISOString(),
        completedAt: task.completedAt?.toISOString(),
        error: task.error,
        progress: {
          lastUpdate: task.progress.lastUpdate.toISOString(),
          toolCalls: task.progress.toolCalls,
        },
        continuationOf: task.continuationOf,
        messageCountAtStart: task.messageCountAtStart,
        timeoutMs: task.timeoutMs,
        mode: task.mode,
        depth: task.depth,
        priority: task.priority,
      };

      if (task.result) {
        s.result = {
          sidecarPath: task.result.sidecarPath,
          totalChars: task.result.totalChars,
          hadFence: task.result.hadFence,
          fetchError: task.result.fetchError,
          materializedAt: task.result.materializedAt,
        };
      }

      serialized.push(s);
    }

    const file: DispatchStateFile = {
      version: 5,
      tasks: serialized,
    };

    if (outbox && outbox.size > 0) {
      file.outbox = [...outbox];
    }

    if (eventState && eventState.size > 0) {
      const record: Record<string, SerializedTaskEventState> = {};
      for (const [taskId, es] of eventState) {
        record[taskId] = {
          lastMessageCount: es.lastMessageCount,
          lastProgressUpdate: es.lastProgressUpdate,
          hasProducedOutput: es.hasProducedOutput,
          messageCountAtStart: es.messageCountAtStart,
          lastEventAt: es.lastEventAt,
          pendingConfirm: es.pendingConfirm,
          consecutiveFetchFailures: es.consecutiveFetchFailures,
        };
      }
      file.eventState = record;
    }

    return JSON.stringify(file, null, 2);
  }

  /**
   * Check whether the persisted state file contains eventState data.
   * Returns true when the on-disk file has a non-empty `eventState` key.
   * Safe to call even when no file exists (returns false).
   */
  hasEventState(): boolean {
    try {
      const raw = readFileSync(this.getStatePath(), "utf-8");
      const parsed = this.deserialize(raw);
      if (!parsed) return false;
      return !!parsed.eventState && Object.keys(parsed.eventState).length > 0;
    } catch {
      return false;
    }
  }

  /** Parse a JSON string back into a DispatchStateFile. Returns null on parse error. */
  private deserialize(data: string): DispatchStateFile | null {
    try {
      const parsed = JSON.parse(data) as unknown;
      if (!isDispatchStateFile(parsed)) {
        log.warn("Corrupt dispatch state file format, starting fresh");
        return null;
      }
      return parsed;
    } catch {
      log.warn("Corrupt dispatch state file (JSON parse error), starting fresh");
      return null;
    }
  }
}

// ─── Type Guards ───────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoDateString(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

const TASK_STATUSES = new Set([
  "pending",
  "running",
  "completed",
  "awaiting_approval",
  "error",
  "cancelled",
  "timeout",
]);

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isSerializedTaskShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (typeof value.sessionId !== "string" || typeof value.parentSessionId !== "string") return false;
  if (typeof value.status !== "string" || !TASK_STATUSES.has(value.status)) return false;
  if (typeof value.agent !== "string" || typeof value.prompt !== "string") return false;
  if (!optionalString(value.parentAgent) || !optionalString(value.description) || !optionalString(value.error)) return false;
  if (value.suppressCompletionNotification !== undefined && typeof value.suppressCompletionNotification !== "boolean") return false;
  if (!isIsoDateString(value.startedAt)) return false;
  if (value.completedAt !== undefined && !isIsoDateString(value.completedAt)) return false;
  if (!isRecord(value.progress)) return false;
  if (!isIsoDateString(value.progress.lastUpdate)) return false;
  if (typeof value.progress.toolCalls !== "number" || !Number.isFinite(value.progress.toolCalls)) return false;
  if (!optionalString(value.continuationOf)) return false;
  if (!optionalNumber(value.messageCountAtStart) || !optionalNumber(value.timeoutMs)) return false;
  if (!optionalNumber(value.depth) || !optionalNumber(value.priority)) return false;
  if (value.mode !== undefined && value.mode !== "background" && value.mode !== "sync") return false;
  if (value.result !== undefined) {
    if (!isRecord(value.result)) return false;
    if (typeof value.result.sidecarPath !== "string") return false;
    if (typeof value.result.totalChars !== "number" || !Number.isFinite(value.result.totalChars)) return false;
    if (typeof value.result.hadFence !== "boolean") return false;
    if (!optionalString(value.result.fetchError)) return false;
    if (typeof value.result.materializedAt !== "number" || !Number.isFinite(value.result.materializedAt)) return false;
  }
  return true;
}

/** Runtime check that an unknown value looks like a DispatchStateFile. */
function isDispatchStateFile(value: unknown): value is DispatchStateFile {
  if (!isRecord(value)) return false;
  if (value.version !== 1 && value.version !== 2 && value.version !== 3 && value.version !== 4 && value.version !== 5) return false;
  if (!Array.isArray(value.tasks) || !value.tasks.every(isSerializedTaskShape)) return false;
  if (value.outbox !== undefined && (!Array.isArray(value.outbox) || !value.outbox.every((id) => typeof id === "string"))) return false;
  if (value.eventState !== undefined) {
    if (!isRecord(value.eventState)) return false;
    for (const entry of Object.values(value.eventState)) {
      if (!isRecord(entry)) return false;
      if (typeof entry.lastMessageCount !== "number"
        || typeof entry.lastProgressUpdate !== "number"
        || typeof entry.hasProducedOutput !== "boolean"
        || typeof entry.messageCountAtStart !== "number"
        || typeof entry.lastEventAt !== "number") return false;
      if (entry.pendingConfirm !== undefined) {
        if (!isRecord(entry.pendingConfirm)
          || typeof entry.pendingConfirm.messageCount !== "number"
          || typeof entry.pendingConfirm.at !== "number") return false;
      }
      if (entry.consecutiveFetchFailures !== undefined && typeof entry.consecutiveFetchFailures !== "number") return false;
    }
  }
  return true;
}

/** Narrow an unknown error to an ErrnoException for code checks. */
function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}
