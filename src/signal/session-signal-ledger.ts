import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, atomicWriteSync } from "../function/fs-util.ts";
import { shortHash } from "../utils/state-paths.ts";
import { createSubLogger } from "../logger.ts";
import { HITL_SIGNALS_BY_PRIORITY, TERMINATING_SIGNALS_BY_SEVERITY } from "./signal-constants.ts";

export { SIGNAL_TYPE } from "./signal-constants.ts";

const log = createSubLogger("session-signal-ledger");

/** Default retention for per-session signal records (24 h). */
export const DEFAULT_SIGNAL_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// ── Data shapes ────────────────────────────────────────────────────────────

interface SignalRecord {
  type: string;
  payload: unknown;
}

interface PersistedSession {
  sessionId: string;
  signals: SignalRecord[];
  updatedAt?: number;
}

interface LedgerFileShape {
  version: 1;
  sessions: PersistedSession[];
}

interface LedgerLoaded {
  signals: Map<string, Map<string, SignalRecord>>;
  activity: Map<string, number>;
}

// ── Persistent store (mirrors FunctionRuntimeStore) ────────────────────────

class SessionSignalLedgerStore {
  private directory: string;
  private dirHash: string;
  private _lock: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.directory = directory;
    this.dirHash = shortHash(directory);
  }

  private statePath(): string {
    return join(
      this.directory,
      ".rolebox",
      "state",
      `signalledger-${this.dirHash}.json`,
    );
  }

  private toFile(
    signals: Map<string, Map<string, SignalRecord>>,
    activity: Map<string, number>,
  ): string {
    const sessions = [...signals].map(([sessionId, sigMap]) => ({
      sessionId,
      signals: [...sigMap.values()],
      ...(activity.has(sessionId) ? { updatedAt: activity.get(sessionId) } : {}),
    }));
    return JSON.stringify(
      { version: 1, sessions } satisfies LedgerFileShape,
      null,
      2,
    );
  }

  async save(
    signals: Map<string, Map<string, SignalRecord>>,
    activity: Map<string, number>,
  ): Promise<void> {
    this._lock = this._lock.then(
      () => this._doSave(signals, activity),
      () => this._doSave(signals, activity),
    );
    return this._lock;
  }

  private async _doSave(
    signals: Map<string, Map<string, SignalRecord>>,
    activity: Map<string, number>,
  ): Promise<void> {
    try {
      await atomicWrite(this.statePath(), this.toFile(signals, activity));
    } catch (err) {
      log.warn("SessionSignalLedgerStore._doSave failed", err);
    }
  }

  saveSync(
    signals: Map<string, Map<string, SignalRecord>>,
    activity: Map<string, number>,
  ): void {
    try {
      atomicWriteSync(this.statePath(), this.toFile(signals, activity));
    } catch (err) {
      log.warn("SessionSignalLedgerStore.saveSync failed", err);
    }
  }

  load(): LedgerLoaded | null {
    let raw: string;
    try {
      raw = readFileSync(this.statePath(), "utf-8");
    } catch {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as LedgerFileShape;
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
        return null;
      }
      const signals = new Map<string, Map<string, SignalRecord>>();
      const activity = new Map<string, number>();
      for (const s of parsed.sessions) {
        const m = new Map<string, SignalRecord>();
        for (const sig of s.signals) {
          m.set(sig.type, sig);
        }
        signals.set(s.sessionId, m);
        // Legacy files without updatedAt keep their sessions until the next
        // TTL sweep; new writes always stamp updatedAt.
        activity.set(
          s.sessionId,
          typeof s.updatedAt === "number" ? s.updatedAt : Date.now(),
        );
      }
      return { signals, activity };
    } catch {
      return null;
    }
  }
}

// ── Session-level signal ledger ────────────────────────────────────────────

/**
 * A session-level signal ledger keyed by sessionID, independent of function
 * activation. Records signals emitted during a session and provides lookup
 * for terminating and HITL (human-in-the-loop) signals.
 *
 * Persistence mirrors the {@link FunctionRuntimeManager} pattern:
 * `setStoreDirectory` wires the store, `recover` hydrates from disk,
 * and every mutation debounce-persists.
 */
export class SessionSignalLedger {
  private signals = new Map<string, Map<string, SignalRecord>>();
  /** Epoch-ms last mutation per session — drives TTL pruning. */
  private lastActivity = new Map<string, number>();
  private store?: SessionSignalLedgerStore;
  private _dirty = false;
  private _timer?: ReturnType<typeof setTimeout>;

  // ── Store wiring ─────────────────────────────────────────────────────────

  /** Set the directory used for persistence (state file path derived from it). */
  setStoreDirectory(dir: string): void {
    // Flush pending state to the OLD store before switching, otherwise the
    // debounce timer would write old data through the new store.
    this.flushSync();
    this.store = new SessionSignalLedgerStore(dir);
  }

  /** Hydrate in-memory state from the persisted ledger file. */
  recover(): void {
    if (!this.store) return;
    const loaded = this.store.load();
    if (loaded) {
      this.signals = loaded.signals;
      this.lastActivity = loaded.activity;
      const removed = this.pruneInternal(DEFAULT_SIGNAL_SESSION_TTL_MS, Date.now());
      if (removed > 0) this._persist();
    }
  }

  // ── Mutation ─────────────────────────────────────────────────────────────

  /**
   * Record a signal for the given session.
   *
   * - `payload` is normalized to `null` when absent or `undefined`.
   * - Recording the same type again overwrites the previous entry.
   * - Expired sessions are pruned opportunistically so a long-lived host
   *   does not accumulate per-session records forever.
   */
  record(sessionID: string, type: string, payload?: unknown): void {
    const now = Date.now();
    this.pruneInternal(DEFAULT_SIGNAL_SESSION_TTL_MS, now);
    let sessionSignals = this.signals.get(sessionID);
    if (!sessionSignals) {
      sessionSignals = new Map();
      this.signals.set(sessionID, sessionSignals);
    }
    sessionSignals.set(type, {
      type,
      payload: payload !== undefined ? payload : null,
    });
    this.lastActivity.set(sessionID, now);
    this._persist();
  }

  /** Remove one signal type for a session (per-type clear). */
  clearSignal(sessionID: string, type: string): boolean {
    const sessionSignals = this.signals.get(sessionID);
    if (!sessionSignals || !sessionSignals.delete(type)) return false;
    if (sessionSignals.size === 0) {
      this.signals.delete(sessionID);
      this.lastActivity.delete(sessionID);
    } else {
      this.lastActivity.set(sessionID, Date.now());
    }
    this._persist();
    return true;
  }

  /**
   * Remove every HITL (pausing) signal for a session while keeping other
   * signals such as terminating results. Used when approve/reject resolves a
   * paused task so a later continuation cannot re-pause on a stale signal.
   */
  clearHitlSignals(sessionID: string): boolean {
    const sessionSignals = this.signals.get(sessionID);
    if (!sessionSignals) return false;
    let removed = false;
    for (const type of HITL_SIGNALS_BY_PRIORITY) {
      if (sessionSignals.delete(type)) removed = true;
    }
    if (!removed) return false;
    if (sessionSignals.size === 0) {
      this.signals.delete(sessionID);
      this.lastActivity.delete(sessionID);
    } else {
      this.lastActivity.set(sessionID, Date.now());
    }
    this._persist();
    return true;
  }

  // ── Query ────────────────────────────────────────────────────────────────

  /**
   * Return the highest-severity terminating signal for `sessionID`, or `null`
   * if none has been recorded.
   *
   * Severity order: escalate > revise_needed > answer.
   */
  getTerminating(sessionID: string): {
    type: string;
    payload: unknown;
  } | null {
    const sessionSignals = this.signals.get(sessionID);
    if (!sessionSignals) return null;
    for (const type of TERMINATING_SIGNALS_BY_SEVERITY) {
      const record = sessionSignals.get(type);
      if (record) return { type: record.type, payload: record.payload };
    }
    return null;
  }

  /**
   * Return the first HITL signal recorded for `sessionID`, or `null` if
   * none has been recorded.
   *
   * Priority order: need_approval > blocked > need_clarification.
   */
  getHitlSignal(sessionID: string): {
    type: string;
    payload: unknown;
  } | null {
    const sessionSignals = this.signals.get(sessionID);
    if (!sessionSignals) return null;
    for (const type of HITL_SIGNALS_BY_PRIORITY) {
      const record = sessionSignals.get(type);
      if (record) return { type: record.type, payload: record.payload };
    }
    return null;
  }

  /**
   * Check whether a signal of the given `type` has been recorded for
   * `sessionID`.
   */
  hasSignal(sessionID: string, type: string): boolean {
    return this.signals.get(sessionID)?.has(type) ?? false;
  }

  // ── Session lifecycle ────────────────────────────────────────────────────

  /** Remove all signals recorded for `sessionID`. */
  clearSession(sessionID: string): void {
    if (!this.signals.has(sessionID)) return;
    this.signals.delete(sessionID);
    this.lastActivity.delete(sessionID);
    this._persist();
  }

  /**
   * Prune sessions whose last mutation is older than `ttlMs`. Persists the
   * pruned ledger when anything was removed. Returns the removed count.
   */
  pruneExpired(ttlMs: number = DEFAULT_SIGNAL_SESSION_TTL_MS, now: number = Date.now()): number {
    const removed = this.pruneInternal(ttlMs, now);
    if (removed > 0) this._persist();
    return removed;
  }

  private pruneInternal(ttlMs: number, now: number): number {
    if (this.signals.size === 0) return 0;
    const cutoff = now - Math.max(ttlMs, 0);
    let removed = 0;
    for (const [sessionID] of this.signals) {
      const last = this.lastActivity.get(sessionID);
      // A session without activity metadata is treated as current until its
      // next mutation stamps it.
      if (last === undefined) continue;
      if (last < cutoff) {
        this.signals.delete(sessionID);
        this.lastActivity.delete(sessionID);
        removed++;
      }
    }
    return removed;
  }

  // ── Persistence (debounced, mirrors FunctionRuntimeManager) ──────────────

  private _persist(): void {
    if (!this.store) return;
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = undefined;
      if (!this._dirty) return;
      this._dirty = false;
      this.store!.save(this.signals, this.lastActivity).catch((err) => {
        log.warn("Failed to persist session signal ledger", { err });
      });
    }, 500);
    (this._timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Flush any pending debounced persist synchronously. */
  flushSync(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
    if (!this._dirty || !this.store) return;
    this._dirty = false;
    this.store.saveSync(this.signals, this.lastActivity);
  }

  /**
   * Clear all in-memory state without creating a new instance.
   * Used by state-registry reset to avoid split-brain (multiple instances).
   * Does NOT persist the empty state — caller re-initializes as needed.
   */
  resetAll(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
    this.signals.clear();
    this.lastActivity.clear();
    this._dirty = false;
  }
}

/** Singleton instance of the session-level signal ledger. */
export const sessionSignalLedger = new SessionSignalLedger();
