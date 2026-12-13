import type { DispatchManagerConfig } from "../types.ts";
import {
  DEFAULT_BUDGET_SAMPLE_INTERVAL_MS,
  hasBudgetLimits,
} from "../config.ts";

/**
 * Live role-scoped config and budget lookups injected by DispatchManager.
 *
 * These are callbacks rather than config snapshots so hot-reloaded role configs
 * (`updateDispatchConfigs`) take effect without rebuilding the orchestrator.
 */
export interface OrchestratorRoleConfigDeps {
  /** Resolve the effective (role-scoped) config for a dispatched agent. */
  resolveConfigForAgent: (agentId: string) => DispatchManagerConfig;
  /** True when the manager config or any role config declares a budget limit. */
  hasAnyBudgetLimits: () => boolean;
  /** Minimum budget sampling interval across manager and role configs. */
  getBudgetSampleIntervalMs: () => number;
}

/**
 * Base manager config plus optional role-scoped lookups. Focused tests may
 * omit `roleConfig` to exercise the manager-level fallback path.
 */
export interface OrchestratorConfigDeps {
  config: DispatchManagerConfig;
  roleConfig?: OrchestratorRoleConfigDeps;
}

/** Effective config for an agent, falling back to the manager base config. */
export function effectiveConfigForAgent(
  deps: OrchestratorConfigDeps,
  agentId: string,
): DispatchManagerConfig {
  return deps.roleConfig?.resolveConfigForAgent(agentId) ?? deps.config;
}

/** True when the manager base config or any role config declares budget limits. */
export function hasConfiguredBudgetLimits(deps: OrchestratorConfigDeps): boolean {
  return deps.roleConfig?.hasAnyBudgetLimits() ?? hasBudgetLimits(deps.config);
}

/** Minimum effective budget sampling interval across manager/role configs. */
export function effectiveBudgetSampleIntervalMs(deps: OrchestratorConfigDeps): number {
  return (
    deps.roleConfig?.getBudgetSampleIntervalMs() ??
    deps.config.budgetSampleIntervalMs ??
    DEFAULT_BUDGET_SAMPLE_INTERVAL_MS
  );
}
