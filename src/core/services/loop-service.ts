import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import type { DispatchService } from "./dispatch-service.ts";
import type { ISessionClient } from "../../platform/ports/session-client.ts";
import { LoopCoordinator } from "../../loop/coordinator.ts";
import { DispatchAdapter } from "../../loop/dispatch-adapter.ts";
import { LoopStore } from "../../loop/loop-store.ts";
import type { LoopState } from "../../loop/types.ts";
import { INTER_ROUND_DELAY_MS } from "../../loop/constants.ts";
import { hookState } from "../../hooks/state.ts";
import { logEvent } from "../../log/index.ts";
import { createSubLogger } from "../../logger.ts";
import { createLoopTools } from "../../loop/loop-tools.ts";
import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { CanonicalToolDef } from "../../platform/types.ts";

const log = createSubLogger(SERVICE_NAMES.loop);

/** Message shown by stub loop tools when the service is degraded. */
const LOOP_UNAVAILABLE_MSG =
  "Loop is not available — dispatch is degraded on this host.";

/**
 * Creates a stub CanonicalToolDef that returns a fixed "not available" message.
 * Used when the service is degraded because dispatch is degraded.
 * Mirrors the dispatch-service stubTool pattern.
 */
function stubTool(description: string): CanonicalToolDef {
  return defineTool({
    description,
    args: {
      _stub: z.string().optional().describe("This tool is unavailable on this host"),
    },
    async execute() {
      return LOOP_UNAVAILABLE_MSG;
    },
  });
}

export class LoopService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.loop;
  readonly dependencies: readonly ServiceName[] = [SERVICE_NAMES.dispatch];
  readonly critical = true;

  private loopManager?: LoopCoordinator;
  private loopStore?: LoopStore;
  private stateDegraded = false;
  private degradedDetail = "";
  private rawDirectory?: string;
  private sessionClient?: ISessionClient;

  async init(ctx: PluginContext): Promise<void> {
    // Re-init starts a fresh state machine instead of inheriting a previous
    // generation's degraded verdict.
    this.stateDegraded = false;
    this.degradedDetail = "";
    // Check if DispatchService is degraded. If so, skip init gracefully.
    const dispatchService = ctx.core.getService<DispatchService>(SERVICE_NAMES.dispatch);
    if (!dispatchService) {
      this.stateDegraded = true;
      this.degradedDetail = "dispatch-service not initialized";
      logEvent("loop-service.degraded", { reason: this.degradedDetail });
      return;
    }
    // DispatchService exposes isDegraded() — check for degraded state
    const dispatchHealth = dispatchService.health();
    if (dispatchHealth && dispatchHealth.status === "degraded") {
      this.stateDegraded = true;
      this.degradedDetail = dispatchHealth.detail ? `dispatch degraded: ${dispatchHealth.detail}` : "dispatch service is degraded";
      logEvent("loop-service.degraded", { reason: this.degradedDetail });
      return;
    }

    let dispatchManager;
    try {
      dispatchManager = dispatchService.getDispatchManager();
    } catch {
      this.stateDegraded = true;
      this.degradedDetail = "dispatch not available — getDispatchManager() threw";
      logEvent("loop-service.degraded", { reason: this.degradedDetail });
      return;
    }

    const dir = ctx.directory;
    this.rawDirectory = ctx.rawDirectory;
    this.sessionClient = ctx.session as ISessionClient;

    // Reuse existing if available (keyed by raw directory for cross-call consistency).
    // The manager and store are a pair: a partial cache entry (one without the
    // other) is stale and must be released before creating a fresh pair, never
    // silently joined with a brand-new counterpart.
    const mapDir = ctx.rawDirectory;
    const existing = hookState.loopManagerMap.get(mapDir);
    const existingStore = hookState.loopStoreMap.get(mapDir);
    if (existing && existingStore) {
      this.loopManager = existing;
      this.loopStore = existingStore;
      hookState.activeLoopManager = existing;
      return;
    }
    if (existing || existingStore) {
      log.warn("Discarding inconsistent loop cache entry", {
        hasManager: existing !== undefined,
        hasStore: existingStore !== undefined,
      });
      if (existing) {
        try { existing.dispose(); } catch { /* best effort */ }
        if (hookState.loopManagerMap.get(mapDir) === existing) {
          hookState.loopManagerMap.delete(mapDir);
        }
      }
      if (existingStore) {
        try { existingStore.dispose(); } catch { /* best effort */ }
        if (hookState.loopStoreMap.get(mapDir) === existingStore) {
          hookState.loopStoreMap.delete(mapDir);
        }
      }
      if (existing && hookState.activeLoopManager === existing) {
        hookState.activeLoopManager = undefined;
      }
    }

    const adapter = new DispatchAdapter(dispatchManager, ctx.session);
    const store = new LoopStore(dir);
    const coordinator = new LoopCoordinator(adapter, {
      delayMs: INTER_ROUND_DELAY_MS,
      persist: (loops) => {
        void store.save(loops);
      },
    });

    // Recovery: load and reconcile persisted loops with dispatch state. A
    // failure here degrades the service without publishing the freshly created
    // pair into the process-wide caches; the pair is released immediately so a
    // later dispose/re-init starts clean.
    let loaded: Map<string, LoopState> | null = null;
    try {
      loaded = store.load();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logEvent("loop-service.state-load-failed", { error });
      this.releaseFailedInit(coordinator, store, `LoopStore.load() failed: ${error}`);
      return;
    }
    if (loaded) {
      let reconciled: Map<string, LoopState>;
      try {
        reconciled = await store.reconcile(loaded, async (taskId) => {
          try {
            const task = dispatchManager.getTask(taskId);
            if (task) return { status: task.status, exists: true };
          } catch {
            // Fall through to unknown
          }
          return { status: "unknown", exists: false };
        });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logEvent("loop-service.state-reconcile-failed", { error });
        this.releaseFailedInit(coordinator, store, `LoopStore.reconcile() failed: ${error}`);
        return;
      }
      try {
        for (const [, state] of reconciled) {
          coordinator.restoreState(state);
        }
        // Re-subscribe terminated listeners for active loops after restart
        await coordinator.reSubscribeListeners();
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logEvent("loop-service.state-reconcile-failed", { error: `restore: ${error}` });
        this.releaseFailedInit(coordinator, store, `Loop restoration failed: ${error}`);
        return;
      }
    }

    this.loopManager = coordinator;
    this.loopStore = store;
    hookState.loopManagerMap.set(mapDir, coordinator);
    hookState.loopStoreMap.set(mapDir, store);
    hookState.activeLoopManager = coordinator;
  }

  /** Release a pair created during a failed init and leave the service degraded. */
  private releaseFailedInit(coordinator: LoopCoordinator, store: LoopStore, detail: string): void {
    this.loopManager = undefined;
    this.loopStore = undefined;
    this.rawDirectory = undefined;
    this.sessionClient = undefined;
    this.stateDegraded = true;
    this.degradedDetail = detail;
    try { coordinator.dispose(); } catch { /* best effort */ }
    try { store.dispose(); } catch { /* best effort */ }
  }

  async dispose(): Promise<void> {
    const manager = this.loopManager;
    const store = this.loopStore;
    // The published pair is owned only while hookState still points at it.
    // flushRoleboxStateSync() saves the live snapshot, disposes the coordinator
    // and releases that ownership; saving the now-empty coordinator afterwards
    // would overwrite the flushed state.
    const ownsPublishedPair =
      this.rawDirectory !== undefined &&
      manager !== undefined &&
      store !== undefined &&
      hookState.loopManagerMap.get(this.rawDirectory) === manager &&
      hookState.loopStoreMap.get(this.rawDirectory) === store;
    try {
      if (manager && store && ownsPublishedPair) {
        store.saveSync(manager.getAllLoopStates());
      }
    } catch {
      // Best-effort save during dispose
    }
    try {
      manager?.dispose();
    } catch {
      // Best-effort dispose
    }
    try {
      store?.dispose();
    } catch {
      // Best-effort dispose
    }
    // Clean up hookState caches so next init() does not hit the stale fast-path.
    // Runs even for a degraded service that published resources before failing,
    // and never removes another core's entries for the same directory.
    if (this.rawDirectory) {
      if (manager && hookState.loopManagerMap.get(this.rawDirectory) === manager) {
        hookState.loopManagerMap.delete(this.rawDirectory);
      }
      if (store && hookState.loopStoreMap.get(this.rawDirectory) === store) {
        hookState.loopStoreMap.delete(this.rawDirectory);
      }
      if (manager && hookState.activeLoopManager === manager) {
        hookState.activeLoopManager = undefined;
      }
    }
    this.loopManager = undefined;
    this.loopStore = undefined;
    this.rawDirectory = undefined;
    this.sessionClient = undefined;
  }

  getLoopManager(): LoopCoordinator {
    if (this.stateDegraded) {
      throw new Error("LoopService is degraded — cannot access LoopCoordinator");
    }
    if (!this.loopManager) {
      throw new Error("LoopService is not initialized — no LoopCoordinator");
    }
    return this.loopManager;
  }

  getLoopStore(): LoopStore {
    if (this.stateDegraded) {
      throw new Error("LoopService is degraded — cannot access LoopStore");
    }
    if (!this.loopStore) {
      throw new Error("LoopService is not initialized — no LoopStore");
    }
    return this.loopStore;
  }

  // ── ToolContributor ─────────────────────────────────────────────

  /**
   * Returns real compatibility `loop_*` tools (CanonicalToolDefs) when the
   * service is healthy, or unavailable stub tools when degraded.
   *
   * These compatibility shims are backed by the LoopCoordinator (see
   * src/loop/loop-tools.ts) and remain available to hosts and tests; ToolService
   * intentionally withholds loop_* from its model-facing tool surface.
   */
  getLoopTools(): Record<string, CanonicalToolDef> {
    if (this.stateDegraded) {
      return {
        loop_start: stubTool("Start a sequential multi-session loop."),
        loop_status: stubTool("Get runtime status of a loop execution."),
        loop_list: stubTool("List loop executions tracked by the coordinator."),
        loop_history: stubTool("Retrieve round-by-round execution history for a loop."),
        loop_output: stubTool("Retrieve worker output for a specific loop round."),
        loop_cancel: stubTool("Cancel a running loop."),
      };
    }
    if (!this.loopManager) {
      return {};
    }
    return createLoopTools(this.loopManager, this.sessionClient);
  }

  isDegraded(): boolean {
    return this.stateDegraded;
  }

  getDegradedDetail(): string {
    return this.degradedDetail;
  }

  health(): ServiceHealth {
    if (this.stateDegraded) {
      return { status: "degraded", detail: this.degradedDetail };
    }
    if (!this.loopManager) {
      return { status: "unhealthy", detail: "LoopCoordinator not initialized" };
    }
    return { status: "healthy" };
  }
}
