/**
 * DshRoleboxReloader — dsh (DeepSeek Harness) in-process, NON-DESTRUCTIVE role
 * reload.
 *
 * Mirrors the full-reload path of the opencode-only HotReloadService
 * (`src/core/services/hot-reload-service.ts:299-385`) with the dsh-specific
 * substitutes for the platform seams that service reaches through
 * `PluginContext`:
 *
 * | HotReloadService (opencode)              | dsh substitute                          |
 * | ---------------------------------------- | --------------------------------------- |
 * | `ctx.resolvedRoles` / `ctx.roleFunctionsMap` | the SAME mutable objects injected here |
 * | `ctx.agentRegistrar.sync(...)` per reload | the EXISTING {@link DshAgentRegistrar} instance |
 * | `ctx.core.restartService("dispatch-service")` (:372) | `refreshRoleSnapshotTools` (dispose + re-register role-snapshot tools) + `refreshSkills` (skill-catalog invalidation) |
 *
 * The dsh platform has no dispatch service to restart: graph nodes and loop
 * rounds dispatch through {@link DshDispatchAdapter}, which resolves providers
 * from the registrar at spawn time, so re-syncing the registrar IS the refresh
 * for dispatch. The two consumers that hold a *captured* snapshot of role
 * state are the role-snapshot tools (`asset_search` / `asset_inspect` /
 * `asset_validate` / `reference_search` / `load_reference` / `load_role_skill`,
 * built from the roles array) and the
 * lazy dsh skill provider (which reads the same array at `list()` time).
 *
 * ── Why the injected state is mutated IN PLACE ─────────────────────────────
 * Downstream consumers capture the *references*: the skill provider receives
 * the roles ARRAY (`DshSkillProviderDeps.roles`), the system-prompt adapter
 * and the spawn-context provider close over the role-functions Map, and
 * `resolveAllRoles` only ever ADDS to the shared map (it never clears it, so a
 * stale entry survives a naive re-resolve). A reload therefore clears and
 * refills the existing containers instead of replacing them
 * (`hot-reload-service.ts:327-334`).
 *
 * ── Atomicity ──────────────────────────────────────────────────────────────
 * Re-initialization, discovery and re-resolution run against LOCAL containers
 * and a captured model-resolver snapshot. The agent sync and every post-swap
 * mutation run inside one rollback boundary: if any of them throws (including
 * a registrar sync failure), the previous roles, functions, open-role registry
 * and model-resolver state are restored and the previous agent catalog is
 * re-synced, so no partially-swapped state is observable.
 *
 * This module performs NO filesystem or git mutation — role configs, skills
 * and memory files are only ever read.
 *
 * @module
 */

import { createSubLogger } from "../../../../logger.ts";
import { discoverRoles } from "../../../../loader/role-loader.ts";
import {
  resolveAllRoles,
  type ResolveContext,
} from "../../../../resolver/orchestrator.ts";
import { collectOpenRoles } from "../../../../resolver/open-roles.ts";
import type { OpenRoleEntry } from "../../../../resolver/open-roles.ts";
import { roleOpenRegistry } from "../../../../resolver/registry.ts";
import {
  initModelResolver,
  restoreModelResolverSnapshot,
  snapshotModelResolver,
} from "../../../../resolver/model-resolver.ts";
import { syncAllAgents } from "../../../../sync/agent-files.ts";
import { invalidateAssetIndex } from "../../../../asset/asset-search.ts";
import { applyProjectConfig } from "../../../../project-config.ts";
import type { RoleboxDirectories } from "../../../factory.ts";
import type { IAgentRegistrar } from "../../../ports/agent-registrar.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../types.ts";

const log = createSubLogger("dsh-rolebox-reload");

/**
 * Sealed outcome of {@link DshRoleboxReloader.reload}. The dsh reloader only
 * performs full reloads, so its `reloaded` arm always carries the
 * full-reload counts. `disabled` and `busy` mean nothing was attempted and
 * are NOT errors; `failed` carries the reason and leaves the previous state
 * preserved. Deliberately a separate union from the opencode-only
 * `HotReloadResult` — no platform → core-service import edge exists.
 */
export type DshRoleboxReloadResult =
  | { kind: "reloaded"; discovered: number; resolved: number; skipped: number }
  | { kind: "disabled" }
  | { kind: "busy" }
  | { kind: "failed"; reason: string };

/** Dependencies for {@link DshRoleboxReloader}. */
export interface DshRoleboxReloaderOptions {
  /** The role directories the runtime was booted from (factory.ts). */
  directories: RoleboxDirectories;
  /**
   * The workspace's MUTABLE resolved-roles array — the SAME reference the
   * runtime handed to every consumer. Mutated in place, never reassigned.
   */
  resolvedRoles: ResolvedRole[];
  /**
   * The workspace's MUTABLE roleId/subagentId → functions map — mutated in
   * place (cleared + refilled), never reassigned.
   */
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  /**
   * The EXISTING registrar instance the boot path built. Its `sync` is
   * diff/idempotent (`agent-registrar.ts:793-842`), so re-registering an
   * unchanged role is a no-op and only changed/added/removed agents are
   * touched.
   */
  registrar: IAgentRegistrar;
  /**
   * Role-snapshot tool refresh seam: disposes the previously
   * registered generation of `asset_search` / `asset_inspect` /
   * `asset_validate` / `reference_search` / `load_reference` / `load_role_skill`
   * and registers a fresh one built
   * from the passed roles. This is the dsh-plugin's
   * `registerRoleSnapshotTools` handle.
   */
  refreshRoleSnapshotTools: (roles: ResolvedRole[]) => number;
  /**
   * Skill-catalog refresh seam: invalidates the dsh `ctx.skills` catalog so
   * the re-resolved roles are advertised on the next lookup. This is the
   * dsh-plugin's `refreshSkillCatalog` (a no-op when no skill provider is
   * registered, e.g. a headless profile).
   */
  refreshSkills: () => void;
  /**
   * Optional project-level default role, re-promoted after each reload
   * (mirrors `src/entries/dsh.ts`).
   */
  defaultRole?: string;
}

/**
 * In-process role reloader for the dsh web plugin. Construct once per plugin
 * boot, then call {@link reload} on demand (the `POST /rolebox/reload` route).
 */
export class DshRoleboxReloader {
  private readonly directories: RoleboxDirectories;
  private readonly resolvedRoles: ResolvedRole[];
  private readonly roleFunctionsMap: Map<string, ResolvedFunction[]>;
  private readonly registrar: IAgentRegistrar;
  private readonly refreshRoleSnapshotTools: (roles: ResolvedRole[]) => number;
  private readonly refreshSkills: () => void;
  private readonly defaultRole: string | undefined;

  /** `ROLEBOX_HOT_RELOAD` kill switch, evaluated once at construction. */
  private readonly disabled: boolean;

  /** Single-flight guard: a second concurrent reload is rejected. */
  private isReloading = false;

  constructor(options: DshRoleboxReloaderOptions) {
    this.directories = options.directories;
    this.resolvedRoles = options.resolvedRoles;
    this.roleFunctionsMap = options.roleFunctionsMap;
    this.registrar = options.registrar;
    this.refreshRoleSnapshotTools = options.refreshRoleSnapshotTools;
    this.refreshSkills = options.refreshSkills;
    this.defaultRole = options.defaultRole;

    // Mirrors HotReloadService.init() (:73-81): ROLEBOX_HOT_RELOAD=false|0
    // disables the capability rather than failing it.
    this.disabled =
      process.env.ROLEBOX_HOT_RELOAD === "false" ||
      process.env.ROLEBOX_HOT_RELOAD === "0";
    if (this.disabled) {
      log.info("dsh role reload disabled by env var");
    }
  }

  /** True when the `ROLEBOX_HOT_RELOAD` kill switch disabled this reloader. */
  get isDisabled(): boolean {
    return this.disabled;
  }

  /**
   * Re-discover and re-resolve every role, then refresh every consumer that
   * captured the previous role state.
   *
   * Never throws: a failure is caught and reported as
   * `{ kind: "failed", reason }`, with the previous state preserved. A second
   * concurrent call is rejected by the single-flight guard as
   * `{ kind: "busy" }`.
   */
  async reload(): Promise<DshRoleboxReloadResult> {
    if (this.disabled) return { kind: "disabled" };

    // Concurrency guard (mirrors hot-reload-service.ts:185-190).
    if (this.isReloading) {
      log.warn("Role reload skipped — another reload is already in progress");
      return { kind: "busy" };
    }
    this.isReloading = true;

    try {
      return await this.performFullReload();
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.error("Role reload failed — previous state preserved", {
        error: errorMsg,
      });
      return { kind: "failed", reason: errorMsg };
    } finally {
      this.isReloading = false;
    }
  }

  /**
   * Full re-discovery + re-resolution (mirrors
   * `hot-reload-service.ts:299-385`).
   */
  private async performFullReload(): Promise<DshRoleboxReloadResult> {
    log.info("Role reload — full re-discovery and re-resolution");

    // Snapshot the pre-reload state BEFORE any global or registrar mutation.
    const previousRoles = [...this.resolvedRoles];
    const previousFunctions = new Map(this.roleFunctionsMap);
    const previousOpenRegistry = new Map(roleOpenRegistry);
    const previousModelResolver = snapshotModelResolver();
    let agentsSyncAttempted = false;
    let swapAttempted = false;
    let snapshotToolsRefreshAttempted = false;

    try {
      // 1. Re-initialize the model resolver so edits to the platform config take
      //    effect without a process restart (:302-304). This mutates module
      //    globals; the enclosing catch restores the snapshot on failure.
      initModelResolver(this.directories.configDir, this.directories.platformId);

      // 2. Re-discover roles from disk.
      const newRoles = await discoverRoles(this.directories.roleboxDir);

      // 3. Resolve into LOCAL containers — the shared resolvedRoles array and
      //    roleFunctionsMap stay untouched until every fallible step succeeded
      //    (:309-320).
      const localRoleFunctionsMap = new Map<string, ResolvedFunction[]>();
      const resolverCtx: ResolveContext = {
        roleboxDir: this.directories.roleboxDir,
        globalSkillsDir: this.directories.globalSkillsDir,
        configDir: this.directories.configDir,
        builtinDir: this.directories.builtinDir,
        roleFunctionsMap: localRoleFunctionsMap,
      };
      const newResolvedRoles = await resolveAllRoles(newRoles, resolverCtx);

      // 4. Sync the agent catalog against the SAME registrar instance (:323).
      //    The registrar diffs the new definitions against its catalog, so
      //    unchanged agents are left registered untouched. Strict mode makes a
      //    mid-sync registrar failure throw into the rollback boundary.
      agentsSyncAttempted = true;
      await syncAllAgents(newResolvedRoles, this.registrar, { strict: true });

      // 5. Swap the resolved roles in place, keeping the array reference
      //    stable for every consumer that captured it (:326-328).
      swapAttempted = true;
      this.resolvedRoles.length = 0;
      this.resolvedRoles.push(...newResolvedRoles);

      // 5.5. Atomically swap the shared functions map (:330-334).
      this.roleFunctionsMap.clear();
      for (const [key, value] of localRoleFunctionsMap) {
        this.roleFunctionsMap.set(key, value);
      }

      // 5.6. Refresh the shared top-level teammate directory.
      const newOpenRegistry = collectOpenRoles(newResolvedRoles);
      roleOpenRegistry.clear();
      for (const [key, value] of newOpenRegistry) {
        roleOpenRegistry.set(key, value);
      }

      // 6. Invalidate the asset-search module-level index (:365). Required
      //    BECAUSE the roles array is mutated in place: the index is keyed by
      //    array reference identity, so an un-invalidated cache would keep
      //    serving the pre-reload assets.
      invalidateAssetIndex();

      // 7. Re-apply the project default role, mirroring the boot promotion
      //    (`src/entries/dsh.ts`) on the freshly resolved set.
      if (this.defaultRole) {
        applyProjectConfig(this.resolvedRoles, { defaultRole: this.defaultRole });
      }

      // 8. dsh substitute for restartService("dispatch-service") (:367-372):
      //    dispose + re-register the role-snapshot tool generation, then
      //    refresh the skill catalog. There is no dispatch service on dsh.
      snapshotToolsRefreshAttempted = true;
      this.refreshRoleSnapshotTools(this.resolvedRoles);
      this.refreshSkills();

      const discovered = newRoles.size;
      const resolved = newResolvedRoles.length;
      const skipped = discovered - resolved;
      log.info("Role reload complete", { discovered, resolved, skipped });
      return { kind: "reloaded", discovered, resolved, skipped };
    } catch (err) {
      // Roll back every mutation made after the snapshot so no partially
      // swapped state is observable.
      restoreModelResolverSnapshot(previousModelResolver);
      if (swapAttempted) {
        this.restore(previousRoles, previousFunctions, previousOpenRegistry);
      }
      // Only when this attempt reached the tool refresh does the role-snapshot
      // generation need rebuilding from the restored array (its asset closure
      // is captured at build time). A failure before step 8 leaves the previous
      // generation untouched. Best effort: if the seam failed once, a second
      // failure is logged, never rethrown over the original error.
      if (snapshotToolsRefreshAttempted) {
        try {
          this.refreshRoleSnapshotTools(this.resolvedRoles);
        } catch (rebuildErr) {
          log.warn("role-snapshot rollback failed", {
            error: rebuildErr instanceof Error ? rebuildErr.message : String(rebuildErr),
          });
        }
      }
      if (agentsSyncAttempted) {
        try {
          await syncAllAgents(previousRoles, this.registrar, { strict: true });
        } catch (rollbackErr) {
          log.warn("agent catalog rollback failed", {
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        }
      }
      throw err;
    }
  }

  /** Restore the pre-swap in-memory state, in place. */
  private restore(
    previousRoles: ResolvedRole[],
    previousFunctions: Map<string, ResolvedFunction[]>,
    previousOpenRegistry: Map<string, OpenRoleEntry>,
  ): void {
    this.resolvedRoles.length = 0;
    this.resolvedRoles.push(...previousRoles);

    this.roleFunctionsMap.clear();
    for (const [key, value] of previousFunctions) {
      this.roleFunctionsMap.set(key, value);
    }

    roleOpenRegistry.clear();
    for (const [key, value] of previousOpenRegistry) {
      roleOpenRegistry.set(key, value);
    }

    // The refresh seam may have rebuilt the role-snapshot tools — and thereby
    // re-warmed the asset index — from the NEW roles before a later step threw.
    // Invalidate once more so the index is rebuilt lazily from the restored
    // array. The tool generation itself holds that array by reference, so it
    // needs no re-registration to observe the rollback.
    invalidateAssetIndex();

    log.warn("Role reload rolled back — previous state restored");
  }
}
