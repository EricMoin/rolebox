/**
 * Persistence layer for per-session recovery state.
 *
 * {@link RecoveryStateStore} manages on-disk recovery state files in the
 * project's `.rolebox/state/` directory — the same location used by the loop,
 * dispatch, and graph stores. Each session gets its own file keyed by session
 * ID (`recovery-${encodeURIComponent(sessionID)}.json`).
 *
 * Writes replace the target with an atomic rename (no pre-rename unlink), so
 * readers never observe a missing or partially written state file. Async
 * writes are serialized per session and generation-guarded: a superseded
 * write aborts before its rename, and read-modify-write helpers mutate the
 * pending in-memory state instead of re-reading a stale file.
 *
 * @module recovery/state
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteSync, renameWithReplacement, uniqueTmpPath } from "../function/fs-util.ts";
import { stateDirFor } from "../utils/state-paths.ts";
import { createSubLogger } from "../logger.ts";
import type { RecoveryState, RecoveryAttempt } from "./types.ts";

const log = createSubLogger("recovery:state");

/** Default retention for persisted per-session recovery state files (7 days). */
export const DEFAULT_RECOVERY_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

function cloneState(state: RecoveryState): RecoveryState {
  return structuredClone(state);
}

function emptyState(sessionID: string): RecoveryState {
  return {
    sessionID,
    attempts: [],
    activeChains: {},
    metrics: {
      totalAttempts: 0,
      successfulRecoveries: 0,
      abortedChains: 0,
      exhaustedChains: 0,
      byCategory: {},
      byStrategy: {},
      errorTypeFrequency: {},
    },
  };
}

/**
 * File-backed store for per-session recovery state.
 *
 * Supports both async fire-and-forget writes (`save`) and synchronous writes
 * (`saveSync`) for use during shutdown or critical sections where the async
 * path may not have flushed yet. A dirty-map tracks pending async writes and
 * can be drained via `flushSync`; a failed write leaves the state dirty so a
 * later flush can retry it.
 */
export class RecoveryStateStore {
  private workspaceDir: string;
  private dirty: Map<string, RecoveryState> = new Map();
  /**
   * Latest state per session while a write is pending/in flight. Needed to
   * repair the target if a superseded async rename lands after a sync write or
   * delete; entries are released once no write remains.
   */
  private latest: Map<string, RecoveryState> = new Map();
  /** Serialized write chain per session so commits cannot reorder. */
  private writeChains: Map<string, Promise<void>> = new Map();
  private inFlight: Map<string, number> = new Map();
  /**
   * Monotonic write generation per session. Every write intent (save,
   * saveSync, flushSync via saveSync, delete) bumps it; an in-flight async
   * write whose captured generation is stale aborts before its rename, so a
   * superseded write can never clobber newer on-disk state.
   */
  private writeGen: Map<string, number> = new Map();
  private lastExpirySweepAt = 0;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  /** Bump and return the next write generation for `sessionID`. */
  private nextWriteGen(sessionID: string): number {
    const next = (this.writeGen.get(sessionID) ?? 0) + 1;
    this.writeGen.set(sessionID, next);
    return next;
  }

  /**
   * Drop generation/chain bookkeeping once a session has no pending or
   * in-flight write and no retained transient state. Keeps long-lived hosts
   * from accumulating one map entry per historical session.
   */
  private releaseSessionIfIdle(sessionID: string): void {
    if (this.inFlight.has(sessionID) || this.dirty.has(sessionID) || this.latest.has(sessionID)) return;
    this.writeChains.delete(sessionID);
    this.writeGen.delete(sessionID);
  }

  /** Resolve the on-disk path for a given session's recovery state file. */
  private filePath(sessionID: string): string {
    // encodeURIComponent keeps normal IDs byte-identical while encoding path
    // separators, traversal segments and control characters into one filename.
    return join(stateDirFor(this.workspaceDir), `recovery-${encodeURIComponent(sessionID)}.json`);
  }

  private loadDisk(sessionID: string): RecoveryState | null {
    try {
      const fp = this.filePath(sessionID);
      if (!existsSync(fp)) return null;
      const data = readFileSync(fp, "utf-8");
      return JSON.parse(data) as RecoveryState;
    } catch (err) {
      log.debug("Failed to load recovery state", { sessionID, err });
      return null;
    }
  }

  /**
   * Load recovery state for a session from disk (or the pending in-memory
   * state when a write has not landed yet).
   *
   * Returns `null` when no state file exists or when the file cannot be
   * parsed — the caller treats this as "no prior recovery state".
   */
  load(sessionID: string): RecoveryState | null {
    const pending = this.dirty.get(sessionID);
    if (pending) return cloneState(pending);
    const loaded = this.loadDisk(sessionID);
    return loaded ? cloneState(loaded) : null;
  }

  /**
   * Persist recovery state asynchronously (fire-and-forget).
   *
   * The write is recorded in the dirty map and scheduled. Callers that need
   * guarantees about durability before proceeding should use {@link saveSync}
   * or {@link flushSync}.
   */
  save(sessionID: string, state: RecoveryState): void {
    const snapshot = cloneState(state);
    this.latest.set(sessionID, snapshot);
    this.dirty.set(sessionID, snapshot);
    const gen = this.nextWriteGen(sessionID);
    const content = JSON.stringify(snapshot, null, 2);
    const inFlight = (this.inFlight.get(sessionID) ?? 0) + 1;
    this.inFlight.set(sessionID, inFlight);

    const previous = this.writeChains.get(sessionID) ?? Promise.resolve();
    let task: Promise<void>;
    task = previous
      .then(() => this.writeAsync(sessionID, content, gen))
      .catch((err) => {
        log.debug("Failed to save recovery state", { sessionID, err });
      })
      .finally(() => {
        const remaining = (this.inFlight.get(sessionID) ?? 1) - 1;
        if (remaining > 0) {
          this.inFlight.set(sessionID, remaining);
        } else {
          this.inFlight.delete(sessionID);
          if (this.writeChains.get(sessionID) === task) this.writeChains.delete(sessionID);
          if (!this.dirty.has(sessionID)) this.latest.delete(sessionID);
          this.releaseSessionIfIdle(sessionID);
        }
      });
    this.writeChains.set(sessionID, task);
  }

  /**
   * Internal async writer. Stages the content into a per-write unique temp
   * file, then — before committing the rename — aborts (discarding the temp
   * file) if a newer write for the same session has superseded this one. A
   * rename that was already in flight when a newer intent landed is repaired
   * from the latest pending state afterwards.
   */
  private async writeAsync(sessionID: string, content: string, gen: number): Promise<void> {
    const fp = this.filePath(sessionID);
    const tmp = uniqueTmpPath(fp);
    try {
      await mkdir(dirname(fp), { recursive: true });
      await writeFile(tmp, content, "utf-8");
      if (gen < (this.writeGen.get(sessionID) ?? 0)) {
        await rm(tmp, { force: true });
        return;
      }
      await renameWithReplacement(tmp, fp);
      if (gen < (this.writeGen.get(sessionID) ?? 0)) {
        await this.repairLatest(sessionID, fp);
        return;
      }
      this.dirty.delete(sessionID);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => { /* best effort */ });
      // Keep dirty/latest so flushSync or a later save can retry the write.
      log.debug("Failed to save recovery state", { sessionID, err });
    }
  }

  /** Re-apply the newest intent after a stale async rename won the race. */
  private async repairLatest(sessionID: string, fp: string): Promise<void> {
    const latest = this.latest.get(sessionID);
    if (!latest) {
      try { rmSync(fp, { force: true }); } catch { /* best effort */ }
      return;
    }
    try {
      atomicWriteSync(fp, JSON.stringify(latest, null, 2));
    } catch (err) {
      log.debug("Failed to repair recovery state", { sessionID, err });
    }
  }

  /** Synchronous write used by saveSync/flushSync; returns success. */
  private writeSyncInternal(sessionID: string, state: RecoveryState): boolean {
    const snapshot = cloneState(state);
    this.latest.set(sessionID, snapshot);
    this.dirty.set(sessionID, snapshot);
    const gen = this.nextWriteGen(sessionID);
    try {
      atomicWriteSync(this.filePath(sessionID), JSON.stringify(snapshot, null, 2));
      if (gen >= (this.writeGen.get(sessionID) ?? 0)) {
        this.dirty.delete(sessionID);
        if (!this.inFlight.has(sessionID)) this.latest.delete(sessionID);
        this.releaseSessionIfIdle(sessionID);
      }
      return true;
    } catch (err) {
      log.debug("Failed to saveSync recovery state", { sessionID, err });
      return false;
    }
  }

  /**
   * Persist recovery state synchronously.
   *
   * Guarantees the successful write is on disk before returning. Use during
   * shutdown, process-exit handlers, or critical-path sections where an
   * incomplete write would corrupt recovery continuity. A failed write keeps
   * the state pending for flushSync.
   */
  saveSync(sessionID: string, state: RecoveryState): void {
    this.writeSyncInternal(sessionID, state);
  }

  /**
   * Record a single recovery attempt and persist the updated state.
   *
   * Automatically deduplicates: if an attempt with the same `timestamp` and
   * `strategy` already exists in the current state, it is not added again.
   * This prevents double-counting when `recordAttempt` is called multiple
   * times for the same logical event (e.g. after a restart before the async
   * write completed).
   *
   * The current state is the pending in-memory state when one exists, so
   * back-to-back calls never lose each other's attempts to an in-flight write.
   */
  recordAttempt(sessionID: string, attempt: RecoveryAttempt): void {
    this.maybeSweepExpired();
    const existing = this.dirty.get(sessionID)
      ?? this.loadDisk(sessionID)
      ?? emptyState(sessionID);

    const isDuplicate = existing.attempts.some(
      (a) => a.timestamp === attempt.timestamp && a.strategy === attempt.strategy,
    );
    if (!isDuplicate) {
      existing.attempts.push(attempt);
    }
    this.save(sessionID, existing);
  }

  /**
   * Update the state of an active recovery chain in-place.
   *
   * Merges the provided fields into the chain's current state, creating the
   * chain entry if it does not yet exist. The full state is persisted after
   * each update.
   */
  updateChainState(
    sessionID: string,
    chainKey: string,
    update: { currentStep?: number; startTime?: number; totalAttempts?: number },
  ): void {
    this.maybeSweepExpired();
    const existing = this.dirty.get(sessionID)
      ?? this.loadDisk(sessionID)
      ?? emptyState(sessionID);
    const current = existing.activeChains[chainKey] ?? {
      currentStep: 0,
      startTime: Date.now(),
      totalAttempts: 0,
    };
    existing.activeChains[chainKey] = { ...current, ...update };
    this.save(sessionID, existing);
  }

  /**
   * Remove the recovery state file for a session from disk.
   *
   * Silently succeeds when no file exists. Pending state is dropped and the
   * generation is bumped so an in-flight async write repairs the deletion
   * instead of recreating the file.
   */
  delete(sessionID: string): void {
    this.nextWriteGen(sessionID);
    this.dirty.delete(sessionID);
    this.latest.delete(sessionID);
    try {
      const fp = this.filePath(sessionID);
      if (existsSync(fp)) rmSync(fp, { force: true });
    } catch {
      // Silently ignore — nothing to clean up
    }
    this.releaseSessionIfIdle(sessionID);
  }

  /** Throttled background prune of old per-session state files. */
  private maybeSweepExpired(now: number = Date.now()): void {
    if (now - this.lastExpirySweepAt < EXPIRY_SWEEP_INTERVAL_MS) return;
    this.lastExpirySweepAt = now;
    try {
      this.cleanupExpired(DEFAULT_RECOVERY_STATE_TTL_MS, now);
    } catch {
      // Best-effort sweep — never break recovery on a scan failure.
    }
  }

  /**
   * Remove persisted recovery state files whose mtime is older than `ttlMs`.
   * Sessions with pending or in-flight writes are skipped. Returns removed count.
   */
  cleanupExpired(
    ttlMs: number = DEFAULT_RECOVERY_STATE_TTL_MS,
    now: number = Date.now(),
  ): number {
    const dir = stateDirFor(this.workspaceDir);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return 0;
    }
    const cutoff = now - Math.max(ttlMs, 0);
    let removed = 0;
    for (const name of names) {
      if (!name.startsWith("recovery-") || !name.endsWith(".json")) continue;
      const encoded = name.slice("recovery-".length, -".json".length);
      let sessionID: string;
      try {
        sessionID = decodeURIComponent(encoded);
      } catch {
        continue;
      }
      if (this.dirty.has(sessionID) || this.latest.has(sessionID) || this.inFlight.has(sessionID)) {
        continue;
      }
      const fp = join(dir, name);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(fp).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs >= cutoff) continue;
      try {
        rmSync(fp, { force: true });
      } catch {
        continue;
      }
      removed++;
      this.writeChains.delete(sessionID);
      this.writeGen.delete(sessionID);
    }
    return removed;
  }

  /**
   * Drain all pending async writes synchronously.
   *
   * Call before shutdown, process-exit, or any point where in-flight async
   * writes must not be lost. Each session's generation is bumped (via
   * {@link saveSync}) so the still-running async writes for those sessions
   * abort as superseded instead of overwriting the flushed state. Failed
   * writes stay pending for a later flush.
   */
  flushSync(): void {
    for (const [sessionID, state] of [...this.dirty]) {
      this.writeSyncInternal(sessionID, state);
    }
  }

  /**
   * Load all persisted recovery states from disk.
   *
   * Because recovery state files are discovered per-session ID via explicit
   * calls to {@link load}, this method is primarily a hook for startup
   * recovery where the set of known session IDs is provided externally.
   *
   * Currently returns an empty map — callers should use {@link load} per
   * session ID instead.
   */
  loadAll(): Map<string, RecoveryState> {
    return new Map();
  }
}
