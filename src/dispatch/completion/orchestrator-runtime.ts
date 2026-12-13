import type { TaskStateStore } from "../persistence/task-store.ts";
import type { MetricsPersister } from "../persistence/metrics-persister.ts";
import type { CheckpointStore } from "../types.checkpoint.ts";
import { scheduleUnrefTimeout } from "../core/timer-utils.ts";

/**
 * Retargetable resources owned by the manager but consumed by the orchestrator.
 * Bundled here so `CompletionOrchestratorDeps` stays a stable dependency
 * surface and mutable resources are updated only through the runtime.
 */
export interface OrchestratorResources {
  store: TaskStateStore;
  metricsPersister: MetricsPersister;
  directory: string;
  checkpointStore: CheckpointStore;
}

/**
 * Encapsulated mutable runtime state for `CompletionOrchestrator`.
 *
 * Keeps debounced-persistence bookkeeping and retargetable persistence targets
 * off the shared `CompletionOrchestratorDeps` dependency surface.
 */
export class OrchestratorRuntime {
  private _dirty = false;
  private _dirtyVersion = 0;
  private _persistFailures = 0;
  private _persistTimer: ReturnType<typeof setTimeout> | undefined;
  private resources: OrchestratorResources;

  constructor(resources: OrchestratorResources) {
    this.resources = { ...resources };
  }

  // ── Persistence target resources ──────────────────────────────

  get store(): TaskStateStore {
    return this.resources.store;
  }

  get metricsPersister(): MetricsPersister {
    return this.resources.metricsPersister;
  }

  get directory(): string {
    return this.resources.directory;
  }

  get checkpointStore(): CheckpointStore {
    return this.resources.checkpointStore;
  }

  setStore(store: TaskStateStore): void {
    this.resources.store = store;
  }

  setMetricsPersister(persister: MetricsPersister): void {
    this.resources.metricsPersister = persister;
  }

  setDirectory(directory: string): void {
    this.resources.directory = directory;
  }

  setCheckpointStore(store: CheckpointStore): void {
    this.resources.checkpointStore = store;
  }

  // ── Debounced persistence state ────────────────────────────────

  get dirty(): boolean {
    return this._dirty;
  }

  get dirtyVersion(): number {
    return this._dirtyVersion;
  }

  get persistFailures(): number {
    return this._persistFailures;
  }

  /** Current debounced persist timer handle (undefined when none armed). */
  get persistTimer(): ReturnType<typeof setTimeout> | undefined {
    return this._persistTimer;
  }

  get hasPersistTimer(): boolean {
    return this._persistTimer !== undefined;
  }

  /** Mark state dirty and bump the write version. */
  markDirty(): void {
    this._dirty = true;
    this._dirtyVersion++;
  }

  /** Clear dirty only when no newer version was marked during the write. */
  markCleanIfVersion(version: number): boolean {
    if (this._dirtyVersion !== version) return false;
    this._dirty = false;
    return true;
  }

  recordPersistFailure(): number {
    this._persistFailures++;
    return this._persistFailures;
  }

  resetPersistFailures(): void {
    this._persistFailures = 0;
  }

  /** Arm the debounced-persist timer once; no-op while already armed. */
  schedulePersistTimer(delayMs: number, onExpire: () => void): void {
    if (this._persistTimer !== undefined) return;
    this._persistTimer = scheduleUnrefTimeout(delayMs, () => {
      this._persistTimer = undefined;
      onExpire();
    });
  }

  cancelPersistTimer(): void {
    if (this._persistTimer !== undefined) {
      clearTimeout(this._persistTimer);
      this._persistTimer = undefined;
    }
  }
}
