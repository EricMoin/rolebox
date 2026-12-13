import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { RecoveryEngine } from "../../recovery/engine.ts";
import { RecoveryStateStore } from "../../recovery/state.ts";
import { BuiltInHookRegistry } from "../../recovery/builtin/registry.ts";
import { registerBuiltinHooks } from "../../recovery/builtin/index.ts";
import {
  ERROR_RECOVERY_HOOK_KEYS,
  GUARD_HOOK_KEYS,
  findUnknownBuiltinConfigKeys,
} from "../../recovery/builtin/keys.ts";
import { parseRecoveryConfig, mergeRecoveryConfigs, mergeBuiltinFlags, DEFAULT_RECOVERY_CONFIG } from "../../recovery/config.ts";
import { hookState } from "../../hooks/state.ts";
import { createSubLogger, formatError } from "../../logger.ts";
import { runStartupCheck } from "../../recovery/startup-check.ts";
import type { StartupHealth } from "../../recovery/startup-check.ts";
import { stateDirFor } from "../../utils/state-paths.ts";

const log = createSubLogger(SERVICE_NAMES.recovery);

export class RecoveryService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.recovery;
  readonly dependencies: readonly ServiceName[] = [];
  readonly critical = true;

  private recoveryEngine?: RecoveryEngine;
  private builtInHookRegistry?: BuiltInHookRegistry;
  private builtinConfig?: Record<string, boolean>;
  private startupHealth: StartupHealth | undefined;
  /**
   * Workspaces that already reported a quarantine warning. Keyed by directory
   * instead of a single process-wide boolean so one workspace's warning never
   * suppresses another workspace's warning.
   */
  private static warnedQuarantineWorkspaces = new Set<string>();

  /** Reset the per-workspace quarantine warning registry (for testing). */
  static __resetNotifiedQuarantine(): void {
    RecoveryService.warnedQuarantineWorkspaces.clear();
  }

  async init(ctx: PluginContext): Promise<void> {
    const { resolvedRoles, directory, session: client } = ctx;
    const dir = directory;

    // Re-init starts a new generation: tear down any previous engine/registry
    // before deciding whether the new configuration creates another one.
    await this.teardownEngine();
    this.builtinConfig = undefined;
    this.startupHealth = undefined;

    // Collect builtin flags and recovery configs from all roles. A stable
    // role-id order makes conflicting config keys deterministic; every role
    // contributes instead of only the first discovered one.
    const builtinFlagsList: Record<string, boolean>[] = [];
    const recoveryConfigsList: unknown[] = [];
    const sortedRoles = [...resolvedRoles].sort((a, b) => a.id.localeCompare(b.id));

    for (const role of sortedRoles) {
      if (role.config.hooks) {
        if (role.config.hooks.builtin) {
          builtinFlagsList.push(role.config.hooks.builtin);
        }
        if (role.config.hooks.recovery) {
          recoveryConfigsList.push(role.config.hooks.recovery);
        }
      }
    }

    const builtinConfig = mergeBuiltinFlags(builtinFlagsList);

    // Unknown hooks.builtin keys have no effect on any built-in hook; warn so a
    // typo is visible instead of silently leaving a hook at its default.
    for (const key of findUnknownBuiltinConfigKeys(builtinConfig)) {
      log.warn(
        `Unknown hooks.builtin key "${key}" — no built-in hook uses it; this flag has no effect`,
      );
    }

    // Tiered defaults: error recovery hooks default ON, guard hooks default OFF
    // Apply tiered defaults only when user hasn't explicitly set a value
    for (const key of ERROR_RECOVERY_HOOK_KEYS) {
      if (builtinConfig[key] === undefined) {
        builtinConfig[key] = true;
      }
    }
    for (const key of GUARD_HOOK_KEYS) {
      if (builtinConfig[key] === undefined) {
        builtinConfig[key] = false;
      }
    }

    // Master recovery toggle defaults to true so the engine is created
    if (builtinConfig.recovery === undefined) {
      builtinConfig.recovery = true;
    }

    this.builtinConfig = builtinConfig;

    const recoveryConfig = recoveryConfigsList.length > 0
      ? parseRecoveryConfig(mergeRecoveryConfigs(recoveryConfigsList))
      : DEFAULT_RECOVERY_CONFIG;

    if (builtinConfig.recovery === true) {
      const recoveryStateStore = new RecoveryStateStore(dir);
      this.recoveryEngine = new RecoveryEngine(recoveryConfig, recoveryStateStore, {
        pendingCorrections: hookState.pendingCorrections,
        client,
      });
      this.builtInHookRegistry = new BuiltInHookRegistry();
      registerBuiltinHooks(this.builtInHookRegistry, this.recoveryEngine);
    } else {
      // Explicitly disabled: never keep exposing a previous generation's engine.
      this.recoveryEngine = undefined;
      this.builtInHookRegistry = undefined;
    }

    // Reuse the single startup check performed by PluginCore so quarantine,
    // tmp cleanup and lock breaking do not run twice. Direct service init in
    // tests without a PluginCore context falls back to its own check.
    const health: StartupHealth = ctx.startupHealth ?? runStartupCheck(dir, stateDirFor(dir));
    this.startupHealth = health;

    if (health.quarantined.length > 0 && !RecoveryService.warnedQuarantineWorkspaces.has(dir)) {
      RecoveryService.warnedQuarantineWorkspaces.add(dir);
      const fileList = health.quarantined.join(", ");
      log.warn(`State files quarantined during startup: ${fileList}. Some state may have been lost.`);
    }

    if (health.warnings.length > 0) {
      log.info("RecoveryService startup check warnings", { warnings: health.warnings });
    }
  }

  async dispose(): Promise<void> {
    await this.teardownEngine();
  }

  private async teardownEngine(): Promise<void> {
    const engine = this.recoveryEngine;
    this.recoveryEngine = undefined;
    this.builtInHookRegistry = undefined;
    if (!engine) return;
    try {
      await engine.dispose();
    } catch (err) {
      log.warn("RecoveryEngine dispose failed", { error: formatError(err).message });
    }
  }

  getRecoveryEngine(): RecoveryEngine | undefined { return this.recoveryEngine; }
  getBuiltInHookRegistry(): BuiltInHookRegistry | undefined { return this.builtInHookRegistry; }
  getBuiltinConfig(): Record<string, boolean> | undefined { return this.builtinConfig; }
  getStartupHealth(): StartupHealth | undefined { return this.startupHealth; }

  health(): ServiceHealth {
    if (this.startupHealth && this.startupHealth.quarantined.length > 0) {
      return {
        status: "degraded",
        detail: `${this.startupHealth.quarantined.length} state file(s) quarantined during startup`,
      };
    }
    if (!this.recoveryEngine) {
      // Recovery engine not created (possibly disabled by config)
      return { status: "healthy", detail: "recovery engine not created" };
    }
    // Check recovery metrics for high failure rate
    const metrics = this.recoveryEngine.getMetrics();
    const totalAttempts = metrics.totalAttempts;
    const abortedChains = metrics.abortedChains;
    if (totalAttempts > 10 && abortedChains / totalAttempts > 0.5) {
      return { status: "degraded", detail: `high abort rate: ${abortedChains}/${totalAttempts}` };
    }
    return { status: "healthy" };
  }
}
