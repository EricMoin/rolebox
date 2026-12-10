import { FunctionRuntimeStore } from "./runtime-store.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("runtime-state");

export interface FnState {
  phase: "active" | "gated" | "complete";
  activatedAtTurn: number;
  currentTurn: number;
  evidenceObserved: Record<string, boolean>;
  toolsObserved: string[];
  continuationCount: number;
  cooldownUntilTurn: number;
  gateSatisfied: boolean;
  kv: Record<string, unknown>;
  schemaVersion: number;
  /** Date.now() ms when phase was gated via signal(type="blocked"). */
  blockedAt?: number;
  /** Wall-clock timeout in ms for blocked gating (default 120_000 = 2 min). */
  blockedTimeoutMs?: number;
}

// sessionID -> functionName -> FnState
export class FunctionRuntimeManager {
  private states = new Map<string, Map<string, FnState>>();
  private store?: FunctionRuntimeStore;
  private _dirty = false;
  private _timer?: ReturnType<typeof setTimeout>;
  private _revision = 0;

  setStoreDirectory(dir: string): void {
    // Persist changes through the old store before switching; then detach the
    // old dirty marker so pending state cannot be written into the new
    // workspace's file. recover() hydrates the in-memory map for the new store.
    this.flushSync();
    this.store = new FunctionRuntimeStore(dir);
    this._dirty = false;
  }

  init(sessionID: string, fn: string, schemaVersion: number): FnState {
    let m = this.states.get(sessionID);
    if (!m) {
      m = new Map();
      this.states.set(sessionID, m);
    }
    const existing = m.get(fn);
    // Schema skew → reset
    if (existing && existing.schemaVersion !== schemaVersion) m.delete(fn);
    if (!m.has(fn)) {
      m.set(fn, {
        phase: "active",
        activatedAtTurn: 0,
        currentTurn: 0,
        evidenceObserved: {},
        toolsObserved: [],
        continuationCount: 0,
        cooldownUntilTurn: 0,
        gateSatisfied: false,
        kv: {},
        schemaVersion,
      });
      this._persist();
    }
    return m.get(fn)!;
  }

  get(sessionID: string, fn: string): FnState | undefined {
    return this.states.get(sessionID)?.get(fn);
  }

  all(sessionID: string): Map<string, FnState> {
    return this.states.get(sessionID) ?? new Map();
  }

  markDirty(): void {
    this._persist();
  }

  clearSession(sessionID: string): void {
    this.states.delete(sessionID);
    this._persist();
  }

  private _persist(): void {
    if (!this.store) return;
    this._revision += 1;
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = undefined;
      if (!this._dirty || !this.store) return;
      const store = this.store;
      const revision = this._revision;
      void store.save(this.states).then((ok) => {
        if (!ok) {
          // Keep dirty; a later change or flushSync retries the write.
          this._dirty = true;
          return;
        }
        if (this._revision === revision) this._dirty = false;
      });
    }, 500);
    (this._timer as unknown as { unref?: () => void }).unref?.();
  }

  flushSync(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
    if (!this._dirty || !this.store) return;
    const store = this.store;
    const revision = this._revision;
    if (store.saveSync(this.states) && this._revision === revision) {
      this._dirty = false;
    }
  }

  recover(): void {
    if (!this.store) return;
    const loaded = this.store.load();
    // A missing file means this workspace has no state: drop any in-memory
    // state left over from a previous workspace instead of leaking it.
    this.states = loaded ?? new Map();
    this._dirty = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
  }

  /**
   * Clear all in-memory state without creating a new instance.
   * Used by state-registry reset to avoid split-brain (multiple instances).
   * Does NOT persist the empty state — caller re-initializes as needed via init().
   */
  resetAll(): void {
    if (this._timer) { clearTimeout(this._timer); this._timer = undefined; }
    this.states.clear();
    this._dirty = false;
  }
}

export const functionRuntime = new FunctionRuntimeManager();
