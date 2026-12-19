/**
 * Shared DispatchManager factory.
 *
 * Platform-agnostic: does NOT import from @opencode-ai/plugin or
 * @earendil-works/pi-coding-agent. Both platform entry points
 * (DispatchService on OpenCode, pi-extension on Pi) use this factory
 * to construct a DispatchManager with identical configuration and
 * lineage registration logic.
 *
 * @module
 */

import { DispatchManager } from "./core/manager.ts";
import {
  mergeConfig,
  resolveEnvConfig,
  DEFAULT_CONFIG,
} from "./config.ts";
import type { DispatchManagerConfig } from "./config.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../types.ts";
import { RoleMode } from "../constants.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("dispatch-factory");

/** Options for createDispatchManager. */
export interface CreateDispatchManagerOptions {
  /** Platform-specific session client (OpenCode SDK, Pi process spawn, etc.). */
  sessionClient: ISessionClient;
  /** Fully resolved roles (with subagents already expanded). */
  resolvedRoles: ResolvedRole[];
  /** Directory used for task state persistence. */
  storeDirectory: string;
  /** Optional primary role override (if omitted, the factory selects among the
   *  roles with mode: primary — preferring the first that carries a dispatch
   *  config block, falling back to the first primary in array order). */
  primaryRole?: ResolvedRole;
  /** Optional config overrides applied with highest precedence. */
  configOverrides?: Partial<DispatchManagerConfig>;
}

/** Return value of createDispatchManager. */
export interface CreateDispatchManagerResult {
  manager: DispatchManager;
  resolvedSubagents: Map<string, { parentFullId: string }>;
  subagentModelKey: Map<string, string>;
  /** Set if `recover()` failed. The manager is still usable with empty state. */
  recoverError?: Error;
}

/**
 * Result of {@link buildSubagentLineage}.
 */
export interface SubagentLineageResult {
  resolvedSubagents: Map<string, { parentFullId: string }>;
  subagentModelKey: Map<string, string>;
  /** Maps every resolved subagent (any nesting depth) and every root role id
   *  to the id of its OWNING root role — the role prefix of composite
   *  concurrency keys and the key into roleConfigs. */
  subagentRoleKey: Map<string, string>;
}

/**
 * Builds resolvedSubagents, subagentModelKey, and subagentRoleKey maps from
 * resolved roles. Models cascade down: a child without an explicit model
 * inherits its parent's model. subagentRoleKey maps every descendant subagent
 * (any nesting depth) to the ROOT role id at the top-level call, so role-scoped
 * configs and concurrency keys resolve uniformly regardless of depth.
 *
 * Exported separately so callers that already have a cached
 * DispatchManager (e.g., DispatchService on hot-reload) can rebuild
 * lineage maps without constructing a new manager.
 */
export function buildSubagentLineage(
  resolvedRoles: ResolvedRole[],
): SubagentLineageResult {
  const resolvedSubagents = new Map<string, { parentFullId: string }>();
  const subagentModelKey = new Map<string, string>();
  const subagentRoleKey = new Map<string, string>();

  function registerSubagentLineage(
    subagents: ResolvedSubAgent[],
    parentFullId: string,
    parentModel: string | undefined,
    rootRoleId: string,
  ): void {
    for (const sub of subagents) {
      const existing = resolvedSubagents.get(sub.id);
      if (existing) {
        log.warn(
          `duplicate subagent id "${sub.id}" (previous parent "${existing.parentFullId}", ` +
            `overwriting with parent "${parentFullId}")`,
        );
      }
      resolvedSubagents.set(sub.id, { parentFullId });
      const model = sub.config.model ?? parentModel;
      const key = model ? model : "default";
      subagentModelKey.set(sub.id, key);
      subagentRoleKey.set(sub.id, rootRoleId);
      if (sub.subagents.length > 0) {
        registerSubagentLineage(sub.subagents, sub.id, model, rootRoleId);
      }
    }
  }

  for (const role of resolvedRoles) {
    // Root role ids map to themselves — covers graph dispatch of a root role
    // id and gives role-scoped resolution a uniform entry for every role.
    subagentRoleKey.set(role.id, role.id);
    registerSubagentLineage(
      role.subagents,
      role.id,
      role.config.model,
      role.id,
    );
  }

  return { resolvedSubagents, subagentModelKey, subagentRoleKey };
}

/**
 * Merge one role's effective dispatch config with the shared precedence:
 * default → role dispatch config → env → explicit overrides.
 */
function resolveRoleDispatchConfig(
  role: ResolvedRole | undefined,
  envConfig: Partial<DispatchManagerConfig>,
  configOverrides?: Partial<DispatchManagerConfig>,
): DispatchManagerConfig {
  return mergeConfig(DEFAULT_CONFIG, role?.dispatchConfig, envConfig, configOverrides);
}

/**
 * Build per-role merged dispatch configs for EVERY resolved role.
 *
 * Each role (primary and subagent modes alike) gets an entry: the merged
 * result of default → role dispatch config → env overrides → configOverrides.
 * The manager-wide finalConfig (governed by the effective primary role) is
 * separate and still built inside createDispatchManager — this map feeds
 * role-scoped config resolution (effectiveConfigFor) and per-role
 * concurrency limits.
 */
function buildRoleConfigsWithEnv(
  resolvedRoles: ResolvedRole[],
  envConfig: Partial<DispatchManagerConfig>,
  configOverrides?: Partial<DispatchManagerConfig>,
): Map<string, DispatchManagerConfig> {
  const roleConfigs = new Map<string, DispatchManagerConfig>();
  for (const role of resolvedRoles) {
    roleConfigs.set(role.id, resolveRoleDispatchConfig(role, envConfig, configOverrides));
  }
  return roleConfigs;
}

export function buildRoleConfigs(
  resolvedRoles: ResolvedRole[],
  configOverrides?: Partial<DispatchManagerConfig>,
): Map<string, DispatchManagerConfig> {
  return buildRoleConfigsWithEnv(resolvedRoles, resolveEnvConfig(), configOverrides);
}

/**
 * Create a fully initialized DispatchManager.
 *
 * Handles subagent lineage registration, config merge (default → primary
 * role dispatch config → env overrides → configOverrides), manager
 * construction, setStoreDirectory, and recover().
 *
 * If recover() fails, the error is returned as `recoverError` in the
 * result rather than thrown. The manager is still usable with empty state.
 * Platform entry points decide how to handle recovery failure (OpenCode
 * degrades gracefully; Pi aborts initialization).
 */
export async function createDispatchManager(
  opts: CreateDispatchManagerOptions,
): Promise<CreateDispatchManagerResult> {
  const {
    sessionClient,
    resolvedRoles,
    storeDirectory,
    primaryRole,
    configOverrides,
  } = opts;

  // 1. Build subagent lineage maps.
  const { resolvedSubagents, subagentModelKey, subagentRoleKey } =
    buildSubagentLineage(resolvedRoles);

  // 2. Build per-role merged dispatch configs (every resolved role gets an
  // entry, not just primaries) — feeds role-scoped config resolution and
  // per-role concurrency limits downstream.
  const envConfig = resolveEnvConfig();
  const roleConfigs = buildRoleConfigsWithEnv(resolvedRoles, envConfig, configOverrides);

  // 3. Determine primary role if not provided.
  const primaries = resolvedRoles.filter(
    (r) => r.config.mode === RoleMode.Primary,
  );
  let effectivePrimaryRole = primaryRole;
  if (!effectivePrimaryRole) {
    if (primaries.length > 1) {
      // Multiple primaries: prefer the first (in resolvedRoles array order)
      // that carries a dispatch config block (the config-bearing role);
      // otherwise keep the historical first-primary pick.
      effectivePrimaryRole =
        primaries.find((r) => r.dispatchConfig !== undefined) ?? primaries[0];
    } else {
      effectivePrimaryRole = primaries[0];
    }
    if (primaries.length > 1) {
      log.debug(
        `multiple roles declare mode: primary (${primaries.map((r) => r.id).join(", ")}); ` +
          `using "${effectivePrimaryRole?.id ?? "none"}" as the dispatch primary`,
      );
    }
  }

  // 4. Merge config with precedence: default → role dispatch config → env → overrides.
  const finalConfig = resolveRoleDispatchConfig(
    effectivePrimaryRole,
    envConfig,
    configOverrides,
  );

  // 5. Construct DispatchManager.
  const manager = new DispatchManager(
    sessionClient,
    finalConfig,
    subagentModelKey,
    roleConfigs,
    subagentRoleKey,
    storeDirectory,
  );

  // 6. Set store directory and recover.
  manager.setStoreDirectory(storeDirectory);
  let recoverError: Error | undefined;
  try {
    await manager.recover();
  } catch (err) {
    recoverError = err instanceof Error ? err : new Error(String(err));
  }

  return { manager, resolvedSubagents, subagentModelKey, recoverError };
}
