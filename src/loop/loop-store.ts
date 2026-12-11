import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { uniqueTmpPath } from "../function/fs-util.ts";
import { shortHash } from "../utils/state-paths.ts";
import type { LoopPhase, LoopState } from "./types.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("loop-store");

interface FileShape {
  version: number;
  loops: { id: string; state: LoopState }[];
}

const TERMINAL_PHASES: ReadonlySet<LoopPhase> = new Set([
  "complete",
  "cancelled",
  "interrupted",
  "error",
]);

export function isTerminalPhase(phase: LoopPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

export interface WorkerTaskState {
  /** "pending" | "running" | "completed" | "error" | "cancelled" | "timeout" */
  status: string;
  /** False when the task ID is unknown to the dispatch system. */
  exists: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const LOOP_PHASES: ReadonlySet<string> = new Set([
  "activating", "dispatching", "awaiting_worker", "summarizing", "finalizing",
  "complete", "cancelled", "interrupted", "error",
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isLoopStateShape(value: unknown): value is LoopState {
  if (!isRecord(value)) return false;
  if (typeof value.originSessionId !== "string" || value.originSessionId.length === 0) return false;
  if (typeof value.agent !== "string" || typeof value.basePrompt !== "string") return false;
  if (value.objective !== undefined && typeof value.objective !== "string") return false;
  if (value.promptFingerprint !== undefined && typeof value.promptFingerprint !== "string") return false;
  if (value.mode !== "inherit" && value.mode !== "fresh") return false;
  if (!isFiniteNumber(value.total) || !isFiniteNumber(value.current)) return false;
  if (typeof value.phase !== "string" || !LOOP_PHASES.has(value.phase)) return false;
  if (value.parentLoopId !== undefined && typeof value.parentLoopId !== "string") return false;
  if (value.activeWorkerTaskId !== undefined && typeof value.activeWorkerTaskId !== "string") return false;
  if (value.activeWorkerSessionId !== undefined && typeof value.activeWorkerSessionId !== "string") return false;
  if (value.lastSummary !== undefined && typeof value.lastSummary !== "string") return false;
  if (value.summaryBoundaryMessageId !== undefined && typeof value.summaryBoundaryMessageId !== "string") return false;
  if (typeof value.cancelRequested !== "boolean") return false;
  if (value.errorReason !== undefined && typeof value.errorReason !== "string") return false;
  if (value.consecutiveStaleRounds !== undefined && !isFiniteNumber(value.consecutiveStaleRounds)) return false;
  if (!isFiniteNumber(value.startedAt) || !isFiniteNumber(value.updatedAt) || !isFiniteNumber(value.roundStartedAt)) return false;
  if (!isFiniteNumber(value.schemaVersion)) return false;
  if (value.rounds !== undefined) {
    if (!Array.isArray(value.rounds)) return false;
    if (!value.rounds.every((round) => isRecord(round)
      && isFiniteNumber(round.round)
      && typeof round.workerTaskId === "string"
      && typeof round.workerSessionId === "string"
      && isFiniteNumber(round.startedAt)
      && (round.completedAt === undefined || isFiniteNumber(round.completedAt))
      && (round.durationMs === undefined || isFiniteNumber(round.durationMs))
      && (round.status === "running" || round.status === "completed" || round.status === "error" || round.status === "cancelled"))) return false;
  }
  return true;
}

function isFileShape(value: unknown): value is FileShape {
  if (!isRecord(value)) return false;
  if (typeof value.version !== "number" || !Number.isInteger(value.version)) return false;
  if (value.version < 1 || value.version > 3) return false;
  if (!Array.isArray(value.loops)) return false;
  return value.loops.every((entry) => isRecord(entry)
    && typeof entry.id === "string"
    && entry.id.length > 0
    && isLoopStateShape(entry.state));
}

export class LoopStore {
  private directory: string;
  private dirHash: string;

  // ── Debounce fields ─────────────────────────────────────────────────────
  /** Serialized snapshot of the last requested save (immune to later map mutation). */
  private _latestContent: string | null = null;
  private _dirty = false;
  private _debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _resolveFns: Array<() => void> = [];
  private _writeSeq = 0;
  private _committedSeq = 0;

  constructor(directory: string) {
    this.directory = directory;
    this.dirHash = shortHash(directory);
  }

  private statePath(): string {
    return join(this.directory, ".rolebox", "state", `loops-${this.dirHash}.json`);
  }

  private toFile(loops: Map<string, LoopState>): string {
    const entries = [...loops].map(([id, state]) => ({ id, state }));
    return JSON.stringify({ version: 3, loops: entries } satisfies FileShape, null, 2);
  }

  /**
   * Debounced save: stores the latest loops reference, sets dirty flag,
   * and restarts a 200ms timer. When the timer fires, the I/O is performed
   * and all pending promises are resolved.
   *
   * Multiple rapid calls are coalesced into a single I/O operation.
   */
  async save(loops: Map<string, LoopState>): Promise<void> {
    let content: string;
    try {
      // Snapshot at call time: callers may clear or mutate the live map
      // before the debounced timer fires (notably during shutdown).
      content = this.toFile(loops);
    } catch (err) {
      log.warn("LoopStore.save failed to serialize state", err);
      return;
    }
    this._latestContent = content;
    this._dirty = true;

    // Clear any existing timer — restart the 200ms window
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
    }

    return new Promise<void>((resolve) => {
      this._resolveFns.push(resolve);

      this._debounceTimer = setTimeout(async () => {
        this._debounceTimer = null;
        if (this._dirty && this._latestContent !== null) {
          this._dirty = false;
          try {
            await this._doSave(this._latestContent, ++this._writeSeq);
          } catch {
            // Best-effort — errors are logged inside _doSave
          }
        }
        this._flushResolves();
      }, 200);
      (this._debounceTimer as unknown as { unref?: () => void }).unref?.();
    });
  }

  /** Resolve all pending save promises. */
  private _flushResolves(): void {
    const fns = this._resolveFns;
    this._resolveFns = [];
    for (const fn of fns) {
      fn();
    }
  }

  private async _doSave(content: string, seq: number): Promise<void> {
    let tmp: string | undefined;
    try {
      const path = this.statePath();
      mkdirSync(dirname(path), { recursive: true });
      tmp = uniqueTmpPath(path);
      await writeFile(tmp, content, "utf-8");
      if (seq < this._committedSeq) {
        try { unlinkSync(tmp); } catch {}
        tmp = undefined;
        return;
      }
      renameSync(tmp, path);
      tmp = undefined;
      this._committedSeq = Math.max(this._committedSeq, seq);
    } catch (err) {
      if (tmp) { try { unlinkSync(tmp); } catch {} }
      log.warn("LoopStore._doSave failed", err);
    }
  }

  private writeSyncContent(content: string, seq: number): void {
    let tmp: string | undefined;
    try {
      const path = this.statePath();
      mkdirSync(dirname(path), { recursive: true });
      tmp = uniqueTmpPath(path);
      writeFileSync(tmp, content, { encoding: "utf-8", flag: "wx" });
      renameSync(tmp, path);
      tmp = undefined;
      this._committedSeq = Math.max(this._committedSeq, seq);
    } catch (err) {
      if (tmp) { try { unlinkSync(tmp); } catch {} }
      log.warn("LoopStore.saveSync failed", err);
    }
  }

  saveSync(loops: Map<string, LoopState>): void {
    let content: string;
    try {
      content = this.toFile(loops);
    } catch (err) {
      log.warn("LoopStore.saveSync failed to serialize state", err);
      return;
    }
    this._latestContent = content;
    this._dirty = false;
    this.writeSyncContent(content, ++this._writeSeq);
  }

  load(): Map<string, LoopState> | null {
    let raw: string;
    try {
      raw = readFileSync(this.statePath(), "utf-8");
    } catch {
      return null;
    }

    try {
      const parsedUnknown = JSON.parse(raw) as unknown;
      if (!isFileShape(parsedUnknown)) return null;
      const parsed = parsedUnknown;
      const needsMigration = parsed.version < 3;
      const out = new Map<string, LoopState>();
      for (const entry of parsed.loops) {
        if (needsMigration) {
          const state = entry.state;
          state.parentLoopId = state.parentLoopId ?? undefined;
          state.consecutiveStaleRounds = state.consecutiveStaleRounds ?? undefined;
          state.objective = state.objective ?? undefined;
          state.promptFingerprint = state.promptFingerprint ?? undefined;
          state.schemaVersion = 3;
        }
        out.set(entry.id, entry.state);
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * Reconcile persisted loops against dispatch task state after a restart.
   *
   * For each non-terminal loop with an active worker task, queries dispatch
   * state to decide the correct recovery action. Terminal loops are pruned.
   *
   * @returns The mutated `loadedLoops` map (same reference) with recovery applied.
   */
  async reconcile(
    loadedLoops: Map<string, LoopState>,
    getWorkerState: (taskId: string) => Promise<WorkerTaskState>,
  ): Promise<Map<string, LoopState>> {
    const toRemove: string[] = [];

    for (const [id, state] of loadedLoops) {
      if (isTerminalPhase(state.phase)) {
        toRemove.push(id);
        continue;
      }

      if (!state.activeWorkerTaskId) {
        state.phase = "interrupted";
        state.errorReason = "No active worker task — interrupted during restart";
        state.updatedAt = Date.now();
        continue;
      }

      let workerState: WorkerTaskState;
      try {
        workerState = await getWorkerState(state.activeWorkerTaskId);
      } catch {
        state.phase = "interrupted";
        state.errorReason = "Worker task state lookup failed during restart";
        state.updatedAt = Date.now();
        continue;
      }

      if (!workerState.exists) {
        state.phase = "interrupted";
        state.errorReason = "Worker task lost during restart";
        state.updatedAt = Date.now();
        continue;
      }

      switch (workerState.status) {
        case "completed":
          state.phase = "summarizing";
          break;
        case "running":
        case "pending":
        case "awaiting_approval":
          // awaiting_approval is a HITL pause, not a terminal worker outcome:
          // keep the loop waiting for the approve/reject terminal transition.
          state.phase = "awaiting_worker";
          break;
        default:
          state.phase = "interrupted";
          state.errorReason = `Worker task state: ${workerState.status}`;
      }
      state.updatedAt = Date.now();
    }

    for (const id of toRemove) {
      loadedLoops.delete(id);
    }

    return loadedLoops;
  }

  /**
   * Clean up the pending debounce timer. Should be called when the store
   * is being disposed to prevent stale timer callbacks.
   */
  dispose(): void {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._dirty && this._latestContent !== null) {
      const content = this._latestContent;
      this._dirty = false;
      this.writeSyncContent(content, ++this._writeSeq);
    }
    this._dirty = false;
    this._latestContent = null;
    // Resolve any pending saves so callers don't hang.
    this._flushResolves();
  }
}
