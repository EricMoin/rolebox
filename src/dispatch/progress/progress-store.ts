import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import {
  renameWithReplacement,
  renameWithReplacementSync,
  uniqueTmpPath,
} from "../../function/fs-util.ts";
import type { ProgressEvent, ProgressStore } from "../types.progress.ts";
import {
  ManagedInterval,
  cancelKeyedTimeout,
  clearKeyedTimeouts,
  scheduleKeyedTimeout,
} from "../core/timer-utils.ts";
import { debugLog } from "../core/debug-log.ts";
import {
  DEFAULT_PROGRESS_TTL_MS,
  MAX_PROGRESS_EVENTS_PER_TASK,
  GLOBAL_SWEEP_INTERVAL_MS,
} from "../config.ts";

/**
 * Encode a public task ID into a single safe filename component.
 *
 * Plain identifiers (`A-Z a-z 0-9 _ -`) keep the historical filename layout;
 * anything else (path separators, dots, control characters, unicode) is
 * percent-encoded so a caller-supplied task ID can never escape the progress
 * directory.
 */
function encodeTaskIdForFile(taskId: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(taskId)) return taskId;
  return encodeURIComponent(taskId).replace(
    /[.!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * In-memory progress event store with optional disk spill for crash recovery.
 *
 * Events are stored per task in a ring buffer capped at MAX_PROGRESS_EVENTS_PER_TASK
 * (oldest events are dropped when the buffer is full).
 *
 * Disk writes are debounced (5 s per task) to avoid excessive I/O.
 * Files are written to `.rolebox/state/progress/{taskId}.json` using the
 * atomic write pattern (unique .tmp, then rename); clearing a task deletes
 * its file rather than leaving an empty array behind.
 */
export class InMemoryProgressStore implements ProgressStore {
  private store = new Map<string, ProgressEvent[]>();
  private directory: string;
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per-task write generation: a stale async write must not overwrite a newer one. */
  private generations = new Map<string, number>();
  /** Async writes currently in flight per task (used to release generation bookkeeping). */
  private inFlightWrites = new Map<string, number>();
  private readonly DEBOUNCE_MS = 5_000;

  /** Optional periodic sweeper timer. */
  private sweeper: ManagedInterval | undefined;

  constructor(directory: string) {
    this.directory = directory;
  }

  // ── ProgressStore interface ──────────────────────────────────────

  addProgressEvent(taskId: string, event: ProgressEvent): void {
    let events = this.store.get(taskId);
    if (!events) {
      events = [];
      this.store.set(taskId, events);
    }

    // Ring buffer: drop oldest when at capacity
    if (events.length >= MAX_PROGRESS_EVENTS_PER_TASK) {
      events.shift();
    }

    events.push(event);
    this.bumpGeneration(taskId);
    this.schedulePersist(taskId);
  }

  getProgressStream(taskId: string, since?: string): ProgressEvent[] {
    const events = this.store.get(taskId);
    if (!events) return [];

    if (since !== undefined) {
      return events.filter((e) => e.timestamp > since);
    }
    return [...events];
  }

  clearProgress(taskId: string): void {
    this.store.delete(taskId);
    this.cancelPersist(taskId);
    this.bumpGeneration(taskId);
    // Remove the on-disk file instead of leaving an empty `[]` artifact behind.
    this.removeDiskFile(taskId);
    this.releaseGenerationIfIdle(taskId);
  }

  cleanupExpired(ttlMs: number = DEFAULT_PROGRESS_TTL_MS): void {
    const cutoff = Date.now() - ttlMs;
    const cutoffStr = new Date(cutoff).toISOString();

    for (const [taskId, events] of this.store.entries()) {
      const filtered = events.filter((e) => e.timestamp >= cutoffStr);

      if (filtered.length === 0) {
        // No remaining events — remove the task entirely
        this.store.delete(taskId);
        this.cancelPersist(taskId);
        this.bumpGeneration(taskId);
        this.removeDiskFile(taskId);
        this.releaseGenerationIfIdle(taskId);
      } else if (filtered.length < events.length) {
        // Some events expired — update and persist
        this.store.set(taskId, filtered);
        this.bumpGeneration(taskId);
        this.schedulePersist(taskId);
      }
      // else: nothing expired — no-op
    }
  }

  // ── Directory management ─────────────────────────────────────────

  /** Update the base directory (used when DispatchManager.setStoreDirectory is called). */
  setDirectory(directory: string): void {
    this.directory = directory;
  }

  // ── Sweeper lifecycle ────────────────────────────────────────────

  /**
   * Start a periodic cleanup sweeper that removes expired events.
   * Uses the global sweep interval from config.
   */
  startSweeper(): void {
    if (this.sweeper) return;
    const sweeper = new ManagedInterval({
      intervalMs: GLOBAL_SWEEP_INTERVAL_MS,
      onTick: () => {
        this.cleanupExpired(DEFAULT_PROGRESS_TTL_MS);
      },
      onError: (err) => {
        debugLog("progress", "*", `sweeper failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    });
    sweeper.start();
    this.sweeper = sweeper;
  }

  /** Stop the periodic sweeper. */
  stopSweeper(): void {
    if (this.sweeper) {
      this.sweeper.stop();
      this.sweeper = undefined;
    }
  }

  /** True while the periodic cleanup sweeper timer is armed. */
  isSweeping(): boolean {
    return this.sweeper?.isActive() ?? false;
  }

  // ── Test accessors ───────────────────────────────────────────────

  /**
   * Teardown: stop the periodic sweeper, flush every pending debounced write
   * through flushSync(), cancel remaining debounce handles, and clear
   * in-memory bookkeeping. After this returns no debounced or sweeper write
   * can fire — the store is inert until a new event is added.
   */
  dispose(): void {
    this.stopSweeper();
    this.flushSync();
    clearKeyedTimeouts(this.debounceTimers);
    this.store.clear();
    this.generations.clear();
    this.inFlightWrites.clear();
  }

  /** Exposed for testing: force-flush all pending debounced writes synchronously. */
  flushSync(): void {
    for (const [taskId] of this.debounceTimers) {
      this.cancelPersist(taskId);
      const events = this.store.get(taskId);
      if (events) {
        // Invalidate any older async write so it cannot land after this sync write.
        this.bumpGeneration(taskId);
        this.persistTaskSync(taskId, events);
      }
    }
  }

  /** Exposed for testing: access the in-memory map size. */
  get taskCount(): number {
    return this.store.size;
  }

  // ── Private helpers ──────────────────────────────────────────────

  private getProgressPath(taskId: string): string {
    return join(this.directory, ".rolebox", "state", "progress", `${encodeTaskIdForFile(taskId)}.json`);
  }

  private bumpGeneration(taskId: string): number {
    const next = (this.generations.get(taskId) ?? 0) + 1;
    this.generations.set(taskId, next);
    return next;
  }

  /** Drop generation bookkeeping once the task is cleared and no async write is in flight. */
  private releaseGenerationIfIdle(taskId: string): void {
    if (this.inFlightWrites.has(taskId)) return;
    if (this.store.has(taskId) || this.debounceTimers.has(taskId)) return;
    this.generations.delete(taskId);
  }

  private beginAsyncWrite(taskId: string): void {
    this.inFlightWrites.set(taskId, (this.inFlightWrites.get(taskId) ?? 0) + 1);
  }

  private endAsyncWrite(taskId: string): void {
    const remaining = (this.inFlightWrites.get(taskId) ?? 1) - 1;
    if (remaining > 0) {
      this.inFlightWrites.set(taskId, remaining);
    } else {
      this.inFlightWrites.delete(taskId);
      this.releaseGenerationIfIdle(taskId);
    }
  }

  private schedulePersist(taskId: string): void {
    scheduleKeyedTimeout(this.debounceTimers, taskId, this.DEBOUNCE_MS, () => {
      this.persistTask(taskId).catch(() => {
        // Non-critical — disk spill is best-effort
      });
    });
  }

  private cancelPersist(taskId: string): void {
    cancelKeyedTimeout(this.debounceTimers, taskId);
  }

  private async persistTask(taskId: string): Promise<void> {
    const events = this.store.get(taskId);
    if (!events) return;
    await this.writeAtomically(taskId, events);
  }

  private persistTaskSync(taskId: string, events: ProgressEvent[]): void {
    this.writeAtomicallySync(taskId, events);
  }

  private async writeAtomically(taskId: string, events: ProgressEvent[]): Promise<void> {
    const path = this.getProgressPath(taskId);
    const dir = dirname(path);
    // Capture generation and mark the write in-flight synchronously, before
    // the first await, so a concurrent clear/update always invalidates it.
    this.beginAsyncWrite(taskId);
    const generation = this.generations.get(taskId) ?? 0;
    const json = JSON.stringify(events);
    const tmp = uniqueTmpPath(path);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, json, { encoding: "utf-8", flag: "wx" });
      if (generation !== (this.generations.get(taskId) ?? 0)) {
        await unlink(tmp).catch(() => {});
        return;
      }
      await renameWithReplacement(tmp, path);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    } finally {
      this.endAsyncWrite(taskId);
    }
  }

  private writeAtomicallySync(taskId: string, events: ProgressEvent[]): void {
    const path = this.getProgressPath(taskId);
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });

    const json = JSON.stringify(events);
    const tmp = uniqueTmpPath(path);
    try {
      writeFileSync(tmp, json, { encoding: "utf-8", flag: "wx" });
      renameWithReplacementSync(tmp, path);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  private removeDiskFile(taskId: string): void {
    const path = this.getProgressPath(taskId);
    try {
      unlinkSync(path);
    } catch {
      // File may not exist
    }
  }
}
