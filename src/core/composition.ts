import type { ResolvedRole, ResolvedFunction } from "../types.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { IAgentRegistrar } from "../platform/ports/agent-registrar.ts";
import type { PlatformCapabilities } from "../platform/capabilities.ts";
import type { CanonicalEvent, CanonicalToolDef } from "../platform/types.ts";
import { resolvePlatformCapabilities } from "../platform/registry.ts";
import { hookState } from "../hooks/state.ts";
import { normalizeWorkspaceDir } from "../utils/state-paths.ts";
import { functionRuntime } from "../function/runtime-state.ts";
import { sessionSignalLedger } from "../signal/session-signal-ledger.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent } from "../log/index.ts";
import { PluginCore } from "./plugin-core.ts";
import { SERVICE_NAMES } from "./service-names.ts";
import { HotReloadService } from "./services/hot-reload-service.ts";
import { DispatchService } from "./services/dispatch-service.ts";
import { LoopService } from "./services/loop-service.ts";
import { LspService } from "./services/lsp-service.ts";
import { NotificationService } from "./services/notification-service.ts";
import { SessionService } from "./services/session-service.ts";
import { RecoveryService } from "./services/recovery-service.ts";
import { ExtensionService } from "./services/extension-service.ts";
import { ToolService } from "./services/tool-service.ts";
import { HookService } from "./services/hook-service.ts";
import { HealthMonitorService } from "./services/health-monitor-service.ts";
import { ProcessFatalReporter } from "./process-fatal-reporter.ts";
import { ProcessShutdownCoordinator } from "./process-shutdown.ts";

const log = createSubLogger("plugin-hooks");

/**
 * List the names of every service PluginCore marked as degraded during init.
 * A service lands here when it declares a degraded dependency or its optional
 * init threw — see PluginCore.init.
 */
function listDegradedServices(core: PluginCore): string[] {
  const degraded: string[] = [];
  for (const name of core.getServices().keys()) {
    if (core.isDegraded(name)) degraded.push(name);
  }
  return degraded;
}

/**
 * Minimal no-op hook handlers returned when HookService is unavailable (never
 * initialized because a dependency was degraded, or its handler assembly was
 * skipped). Keeping opencode alive beats a hard crash on startup; the genuine
 * diagnostic is the error log emitted by the caller, not a thrown Error that
 * would take the whole plugin (and server) down. Never return undefined —
 * opencode iterates the handler map, so absent keys must be real no-ops and
 * `tool` must be a usable (empty) tool map. Host-owned handlers passed through
 * `extraHandlers` are merged over this map below, so they survive the degraded
 * path too.
 */
function buildNoOpHandlers(): Record<string, unknown> {
  const noop = async () => {};
  return {
    tool: {},
    event: noop,
    config: noop,
    "chat.message": noop,
    "tool.execute.after": noop,
    "tool.execute.before": noop,
    "experimental.chat.system.transform": noop,
    "experimental.session.compacting": noop,
    dispose: noop,
  };
}

// Re-exports backed by hookState (unchanged — consumers import these directly)
export const managerMap = hookState.managerMap;
export const loopManagerMap = hookState.loopManagerMap;
export const pendingCorrections = hookState.pendingCorrections;
export const userMessagedSessions = hookState.userMessagedSessions;
export const sessionAgentRegistry = hookState.sessionAgentRegistry;
export const autoActivatedSessions = hookState.autoActivatedSessions;
export const roleAutoActivateMap = hookState.roleAutoActivateMap;
export const roleLockedMap = hookState.roleLockedMap;
export let activeLoopManager = hookState.activeLoopManager;

/**
 * Public synchronous flush used by both the process-level shutdown handlers
 * and platform entries whose plugin scope is disposed while the process lives
 * on (opencode v2). It owns the store maps instead of exposing them.
 */
export function flushRoleboxStateSync(): void {
  // Snapshot the entries because releasing each flushed pair mutates the maps.
  for (const [dir, manager] of [...hookState.loopManagerMap]) {
    const store = hookState.loopStoreMap.get(dir);
    try {
      store?.saveSync(manager.getAllLoopStates());
    } catch (err) {
      log.warn("flushRoleboxStateSync saveSync failed for directory", dir, err);
    }
    try {
      manager.dispose();
    } catch (err) {
      log.warn("flushRoleboxStateSync loop manager dispose failed", err);
    }
    try {
      store?.dispose();
    } catch (err) {
      log.warn("flushRoleboxStateSync loop store dispose failed", err);
    }
    // Release ownership after saving and disposing the pair. A later
    // LoopService.dispose must not save the cleared coordinator over this
    // snapshot, and a re-init must build a fresh coordinator from disk.
    if (hookState.loopManagerMap.get(dir) === manager) {
      hookState.loopManagerMap.delete(dir);
    }
    if (store !== undefined && hookState.loopStoreMap.get(dir) === store) {
      hookState.loopStoreMap.delete(dir);
    }
    if (hookState.activeLoopManager === manager) {
      hookState.activeLoopManager = undefined;
      activeLoopManager = undefined;
    }
  }
  for (const manager of hookState.managerMap.values()) {
    try {
      manager.flushPersistSync();
    } catch (err) {
      log.warn("flushRoleboxStateSync dispatch flush failed", err);
    }
  }
  try {
    functionRuntime.flushSync();
    sessionSignalLedger.flushSync();
  } catch (err) {
    log.warn("flushRoleboxStateSync runtime flush failed", err);
  }
}

/** Process-wide shutdown owner shared by every PluginCore in this process. */
const processShutdown = new ProcessShutdownCoordinator({
  flush: flushRoleboxStateSync,
  onError: (message, error) => log.warn(`Process shutdown ${message}`, error),
});
let fatalReporterInstalled = false;

/**
 * Configuration for creating plugin hooks.
 * Groups all initialization parameters into a single named object.
 */
export interface CreatePluginHooksConfig {
  resolvedRoles: ResolvedRole[];
  session: ISessionClient;
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  directory?: string;
  roleboxDir?: string;
  globalSkillsDir?: string;
  configDir?: string;
  builtinDir?: string;
  /**
   * Explicit capability declaration for the host that owns this entry.
   * Preferred over `platformId`: the entry knows what its platform supports.
   */
  capabilities?: PlatformCapabilities;
  /**
   * Platform id used to resolve `capabilities` when they are not declared.
   * An unknown or omitted id resolves to the minimal set (with a warning) —
   * never to opencode's.
   */
  platformId?: string;
  /**
   * The host's native→canonical event translation. REQUIRED on this
   * composition path: the event handler it installs is the host's event
   * stream, and requiring the normalizer prevents silent degradation to an
   * event pipeline that never sees a real event.
   */
  normalizeEvent: (raw: unknown) => CanonicalEvent;
  /**
   * Declared-graph tool face assembled by the host's own outcome capability
   * layer. Forwarded to the context so the tool service registers `graph_*`
   * tools; absent means the host has no such layer and registers none.
   */
  outcomeGraphTools?: Record<string, CanonicalToolDef>;
  isGraphWorker?: (sessionID: string) => boolean;
  /**
   * Platform agent registrar supplied by the host entry that owns the
   * platform's registration mechanics. Forwarded to the context; absent means
   * this host has no registrar and agent-file sync is skipped.
   */
  agentRegistrar?: IAgentRegistrar;
  /**
   * Host-owned handlers the core does not itself provide (the opencode config
   * contribution, for example). Merged into the returned map on both the
   * healthy and the degraded path, so a host handler is never lost because a
   * core service degraded.
   */
  extraHandlers?: Record<string, unknown>;
}

export async function createPluginHooks(config: CreatePluginHooksConfig) {
  const { resolvedRoles, session, roleFunctionsMap, directory, roleboxDir, globalSkillsDir, configDir, builtinDir, outcomeGraphTools } = config;
  const rawDir = directory ?? process.cwd();
  const dir = normalizeWorkspaceDir(rawDir);
  const capabilities =
    config.capabilities ?? resolvePlatformCapabilities(config.platformId);

  const core = new PluginCore();
  core.registerService(new HotReloadService());
  core.registerService(new DispatchService());
  core.registerService(new LoopService());
  core.registerService(new LspService());
  core.registerService(new NotificationService());
  core.registerService(new SessionService());
  core.registerService(new RecoveryService());
  core.registerService(new ExtensionService());
  core.registerService(new ToolService());
  core.registerService(new HookService());
  core.registerService(new HealthMonitorService());

  try {
    await core.init({ session, resolvedRoles, roleFunctionsMap, rawDirectory: rawDir, directory: dir, capabilities, normalizeEvent: config.normalizeEvent, outcomeGraphTools, isGraphWorker: config.isGraphWorker, agentRegistrar: config.agentRegistrar, core, bus: core.getBus(), roleboxDir, globalSkillsDir, configDir, builtinDir });
  } catch (err) {
    // A failed init may have left earlier services holding timers, watchers or
    // connections; dispose best-effort before propagating the failure.
    try {
      await core.dispose();
    } catch {
      // Best-effort cleanup; the original init error wins.
    }
    throw err;
  }

  let unregisterShutdown: () => void = () => {};
  let installedFatalReporter: (() => void) | undefined;
  const previousShutdownRegistered = hookState.shutdownRegistered;

  const finalizeHandlers = (handlers: Record<string, unknown>): Record<string, unknown> => {
    const providedDispose = handlers.dispose;
    return {
      ...handlers,
      dispose: async () => {
        unregisterShutdown();
        try {
          if (typeof providedDispose === "function") {
            await (providedDispose as () => Promise<void> | void)();
          }
        } finally {
          await core.dispose();
        }
      },
    };
  };

  try {
    // Register this core with the process-wide shutdown coordinator. Every
    // registered PluginCore is disposed and the shared state is flushed exactly
    // once, instead of the first core's closure owning process shutdown.
    unregisterShutdown = processShutdown.register(() => core.dispose());
    hookState.shutdownRegistered = true;
    if (!fatalReporterInstalled) {
      fatalReporterInstalled = true;
      // Process-fatal reporter: on uncaughtException/unhandledRejection it runs
      // the same shutdown path and writes ONE log entry per event type. An
      // `unhandledRejection` is observe-only by default; a SOLE-OWNER
      // `uncaughtException` additionally exits 1 — the host default this
      // listener would otherwise suppress.
      installedFatalReporter = new ProcessFatalReporter({ flush: () => processShutdown.flushSync() }).install();
    }

    const loopService = core.getService<LoopService>(SERVICE_NAMES.loop);
    if (loopService && !loopService.isDegraded()) {
      const loopManager = loopService.getLoopManager();
      hookState.activeLoopManager = loopManager;
      activeLoopManager = loopManager;
    }

    const hookService = core.getService<HookService>(SERVICE_NAMES.hook);
    if (!hookService) {
      // hook-service was never registered — unexpected in this composition (it is
      // always registered), but never return undefined to opencode.
      logEvent("plugin-hooks.hook-service-unavailable", {
        degradedServices: listDegradedServices(core),
      });
      return finalizeHandlers({ ...buildNoOpHandlers(), ...config.extraHandlers });
    }

    const handlers = hookService.getHandlers();
    if (!handlers || Object.keys(handlers).length === 0) {
      // hook-service was skipped or degraded (init never ran, so its handler
      // wrapper is empty). Log the degraded service chain and fall back to no-op
      // handlers — never return undefined, which would break opencode's hook
      // registration. Host handlers still win over the no-ops.
      logEvent("plugin-hooks.handlers-uninitialized", {
        degradedServices: listDegradedServices(core),
        failedServiceChain: [SERVICE_NAMES.hook, ...listDegradedServices(core)],
      });
      return finalizeHandlers({ ...buildNoOpHandlers(), ...config.extraHandlers });
    }

    return finalizeHandlers({ ...handlers, ...config.extraHandlers });
  } catch (err) {
    // Registration succeeded but handler assembly failed: undo every process-
    // level registration and dispose the core so nothing leaks.
    try {
      unregisterShutdown();
    } catch {
      // Best-effort cleanup.
    }
    if (installedFatalReporter) {
      try {
        installedFatalReporter();
      } catch {
        // Best-effort cleanup.
      }
      fatalReporterInstalled = false;
    }
    hookState.shutdownRegistered = previousShutdownRegistered;
    try {
      await core.dispose();
    } catch {
      // Best-effort cleanup; the original error wins.
    }
    throw err;
  }
}
