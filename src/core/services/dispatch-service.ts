import { existsSync } from "node:fs";
import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import type { ToolContributor } from "../tool-registry.ts";
import { sessionCreateUnavailableMessage } from "../../platform/capabilities.ts";
import type { ISessionClient } from "../../platform/ports/session-client.ts";
import { DispatchManager } from "../../dispatch/core/manager.ts";
import { cleanExpiredState } from "../../dispatch/persistence/state-gc.ts";
import { stateDirFor } from "../../utils/state-paths.ts";
import { hookState } from "../../hooks/state.ts";
import { logEvent } from "../../log/index.ts";
import { createSubLogger } from "../../logger.ts";
import { createDispatchTools } from "../../dispatch/tools.ts";
import type { CanonicalToolDef } from "../../platform/types.ts";
import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import {
  createDispatchManager,
  buildSubagentLineage,
  buildRoleConfigs,
} from "../../dispatch/factory.ts";

/**
 * Whether a cached DispatchManager's recover() failed. Keyed by manager instance
 * so a reused manager (including reuse by a new DispatchService generation)
 * carries its recovery verdict instead of silently reporting healthy.
 */
const managerRecoverFailed = new WeakMap<DispatchManager, boolean>();
const log = createSubLogger("dispatch-service");

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function errorDetail(error: unknown): string {
  try {
    if (error instanceof Error) return error.message || error.name || "Error";
    return String(error);
  } catch {
    return "Unknown error";
  }
}

/**
 * Creates a stub CanonicalToolDef that returns the supplied "not available"
 * message. Used when the service is degraded because the host cannot create
 * sessions.
 */
function stubTool(description: string, message: string): CanonicalToolDef {
  return defineTool({
    description,
    args: {
      _stub: z.string().optional().describe("This tool is unavailable on this host"),
    },
    async execute() {
      return message;
    },
  });
}

/**
 * Owns the DispatchManager lifecycle as its own PluginService, plus the
 * resolvedSubagents and subagentModelKey maps shared with tool assembly.
 *
 * Init order: no dependencies (empty dependencies list).
 *
 * Graceful degradation: when capabilities indicate the platform does not
 * support session creation (hasSessionCreate=false), the service skips
 * DispatchManager construction, registers stub tools that return clear
 * "not available" messages, and reports degraded health.
 */
export class DispatchService implements PluginService, ToolContributor {
  readonly name: ServiceName = SERVICE_NAMES.dispatch;
  readonly dependencies: readonly ServiceName[] = [];
  readonly critical = true;

  private dispatchManager?: DispatchManager;
  private resolvedSubagents = new Map<string, { parentFullId: string }>();
  private subagentModelKey = new Map<string, string>();
  private recoverFailed = false;
  /** managerMap key published by the last init() — used to evict this core's manager on dispose(). */
  private managerMapKey?: string;
  /** In-flight startup state-GC tasks, drained on dispose() before the workspace can disappear. */
  private stateCleanupTasks = new Set<Promise<void>>();

  /** Optional session client override. When set, used in place of ctx.session. */
  private readonly sessionClient: ISessionClient | undefined;

  constructor(options?: { sessionClient?: ISessionClient }) {
    this.sessionClient = options?.sessionClient;
  }

  /** True when the service is degraded (no session creation). */
  private degraded = false;
  private degradedDetail = "";
  /** Platform id captured at init for degraded stub messages. */
  private platformId = "unknown";

  async init(ctx: PluginContext): Promise<void> {
    // Each init starts a fresh service generation; never inherit a previous
    // generation's degraded/recover verdict.
    this.degraded = false;
    this.degradedDetail = "";
    this.recoverFailed = false;

    // Check for graceful degradation: platforms without session create
    // and no injected session client cannot run the dispatch system.
    const caps = ctx.capabilities;
    if (!this.sessionClient && caps && !caps.hasSessionCreate) {
      // Switching to the degraded arm must not leak a manager from a previous
      // healthy generation (or keep it cached for later reuse).
      await this.drainStateCleanup();
      await this.releaseManager("dispose");
      this.resolvedSubagents.clear();
      this.subagentModelKey.clear();
      this.degraded = true;
      this.platformId = caps.platformId ?? "unknown";
      this.degradedDetail = `session create not supported on ${this.platformId === "unknown" ? "this host" : this.platformId} and no session client provided`;
      logEvent("dispatch-service.degraded", { platformId: caps.platformId });
      return;
    }

    // Clear and repopulate in-place instead of reassigning — preserves the Map
    // reference held by dispatch tool closures from before restartService().
    this.resolvedSubagents.clear();
    this.subagentModelKey.clear();

    // 1. Build subagent lineage maps from shared factory.
    const lineage = buildSubagentLineage(ctx.resolvedRoles);
    for (const [k, v] of lineage.resolvedSubagents) {
      this.resolvedSubagents.set(k, v);
    }
    for (const [k, v] of lineage.subagentModelKey) {
      this.subagentModelKey.set(k, v);
    }

    // 2. Reuse or create DispatchManager. Use rawDirectory for map keys to
    // match test expectations and legacy behavior.
    const mapDir = ctx.rawDirectory;
    this.managerMapKey = mapDir;
    const storeDir = ctx.directory;
    let dispatchManager = hookState.managerMap.get(mapDir);
    if (!dispatchManager) {
      const sessionClient =
        this.sessionClient ?? ctx.session;

      const result = await createDispatchManager({
        sessionClient,
        resolvedRoles: ctx.resolvedRoles,
        storeDirectory: storeDir,
      });

      dispatchManager = result.manager;
      hookState.managerMap.set(mapDir, dispatchManager);
      managerRecoverFailed.set(dispatchManager, result.recoverError !== undefined);

      // Graceful degradation: recover() failure → log error + use empty state.
      if (result.recoverError) {
        logEvent("dispatch-service.recover-failed", {
          error: result.recoverError.message,
        });
      }
    }

    this.recoverFailed = managerRecoverFailed.get(dispatchManager) ?? false;
    this.dispatchManager = dispatchManager;

    // Refresh per-role dispatch configs on EVERY init (hot-reload included).
    // The manager may be cached from a previous init (managerMap); rebuilding
    // role configs from the current resolvedRoles keeps per-role concurrency
    // limits and role-scoped configs in sync after a reload. subagentRoleKey
    // comes from the lineage built above.
    dispatchManager.updateDispatchConfigs(
      buildRoleConfigs(ctx.resolvedRoles),
      lineage.subagentRoleKey,
    );

    // Fire-and-forget: clean expired state files from disk (7-day default
    // retention). The task is tracked so dispose() can drain it before the
    // state directory disappears, and a rejected cleanup is logged instead of
    // being silently swallowed.
    this.startStateCleanup(stateDirFor(storeDir));
  }

  async dispose(): Promise<void> {
    // Dispose is resource-driven, never short-circuited by the degraded flag:
    // a generation that published a manager must release it. Reset the
    // generation's status so health() after dispose reports uninitialized
    // instead of a stale degraded verdict.
    // Drain the startup GC first: releasing the manager removes its state
    // lock file, which a concurrent GC scan could otherwise observe as ENOENT.
    await this.drainStateCleanup();
    await this.releaseManager("dispose");
    this.resolvedSubagents.clear();
    this.subagentModelKey.clear();
    this.degraded = false;
    this.degradedDetail = "";
    this.recoverFailed = false;
  }

  /**
   * Start the best-effort startup state GC with a tracked, always-handled task.
   * A missing state directory has nothing to clean and must not produce a
   * misleading shutdown/first-run ENOENT warning.
   */
  private startStateCleanup(stateDir: string): void {
    if (!existsSync(stateDir)) return;
    const task = cleanExpiredState(stateDir).then(
      () => undefined,
      (err: unknown) => {
        // The state directory disappearing between the check and the scan is a
        // normal shutdown race, not a failure worth warning about.
        if (isEnoent(err)) return;
        log.warn("Startup dispatch state cleanup failed", {
          error: errorDetail(err),
        });
      },
    );
    this.stateCleanupTasks.add(task);
    void task.then(() => {
      this.stateCleanupTasks.delete(task);
    });
  }

  /** Wait for all tracked startup state-GC tasks to settle. */
  private async drainStateCleanup(): Promise<void> {
    while (this.stateCleanupTasks.size > 0) {
      await Promise.all([...this.stateCleanupTasks]);
    }
  }

  /**
   * Dispose the held manager (if any) and evict this service's cached entry.
   * Identity-guarded: an older core must never evict a newer manager another
   * PluginCore published for the same rawDirectory.
   */
  private async releaseManager(phase: "dispose"): Promise<void> {
    const manager = this.dispatchManager;
    const key = this.managerMapKey;
    this.dispatchManager = undefined;
    this.managerMapKey = undefined;
    if (manager) {
      try {
        await manager.dispose();
      } catch (err) {
        logEvent("dispatch-service.flush-failed", {
          phase,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (key && manager && hookState.managerMap.get(key) === manager) {
      hookState.managerMap.delete(key);
    }
  }

  /**
   * Synchronous crash-safe flush for process exit/SIGINT/SIGTERM. No-op before
   * init or when degraded.
   */
  flushPersistSync(): void {
    if (this.dispatchManager === undefined) return;
    try {
      this.dispatchManager.flushPersistSync();
    } catch (err) {
      logEvent("dispatch-service.flush-failed", { phase: "exit", error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ── ToolContributor ─────────────────────────────────────────────

  /**
   * Returns real compatibility `dispatch_*` tools (CanonicalToolDefs) when the
   * service is healthy, or unavailable stub tools when degraded.
   *
   * These compatibility shims are backed by the DispatchManager (see
   * src/dispatch/tools.ts) and remain available to hosts and tests; ToolService
   * intentionally does not wire them into its model-facing tool surface.
   */
  getTools(): Record<string, CanonicalToolDef> {
    if (this.degraded) {
      const message = sessionCreateUnavailableMessage(this.platformId);
      return {
        dispatch: stubTool("Dispatch work to a subagent.", message),
        dispatch_output: stubTool("Retrieve output from a completed background task.", message),
        dispatch_cancel: stubTool("Cancel a running background task.", message),
        dispatch_metrics: stubTool("Retrieve runtime dispatch metrics.", message),
        dispatch_status: stubTool("Check background task liveness.", message),
      };
    }
    if (!this.dispatchManager) {
      return {};
    }
    return createDispatchTools(
      this.dispatchManager,
      this.resolvedSubagents,
      this.subagentModelKey,
    );
  }

  // ── Public getters ──────────────────────────────────────────────

  getDispatchManager(): DispatchManager {
    if (this.degraded) {
      throw new Error("DispatchService is permanently degraded — cannot access DispatchManager");
    }
    if (!this.dispatchManager) {
      throw new Error("DispatchService is not initialized — no DispatchManager");
    }
    return this.dispatchManager;
  }

  getResolvedSubagents(): Map<string, { parentFullId: string }> {
    return this.resolvedSubagents;
  }

  getSubagentModelKey(): Map<string, string> {
    return this.subagentModelKey;
  }

  /** Whether the service is degraded (no session creation). */
  isDegraded(): boolean {
    return this.degraded;
  }

  /** The reason for degradation, if any. */
  getDegradedDetail(): string {
    return this.degradedDetail;
  }

  // ── Health ───────────────────────────────────────────────────

  health(): ServiceHealth {
    if (this.degraded) {
      return { status: "degraded", detail: this.degradedDetail };
    }
    if (!this.dispatchManager) {
      return { status: "unhealthy", detail: "DispatchManager not initialized" };
    }
    if (this.recoverFailed) {
      return { status: "degraded", detail: "DispatchManager.recover() failed — running with empty state" };
    }
    if (!this.dispatchManager.isOperational()) {
      return { status: "unhealthy", detail: "DispatchManager present but periodic pipeline stopped (sweeper not running)" };
    }
    return { status: "healthy" };
  }
}
