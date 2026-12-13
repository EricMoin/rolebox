import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { ExtensionRegistry } from "../../extensions/index.ts";
import { createSubLogger } from "../../logger.ts";
import type { RecoveryStrategy } from "../../recovery/types.ts";
import type { RecoveryEngine } from "../../recovery/engine.ts";
import type { RecoveryService } from "./recovery-service.ts";
import { adaptExtensionPattern } from "../../recovery/extension-pattern.ts";
import { optionalDispatchManager } from "./dependency-access.ts";

const log = createSubLogger(SERVICE_NAMES.extension);

/**
 * Owns the ExtensionRegistry lifecycle and bridges extension-loaded
 * strategies/patterns into the RecoveryEngine and DispatchManager.
 *
 * Init order: must run after dispatch-service and recovery-service
 * because it bridges into both engines.
 */
export class ExtensionService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.extension;
  readonly dependencies: readonly ServiceName[] = [SERVICE_NAMES.dispatch, SERVICE_NAMES.recovery];

  private extensionRegistry?: ExtensionRegistry;
  private extensionLoadFailures = 0;
  private bridgedEngine?: RecoveryEngine;
  private bridgedStrategies = new Set<string>();
  private bridgedPatterns = new Set<string>();

  async init(ctx: PluginContext): Promise<void> {
    // Re-init without an explicit dispose must not leave the previous
    // generation's extension registrations behind.
    await this.dispose();
    this.extensionLoadFailures = 0;
    const registry = new ExtensionRegistry();
    this.extensionRegistry = registry;

    const { resolvedRoles, directory } = ctx;

    // Load per-role extensions
    for (const role of resolvedRoles) {
      if (role.config.extensions) {
        try {
          await registry.loadExtensions(role.config.extensions, directory);
          log.debug("Loaded extensions for role", { role: role.id });
        } catch (err) {
          this.extensionLoadFailures++;
          log.warn("Failed to load extensions for role", {
            role: role.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Bridge loaded strategies/patterns into RecoveryEngine
    const recoveryService = ctx.core.getService<RecoveryService>(SERVICE_NAMES.recovery);
    const recoveryEngine = recoveryService?.getRecoveryEngine();

    this.bridgedEngine = recoveryEngine;
    if (recoveryEngine) {
      for (const [name, mod] of registry.getLoadedStrategies()) {
        if (typeof mod.execute !== "function") {
          log.warn("Skipping invalid extension recovery strategy", { name });
          continue;
        }
        // The extension module contract leaves execute's result broad; the
        // registry/typeof guard above establishes the runtime shape.
        const strategy = { name, execute: mod.execute } as RecoveryStrategy;
        recoveryEngine.registerStrategy(strategy);
        this.bridgedStrategies.add(name);
      }
      for (const [name, mod] of registry.getLoadedPatterns()) {
        const pattern = adaptExtensionPattern(name, mod);
        if (!pattern) {
          log.warn("Skipping invalid extension recovery pattern", { name });
          continue;
        }
        recoveryEngine.registerErrorPattern(pattern);
        this.bridgedPatterns.add(name);
      }
    }

    // Bridge the recovery snapshot into dispatch when dispatch is available;
    // a capability-degraded dispatch service has no manager to bridge into.
    const dispatchManager = optionalDispatchManager(ctx.core);

    if (recoveryEngine && dispatchManager) {
      dispatchManager.setRecoverySnapshotProvider(() => recoveryEngine.getMetrics());
    }
  }

  async dispose(): Promise<void> {
    if (this.bridgedEngine) {
      for (const name of this.bridgedStrategies) {
        this.bridgedEngine.getStrategyRegistry().unregister(name);
      }
      for (const name of this.bridgedPatterns) {
        this.bridgedEngine.getPatternRegistry().unregister(name);
      }
    }
    this.bridgedEngine = undefined;
    this.bridgedStrategies.clear();
    this.bridgedPatterns.clear();
    const registry = this.extensionRegistry;
    this.extensionRegistry = undefined;
    try {
      await registry?.dispose();
    } catch (err) {
      log.warn("ExtensionRegistry dispose failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  getExtensionRegistry(): ExtensionRegistry | undefined {
    return this.extensionRegistry;
  }

  health(): ServiceHealth {
    if (!this.extensionRegistry) {
      return { status: "unhealthy", detail: "ExtensionRegistry not initialized" };
    }
    if (this.extensionLoadFailures > 0) {
      return { status: "degraded", detail: `${this.extensionLoadFailures} extension load failure(s)` };
    }
    return { status: "healthy" };
  }
}
