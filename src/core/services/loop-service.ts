import type { PluginService, PluginCoreLike, ServiceHealth } from "../service.ts";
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
import { createLoopTools } from "../../loop/loop-tools.ts";
import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { CanonicalToolDef } from "../../platform/types.ts";

/** Message shown by stub loop tools when the service is degraded. */
const LOOP_UNAVAILABLE_MSG =
  "Loop is not available — dispatch is degraded on this host.";

/**
 * Creates a stub CanonicalToolDef that returns a fixed "not available" message.
 * Used when the service is permanently degraded because dispatch is degraded.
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

  private loopManager!: LoopCoordinator;
  private loopStore!: LoopStore;
  private stateDegraded = false;
  private degradedDetail = "";
  private rawDirectory?: string;
  private sessionClient?: ISessionClient;

  async init(ctx: PluginContext): Promise<void> {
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

    // Reuse existing if available (keyed by raw directory for cross-call consistency)
    const mapDir = ctx.rawDirectory;
    const existing = hookState.loopManagerMap.get(mapDir);
    if (existing) {
      this.loopManager = existing;
      this.loopStore = hookState.loopStoreMap.get(mapDir)!;
      hookState.activeLoopManager = this.loopManager;
      return;
    }

    const adapter = new DispatchAdapter(dispatchManager, ctx.session);
    const store = new LoopStore(dir);
    const coordinator = new LoopCoordinator(adapter, {
      delayMs: INTER_ROUND_DELAY_MS,
      persist: (loops) => {
        void store.save(loops);
      },
    });

    // Recovery: reconcile persisted loops with dispatch state
    let loaded: Map<string, LoopState> | null = null;
    try {
      loaded = store.load();
    } catch (err) {
      this.stateDegraded = true;
      this.degradedDetail = "LoopStore.load() failed — starting with empty coordinator";
      logEvent("loop-service.state-load-failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (loaded) {
      try {
        const reconciled = await store.reconcile(loaded, async (taskId) => {
          try {
            const task = dispatchManager.getTask(taskId);
            if (task) return { status: task.status, exists: true };
          } catch {
            // Fall through to unknown
          }
          return { status: "unknown", exists: false };
        });
        for (const [, state] of reconciled) {
          coordinator.restoreState(state);
        }
        // Re-subscribe terminated listeners for active loops after restart
        await coordinator.reSubscribeListeners();
      } catch (err) {
        this.stateDegraded = true;
        this.degradedDetail = "LoopStore.reconcile() failed — using empty coordinator";
        logEvent("loop-service.state-reconcile-failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.loopManager = coordinator;
    this.loopStore = store;
    hookState.loopManagerMap.set(mapDir, coordinator);
    hookState.loopStoreMap.set(mapDir, store);
    hookState.activeLoopManager = coordinator;
  }

  async dispose(): Promise<void> {
    if (this.stateDegraded) return;
    try {
      if (this.loopStore) {
        this.loopStore.saveSync(this.loopManager.getAllLoopStates());
      }
    } catch {
      // Best-effort save during dispose
    }
    try {
      this.loopManager?.dispose();
    } catch {
      // Best-effort dispose
    }
    try {
      this.loopStore?.dispose();
    } catch {
      // Best-effort dispose
    }
    // Clean up hookState caches so next init() does not hit the stale fast-path
    if (this.rawDirectory) {
      hookState.loopManagerMap.delete(this.rawDirectory);
      hookState.loopStoreMap.delete(this.rawDirectory);
      if (hookState.activeLoopManager === this.loopManager) {
        hookState.activeLoopManager = undefined;
      }
    }
  }

  getLoopManager(): LoopCoordinator {
    if (this.stateDegraded) {
      throw new Error("LoopService is degraded — cannot access LoopCoordinator");
    }
    return this.loopManager;
  }

  getLoopStore(): LoopStore {
    if (this.stateDegraded) {
      throw new Error("LoopService is degraded — cannot access LoopStore");
    }
    return this.loopStore;
  }

  // ── ToolContributor ─────────────────────────────────────────────

  /**
   * Returns real compatibility `loop_*` tools (CanonicalToolDefs) when the
   * service is healthy, or unavailable stub tools when degraded.
   *
   * These tools are the restored Phase-C compatibility shims backed by the
   * LoopCoordinator (see src/loop/loop-tools.ts). They are consumed on the
   * opencode path via `loopToolsOverride` in buildCanonicalTools, which is
   * how the six loop_* tools appear in ToolService.getTools() output.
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
