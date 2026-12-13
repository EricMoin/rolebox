import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { ResolvedFunction, ResolvedRole } from "../types.ts";
import type { DispatchManager } from "../dispatch/core/manager.ts";
import type { LoopCoordinator } from "../loop/coordinator.ts";
import type { CustomHookRegistry } from "./custom/registry.ts";
import type { RecoveryEngine } from "../recovery/engine.ts";
import type { BuiltInHookRegistry } from "../recovery/builtin/registry.ts";
import type { NotificationManager } from "../notifications/manager.ts";
import type { ExtensionRegistry } from "../extensions/registry.ts";
import type { MemorySummaryStore } from "../memory/store.ts";

export interface HookDeps {
  /** Platform-agnostic session client. */
  session: ISessionClient;
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  roleMap: Map<string, ResolvedRole>;
  /** Host-confirmed attempt sessions, including workers recovered after restart. */
  isGraphWorker?: (sessionID: string) => boolean;
  /** Tools registered by this host for the session; absence advertises no computer capabilities. */
  availableTools?: (sessionID: string) => readonly string[];
  dir: string;
  dispatchManager: DispatchManager;
  loopManager: LoopCoordinator;
  customHooks: CustomHookRegistry;
  recoveryEngine?: RecoveryEngine;
  builtInHooks?: BuiltInHookRegistry;
  /**
   * Direct-mode chat activity sink for hosts whose chat.message hook is not
   * part of their lifecycle event stream (Pi). Lifecycle events are never
   * delivered through this field: NotificationService (EventBus) or the Pi
   * bridge subscriptions own them, so each event is handled exactly once.
   */
  notificationManager?: NotificationManager;
  extensionRegistry?: ExtensionRegistry;
  builtinConfig?: Record<string, boolean>;
  /**
   * Lazy, service-owned memory summary store. Reusing one connection avoids
   * reopening/validating the SQLite schema on every system-prompt transform.
   * The owner closes it on dispose; callers must not close the returned store.
   */
  memoryStoreProvider?: () => MemorySummaryStore;
  /**
   * Resolved subagent registry (subagent id → owning parent). Retained for
   * host adapters that assemble it; the turn-end pipeline no longer consumes
   * it.
   * @deprecated No hook pipeline reads this field. Remove it once host
   * assemblers (hook-service / pi hook-pipeline) stop passing it.
   */
  resolvedSubagents?: Map<string, { parentFullId: string }>;
}
