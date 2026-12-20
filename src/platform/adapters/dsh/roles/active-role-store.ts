/**
 * ActiveRoleStore — per-workspace, session-keyed, versioned JSON sidecar for
 * the dsh active-role selection.
 *
 * sidecar remedy: active-role durability moves off the dsh session event log
 * (whose unknown `rolebox/active-role` envelope rc.6 persistence refuses to
 * reload — see `role-switcher.ts`) into a rolebox-owned file under
 * `.rolebox/state`. The file is named `activerole-<dirHash>.json`, matching the
 * canonical state-file naming in `src/utils/state-paths.ts` and the sibling
 * stores (FunctionRuntimeStore `fnstate-`, LoopStore `loops-`).
 *
 * Shape: `{ version: 1; sessions: [{ sessionId, roleId, updatedAt }] }`.
 * `roleId: null` records an explicit clear back to the base agent (distinct
 * from a session that was never written).
 *
 * Multi-process safety: the file is shared, not private. `src/entries/dsh.ts`
 * builds the store from `process.cwd()`, so two dsh web processes serving the
 * same workspace resolve to the same path — and a whole-map write from either
 * one used to erase the sessions the other had just added. Therefore:
 *   - **every write is a read-merge-write while holding a cross-process lock.**
 *     The lock is the existence of `<statePath>.lock`, created with
 *     `openSync(path, "wx", 0o600)`. Under it, the current file is read with the
 *     same tolerant parser `load()` uses, the caller's entries are merged in by
 *     `sessionId` (the larger `updatedAt` wins; the caller wins a tie, so a
 *     repeated save in one process still lands last), disk-only entries are
 *     kept, and the `maxSessions` cap is applied newest-first before writing.
 *   - the locked section is **fully synchronous on both paths** — the merge
 *     read and the replace happen with no `await` between them, and the lock is
 *     released in the same tick. Holding a file lock across a promise boundary
 *     deadlocks this process against itself: a sibling `saveSync` blocks the
 *     event loop while spinning, so the async holder can never be resumed to
 *     release, and both end up writing from stale reads. The lock is therefore
 *     held for microseconds and always released in a `finally`.
 *   - the lock file records its owner token. Releasing (or breaking) a lock
 *     only removes the file after verifying/isolating the exact file it
 *     judged: a stale lock is atomically renamed to a unique quarantine name
 *     before deletion, and a fresh lock that raced into that rename is put
 *     back rather than deleted; the releasing writer verifies its token first.
 *   - the wait is **bounded**, because one caller is a shutdown path: async
 *     writes retry every 10ms for ~2s, `saveSync` spins up to ~250ms (only ever
 *     waiting on another PROCESS, now that a same-process holder cannot be
 *     preempted mid-write), and a lock file older than 10s belongs to a writer
 *     that is not coming back, so it is taken over (rename to quarantine, then
 *     retry). A caller that exhausts its wait proceeds unlocked rather than
 *     dropping its data; the merge narrows that window to one read.
 *   - the write itself is **one atomic replace**: a unique temp sibling is
 *     renamed over the target, so a concurrent reader sees the old file or the
 *     new one and never a moment with no file. The shared `atomicWriteSync`
 *     helper is deliberately not used — it unlinks the target first, which is
 *     exactly that no-file window.
 *   - `load()` takes no lock: readers only ever see a whole file, so an unlocked
 *     read is safe and a stalled writer cannot block a reader.
 *
 * Behaviour mirrors the house stores:
 *   - `load()` fails soft — missing/corrupt/out-of-range files return `null`
 *   - version-range migration: files older than the current schema version are
 *     normalized forward instead of rejected; unknown future versions are
 *     rejected (return `null`)
 *   - `prune()` applies a TTL and a per-file session cap in memory
 *   - `load()` prunes on every read (TTL + cap) so the file cannot grow without
 *     bound; when a live-session census (`ctx.sessions.list()` mapped to ids)
 *     is supplied, a still-live session is protected from TTL eviction even
 *     when its entry is old — an entry is evicted only when it is BOTH absent
 *     from the census AND older than the TTL
 *   - **never delete on `session/disposed`** — disposal is memory eviction, not
 *     permanent deletion (`dsh-session/lib/types/index.d.ts:54`); a disposed
 *     session may be reloaded later. This store registers no session-lifecycle
 *     handler and evicts only lazily via TTL/cap at load time.
 *
 * The store is workspace-scoped: the caller passes the workspace directory.
 * This module (and its split helpers ./active-role-types.ts,
 * ./active-role-file.ts, ./active-role-lock.ts, ./active-role-prune.ts) does
 * NOT import `@deepseek-ai/*` (or any OpenCode host package).
 *
 * @module
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { shortHash } from "../../../../utils/state-paths.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import {
  breakStaleLockFile,
  releaseLockFile,
  tryLockFile,
  type HeldLock,
} from "./active-role-lock.ts";
import {
  readActiveRoleFile,
  replaceActiveRoleFileSync,
  serializeActiveRoleFile,
} from "./active-role-file.ts";
import { applySessionCap, pruneActiveRoleEntries } from "./active-role-prune.ts";
import {
  DEFAULT_ACTIVE_ROLE_MAX_SESSIONS,
  DEFAULT_ACTIVE_ROLE_TTL_MS,
  type ActiveRoleEntry,
  type ActiveRoleStoreOptions,
} from "./active-role-types.ts";

export {
  ACTIVE_ROLE_STORE_VERSION,
  ACTIVE_ROLE_STORE_MIN_VERSION,
  DEFAULT_ACTIVE_ROLE_MAX_SESSIONS,
  DEFAULT_ACTIVE_ROLE_TTL_MS,
} from "./active-role-types.ts";
export type { ActiveRoleEntry, ActiveRoleStoreOptions } from "./active-role-types.ts";

const log = createSubLogger("active-role-store");

/** Suffix of the cross-process write lock guarding a state file. */
const LOCK_SUFFIX = ".lock";

/** Retry interval while an async write waits for the cross-process lock. */
const LOCK_RETRY_MS = 10;

/** Bounded wait for the cross-process lock on the async path. */
const LOCK_ASYNC_TIMEOUT_MS = 2_000;

/**
 * Bounded wait for the cross-process lock on the synchronous path. `saveSync`
 * runs from flush/shutdown handlers, so it must finish even when another
 * process is wedged; a busy spin keeps it independent of any timer/event loop
 * that may already be torn down. Short because the holder's critical section is
 * synchronous (a read, a write and a rename): a live writer never needs more
 * than that, so time spent here means a wedged process, and shutdown should not
 * pay a second for it.
 */
const LOCK_SYNC_TIMEOUT_MS = 250;

/**
 * Workspace-scoped store for dsh active-role selections.
 *
 * Construct with the workspace directory; all instances for the same physical
 * directory resolve to the same state file.
 */
export class ActiveRoleStore {
  private readonly directory: string;
  private readonly dirHash: string;
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  /** Census provider configured at construction; see ActiveRoleStoreOptions.liveSessionIds. */
  private readonly liveSessionIds?: Iterable<string> | (() => Iterable<string>);

  /** Serializes async saves so a later write never interleaves an earlier one. */
  private _lock: Promise<void> = Promise.resolve();

  /**
   * @param directory - Workspace directory (the `.rolebox/state` file lives under it).
   * @param options   - Optional prune defaults (TTL, cap, live-session census).
   */
  constructor(directory: string, options: ActiveRoleStoreOptions = {}) {
    this.directory = directory;
    this.dirHash = shortHash(directory);
    this.ttlMs = options.ttlMs ?? DEFAULT_ACTIVE_ROLE_TTL_MS;
    this.maxSessions = options.maxSessions ?? DEFAULT_ACTIVE_ROLE_MAX_SESSIONS;
    this.liveSessionIds = options.liveSessionIds;
  }

  /** Absolute path to the workspace-scoped state file. */
  private statePath(): string {
    return join(this.directory, ".rolebox", "state", `activerole-${this.dirHash}.json`);
  }

  /** Path of the cross-process write lock guarding {@link statePath}. */
  private lockPath(): string {
    return `${this.statePath()}${LOCK_SUFFIX}`;
  }

  /**
   * Persist `sessions`, merged over whatever another process has already
   * written.
   *
   * Async writes are serialized through the in-process `_lock` (so two calls in
   * one process cannot interleave), and the read-merge-write runs under the
   * cross-process lock file so a sibling dsh process's sessions survive. A
   * write failure is logged and swallowed (best-effort).
   */
  async save(sessions: Map<string, ActiveRoleEntry>): Promise<void> {
    this._lock = this._lock.then(
      () => this._doSave(sessions),
      () => this._doSave(sessions),
    );
    return this._lock;
  }

  private async _doSave(sessions: Map<string, ActiveRoleEntry>): Promise<void> {
    try {
      const { target, lockPath } = this.prepareWriteTarget();
      const lock = await this.acquireLock(lockPath);
      this.replaceUnderLock(target, sessions, lock);
    } catch (err) {
      log.warn("ActiveRoleStore._doSave failed", { error: formatError(err) });
    }
  }

  /**
   * Synchronous variant of {@link save}: same read-merge-write under the
   * cross-process lock, with a bounded spin instead of an async wait.
   * Best-effort; failures are logged.
   */
  saveSync(sessions: Map<string, ActiveRoleEntry>): void {
    try {
      const { target, lockPath } = this.prepareWriteTarget();
      const lock = this.acquireLockSync(lockPath);
      this.replaceUnderLock(target, sessions, lock);
    } catch (err) {
      log.warn("ActiveRoleStore.saveSync failed", { error: formatError(err) });
    }
  }

  /** Ensure the state directory exists and return the target + lock paths. */
  private prepareWriteTarget(): { target: string; lockPath: string } {
    const target = this.statePath();
    // The lock lives beside the target, so the directory must exist first.
    mkdirSync(dirname(target), { recursive: true });
    return { target, lockPath: this.lockPath() };
  }

  /** Replace the merged state under an optional lock, releasing it afterward. */
  private replaceUnderLock(
    target: string,
    sessions: Map<string, ActiveRoleEntry>,
    lock: HeldLock | undefined,
  ): void {
    try {
      // Synchronous on purpose: no `await` between the merge read and the
      // replace, so nothing in this process can interleave with the write.
      replaceActiveRoleFileSync(target, serializeActiveRoleFile(this.mergeWithDisk(sessions)));
    } finally {
      if (lock) releaseLockFile(lock);
    }
  }

  /**
   * Merge this caller's map over the entries currently on disk.
   *
   * The disk read is tolerant — a missing, corrupt, or future-version file
   * simply contributes nothing, so the write still lands. For a `sessionId`
   * present on both sides the larger `updatedAt` wins, and the caller wins a
   * tie so a repeated save in one process still lands last. Disk-only entries
   * are kept: they belong to another process and are not this caller's to
   * drop. Finally the `maxSessions` cap is applied newest-first, matching
   * {@link load}'s bound. TTL pruning is deliberately NOT applied here — the
   * caller's map may legitimately still reference an older session, and the
   * load-time prune is the single place that decides expiry.
   *
   * @param incoming - The caller's map (never mutated).
   * @returns The merged map, bounded by the session cap.
   */
  private mergeWithDisk(
    incoming: Map<string, ActiveRoleEntry>,
  ): Map<string, ActiveRoleEntry> {
    const merged = new Map<string, ActiveRoleEntry>();
    const onDisk = this.readEntries();
    if (onDisk !== null) {
      for (const [sessionId, entry] of onDisk) merged.set(sessionId, entry);
    }
    for (const [sessionId, entry] of incoming) {
      const existing = merged.get(sessionId);
      if (existing !== undefined && existing.updatedAt > entry.updatedAt) continue;
      merged.set(sessionId, entry);
    }
    applySessionCap(merged, this.maxSessions);
    return merged;
  }

  /**
   * Wait for the cross-process lock, retrying every {@link LOCK_RETRY_MS} for
   * at most {@link LOCK_ASYNC_TIMEOUT_MS}.
   *
   * @returns The held lock, or `undefined` when the caller proceeds unlocked.
   *   On timeout dropping the save would lose the caller's own entry, while
   *   the unlocked merge-write still preserves everything it read.
   */
  private async acquireLock(lockPath: string): Promise<HeldLock | undefined> {
    const deadline = Date.now() + LOCK_ASYNC_TIMEOUT_MS;
    for (;;) {
      const attempt = tryLockFile(lockPath, log);
      if (attempt.kind === "held") return attempt.lock;
      if (attempt.kind === "failed") return undefined;
      if (breakStaleLockFile(lockPath)) continue;
      if (Date.now() >= deadline) {
        log.warn("ActiveRoleStore lock wait timed out; writing unlocked", { lockPath });
        return undefined;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }

  /**
   * Synchronous counterpart of {@link acquireLock}: a bounded busy spin, so a
   * wedged sibling process cannot hold a flush or shutdown path open. Answers
   * `undefined` after {@link LOCK_SYNC_TIMEOUT_MS}, and the caller proceeds
   * unlocked for the reason given there.
   */
  private acquireLockSync(lockPath: string): HeldLock | undefined {
    const deadline = Date.now() + LOCK_SYNC_TIMEOUT_MS;
    for (;;) {
      const attempt = tryLockFile(lockPath, log);
      if (attempt.kind === "held") return attempt.lock;
      if (attempt.kind === "failed") return undefined;
      if (breakStaleLockFile(lockPath)) continue;
      if (Date.now() >= deadline) {
        log.warn("ActiveRoleStore lock spin timed out; writing unlocked", { lockPath });
        return undefined;
      }
    }
  }

  /**
   * Load the persisted selections, pruning as it reads.
   *
   * Fails soft: a missing file, unreadable file, malformed JSON, or a schema
   * version outside `[MIN, CURRENT]` returns `null` (never throws). A version
   * older than {@link ACTIVE_ROLE_STORE_VERSION} is migrated forward: a
   * missing `roleId` becomes `null` and a missing/invalid `updatedAt` becomes
   * `0`.
   *
   * Lifecycle/GC: the returned map is passed through {@link prune} (TTL + cap)
   * before it is returned, so a file cannot grow without bound across restarts.
   * Passing `liveSessionIds` (from `ctx.sessions.list()`) additionally protects
   * a still-live session from TTL eviction. Pruning is in-memory only: a write
   * merges over the file instead of replacing it, so an expired row leaves the
   * file when the `maxSessions` cap evicts it, not when it expires.
   *
   * @param options - Per-call prune overrides (TTL, cap, live-session census).
   * @returns A session-keyed map, or `null` when nothing usable was read.
   */
  load(options: ActiveRoleStoreOptions = {}): Map<string, ActiveRoleEntry> | null {
    const entries = this.readEntries();
    if (entries === null) return null;
    return this.prune(entries, options);
  }

  /**
   * Read the state file tolerantly and answer its entries, or `null` when
   * nothing usable was read. Shared by {@link load} and the merge inside every
   * write, so a write can never interpret the file differently from a read.
   * Takes no lock: the write side replaces the file atomically, so an unlocked
   * read always sees a whole file.
   */
  private readEntries(): Map<string, ActiveRoleEntry> | null {
    return readActiveRoleFile(this.statePath(), log);
  }

  /**
   * Apply the TTL and session cap in place.
   *
   * An entry is dropped when it is older than `ttlMs` (strictly: kept when
   * `now - updatedAt <= ttlMs`). An `updatedAt` of `0` means "age unknown" (a
   * migrated row with no timestamp) and is never TTL-evicted — only the cap may
   * drop it, so migration stays meaningful. When a live-session census is
   * configured (constructor or per-call `liveSessionIds`), a stale entry whose
   * session is still present in the census is retained: eviction requires the
   * session to be ABSENT from the census AND older than the TTL. This is why a
   * `session/disposed` event must never delete state — a disposed session may
   * still be reloadable, so only the lazy census+TTL pass evicts it.
   *
   * If the survivors exceed `maxSessions`, only the newest `maxSessions` (by
   * `updatedAt`, ties broken by `sessionId`) are kept. Pruning is in-memory
   * only — call {@link save} to persist the result.
   *
   * @param sessions - Map to prune (mutated).
   * @param options  - Per-call overrides for the constructor defaults.
   * @returns The same `sessions` reference, pruned.
   */
  prune(
    sessions: Map<string, ActiveRoleEntry>,
    options: ActiveRoleStoreOptions = {},
  ): Map<string, ActiveRoleEntry> {
    return pruneActiveRoleEntries(
      sessions,
      options,
      { ttlMs: this.ttlMs, maxSessions: this.maxSessions, liveSessionIds: this.liveSessionIds },
      log,
    );
  }
}
