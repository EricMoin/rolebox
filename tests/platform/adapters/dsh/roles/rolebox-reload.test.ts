
/**
 * DshRoleboxReloader — src/platform/adapters/dsh/roles/rolebox-reload.ts
 *
 * Verifies the dsh in-process, non-destructive role reload:
 *   - success: roles are re-resolved from disk INTO the captured array (same
 *     reference), the shared functions map and the open-role registry are
 *     swapped in place, the SAME registrar instance is re-synced, and the
 *     role-snapshot tool generation is rebuilt so it serves the NEW assets —
 *     which also proves the asset-index invalidation the in-place mutation
 *     requires (the index is keyed by array reference identity)
 *   - single-flight: a second concurrent call is rejected by the guard
 *   - kill switch: ROLEBOX_HOT_RELOAD=false|0 disables the reload without
 *     touching any state
 *   - mid-reload throw: the previous in-memory state is restored (roles,
 *     functions map, open-role registry, agent catalog)
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DshRoleboxReloader } from "../../../../../src/platform/adapters/dsh/roles/rolebox-reload.ts";
import type { DshRoleboxReloadResult } from "../../../../../src/platform/adapters/dsh/roles/rolebox-reload.ts";
import { buildRoleSnapshotTools } from "../../../../../src/platform/tool-assembly.ts";
import { DshToolFactory } from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type {
  DshToolDefinition,
  DshToolRunContext,
} from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import type { IAgentRegistrar } from "../../../../../src/platform/ports/agent-registrar.ts";
import {
  initModelResolver,
  resolveModel,
  restoreModelResolverSnapshot,
  snapshotModelResolver,
} from "../../../../../src/resolver/model-resolver.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";
import { RoleMode, SkillScope } from "../../../../../src/constants.ts";
import { roleOpenRegistry } from "../../../../../src/resolver/registry.ts";
import type { OpenRoleEntry } from "../../../../../src/resolver/open-roles.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../../src/types.ts";

// ── Fixtures ───────────────────────────────────────────────────────────────

let roleboxDir: string;
let configDir: string;
let globalSkillsDir: string;
let builtinDir: string;
let originalHotReloadEnv: string | undefined;
let originalXdgConfigHome: string | undefined;
let originalHome: string | undefined;
let originalOpencodeConfigDir: string | undefined;

beforeEach(() => {
  roleboxDir = mkdtempSync(join(tmpdir(), "rolebox-dsh-reload-"));
  configDir = join(roleboxDir, "config");
  globalSkillsDir = join(roleboxDir, "global-skills");
  // Empty built-in dir: the default function names simply do not resolve,
  // which keeps the fixture hermetic (no dependency on the package's own
  // functions/ directory) without failing role resolution.
  builtinDir = join(roleboxDir, "builtin");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(globalSkillsDir, { recursive: true });
  mkdirSync(builtinDir, { recursive: true });

  originalHotReloadEnv = process.env.ROLEBOX_HOT_RELOAD;
  delete process.env.ROLEBOX_HOT_RELOAD;

  // The dsh catalog seeds from opencode when dsh declares no models; redirect
  // that seed's config home, HOME .opencode pair and OPENCODE_CONFIG_DIR so no
  // real config is read.
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = roleboxDir;
  originalHome = process.env.HOME;
  process.env.HOME = join(roleboxDir, "home");
  originalOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = join(roleboxDir, "opencode-config-dir");
});

afterEach(() => {
  if (originalHotReloadEnv === undefined) delete process.env.ROLEBOX_HOT_RELOAD;
  else process.env.ROLEBOX_HOT_RELOAD = originalHotReloadEnv;
  if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
  else process.env.OPENCODE_CONFIG_DIR = originalOpencodeConfigDir;
  roleOpenRegistry.clear();
  rmSync(roleboxDir, { recursive: true, force: true });
});

/** Directories fixture mirroring resolveRoleboxDirectories()'s shape. */
function directories() {
  return { roleboxDir, globalSkillsDir, configDir, platformId: "dsh", builtinDir };
}

/** Write a role dir with role.yaml plus its role-local skills/<name>/SKILL.md. */
function writeRole(roleId: string, skillNames: string[], open = false): void {
  const dir = join(roleboxDir, roleId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "role.yaml"),
    [
      "name: " + roleId,
      "description: reload test role " + roleId,
      "prompt: You are " + roleId + ".",
      ...(open ? ["open: true"] : []),
      "skills:",
      ...skillNames.map((name) => "  - " + name),
    ].join("\n"),
    "utf-8",
  );
  for (const name of skillNames) {
    const skillDir = join(dir, "skills", name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: " + name,
        "description: The " + name + " asset.",
        "---",
        "# " + name,
        "",
      ].join("\n"),
      "utf-8",
    );
  }
}

/** Minimal pre-reload ResolvedRole fixture (a role that no longer exists on disk). */
function staleRole(roleId: string, skillName: string): ResolvedRole {
  return {
    id: roleId,
    config: {
      name: roleId,
      description: "stale pre-reload role",
      prompt: "You are stale.",
    },
    prompt: "You are stale.",
    skills: [
      {
        name: skillName,
        description: "The " + skillName + " asset.",
        scope: SkillScope.Rolebox,
        filePath: join(roleboxDir, roleId, "skills", skillName, "SKILL.md"),
        references: [],
      },
    ],
    functions: [],
    references: [],
    subagents: [],
  } as ResolvedRole;
}

/** Diff/idempotent IAgentRegistrar double, mirroring DshAgentRegistrar.sync. */
interface RegistrarSpy extends IAgentRegistrar {
  readonly syncCalls: AgentDefinition[][];
  readonly catalog: Map<string, AgentDefinition>;
}

function createRegistrarSpy(): RegistrarSpy {
  const catalog = new Map<string, AgentDefinition>();
  const syncCalls: AgentDefinition[][] = [];
  return {
    syncCalls,
    catalog,
    async register(agents: AgentDefinition[]): Promise<void> {
      for (const agent of agents) catalog.set(agent.id, agent);
    },
    async unregister(agentIds: string[]): Promise<void> {
      for (const id of agentIds) catalog.delete(id);
    },
    async sync(agents: AgentDefinition[]) {
      syncCalls.push(agents);
      const next = new Map(agents.map((agent) => [agent.id, agent]));
      const added: string[] = [];
      const removed: string[] = [];
      const unchanged: string[] = [];
      for (const [id, current] of catalog) {
        const incoming = next.get(id);
        if (!incoming) removed.push(id);
        else if (JSON.stringify(current) === JSON.stringify(incoming)) unchanged.push(id);
        else added.push(id);
      }
      for (const id of next.keys()) {
        if (!catalog.has(id)) added.push(id);
      }
      for (const id of removed) catalog.delete(id);
      for (const id of added) catalog.set(id, next.get(id)!);
      return { added, removed, unchanged };
    },
    async list(): Promise<string[]> {
      return [...catalog.keys()].sort();
    },
  };
}

/** Exec fixture mirroring tests/entries/dsh/role-snapshot-tools.test.ts:194-201. */
function makeExec(): DshToolRunContext {
  return {
    signal: new AbortController().signal,
    callId: "rolebox-reload-call-1",
    deferContext: () => {},
    concludeTurn: () => {},
  };
}

/** Compile the role-snapshot tools through the dsh tool factory. */
function compileSnapshot(
  roles: ResolvedRole[],
): Record<string, DshToolDefinition> {
  return new DshToolFactory().compileAll(
    buildRoleSnapshotTools(roles),
  ) as Record<string, DshToolDefinition>;
}

/** Execute a compiled asset_search definition. */
async function runAssetSearch(
  tools: Record<string, DshToolDefinition>,
  query: string,
): Promise<string> {
  return String(await tools.asset_search.execute({ query }, makeExec()));
}

function staleAgentDefinition(): AgentDefinition {
  return {
    id: "stale-role",
    name: "stale-role",
    description: "stale",
    systemPrompt: "stale",
    mode: RoleMode.Primary,
  };
}

interface LiveReloadScene {
  roles: ResolvedRole[];
  functions: Map<string, ResolvedFunction[]>;
  registrar: RegistrarSpy;
  snapshotCalls: ResolvedRole[][];
  skillsRefreshes: () => number;
  tools: () => Record<string, DshToolDefinition>;
  reloader: DshRoleboxReloader;
}

/** Seed a reloadable live role alongside stale in-memory consumers. */
async function createLiveReloadScene(): Promise<LiveReloadScene> {
  writeRole("live-role", ["fresh-skill"]);
  const staleFunctions: ResolvedFunction[] = [];
  const roles: ResolvedRole[] = [staleRole("stale-role", "stale-skill")];
  const functions = new Map<string, ResolvedFunction[]>([
    ["stale-role", staleFunctions],
  ]);
  const registrar = createRegistrarSpy();
  await registrar.sync([staleAgentDefinition()]);
  let tools = compileSnapshot(roles);
  const snapshotCalls: ResolvedRole[][] = [];
  let skillsRefreshes = 0;
  const reloader = new DshRoleboxReloader({
    directories: directories(),
    resolvedRoles: roles,
    roleFunctionsMap: functions,
    registrar,
    refreshRoleSnapshotTools: (nextRoles) => {
      snapshotCalls.push(nextRoles);
      tools = compileSnapshot(nextRoles);
      return Object.keys(tools).length;
    },
    refreshSkills: () => {
      skillsRefreshes++;
    },
  });
  return {
    roles,
    functions,
    registrar,
    snapshotCalls,
    skillsRefreshes: () => skillsRefreshes,
    tools: () => tools,
    reloader,
  };
}

interface StaleRoleState {
  stale: ResolvedRole;
  staleFunctions: ResolvedFunction[];
  roles: ResolvedRole[];
  functions: Map<string, ResolvedFunction[]>;
  staleOpenEntry: OpenRoleEntry | undefined;
  registrar: RegistrarSpy;
}

/** Seed stale roles/functions/open-registry/catalog for rollback assertions. */
async function seedStaleRoleState(options: { open?: boolean } = {}): Promise<StaleRoleState> {
  writeRole("live-role", ["fresh-skill"], options.open === true);
  const stale = staleRole("stale-role", "stale-skill");
  const staleFunctions: ResolvedFunction[] = [];
  const roles: ResolvedRole[] = [stale];
  const functions = new Map<string, ResolvedFunction[]>([
    ["stale-role", staleFunctions],
  ]);
  const staleOpenEntry: OpenRoleEntry | undefined = options.open
    ? {
        roleId: "stale-role",
        name: "stale-role",
        description: "stale pre-reload role",
        exports: [],
      }
    : undefined;
  if (staleOpenEntry) {
    roleOpenRegistry.clear();
    roleOpenRegistry.set("stale-role", staleOpenEntry);
  }
  const registrar = createRegistrarSpy();
  await registrar.sync([staleAgentDefinition()]);
  return { stale, staleFunctions, roles, functions, staleOpenEntry, registrar };
}

/** Shared rollback assertions for the captured role containers and catalog. */
function expectRoleStateRestored(state: StaleRoleState, options: { open?: boolean } = {}): void {
  expect(state.roles).toHaveLength(1);
  expect(state.roles[0]).toBe(state.stale);
  expect(state.functions.get("stale-role")).toBe(state.staleFunctions);
  expect([...state.functions.keys()]).toEqual(["stale-role"]);
  if (options.open) {
    expect(roleOpenRegistry.get("stale-role")).toBe(state.staleOpenEntry);
    expect([...roleOpenRegistry.keys()]).toEqual(["stale-role"]);
  }
  expect([...state.registrar.catalog.keys()]).toEqual(["stale-role"]);
}

/** Reloader whose snapshot-tool refresh throws after the in-place role swap. */
function createThrowingSnapshotReloader(state: StaleRoleState) {
  const refreshedIds: string[][] = [];
  let skillsRefreshes = 0;
  const reloader = new DshRoleboxReloader({
    directories: directories(),
    resolvedRoles: state.roles,
    roleFunctionsMap: state.functions,
    registrar: state.registrar,
    // Throws AFTER the swap: the new roles are already in place, so only the
    // rollback can preserve the previous state.
    refreshRoleSnapshotTools: (nextRoles) => {
      refreshedIds.push(nextRoles.map((role) => role.id));
      throw new Error("role-snapshot re-registration failed");
    },
    refreshSkills: () => {
      skillsRefreshes++;
    },
  });
  return { reloader, refreshedIds, skillsRefreshes: () => skillsRefreshes };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("DshRoleboxReloader", () => {
  it("re-resolves roles in place, swaps the functions map and re-syncs the same registrar", async () => {
    const scene = await createLiveReloadScene();

    const result: DshRoleboxReloadResult = await scene.reloader.reload();

    expect(result).toEqual({
      kind: "reloaded",
      discovered: 1,
      resolved: 1,
      skipped: 0,
    });

    // The captured array reference is preserved; only its contents were swapped.
    expect(scene.roles).toHaveLength(1);
    expect(scene.roles[0].id).toBe("live-role");
    expect(scene.roles[0].skills.map((skill) => skill.name)).toEqual(["fresh-skill"]);

    // The shared functions map is swapped in place too (stale keys dropped).
    expect(scene.functions.has("live-role")).toBe(true);
    expect(scene.functions.has("stale-role")).toBe(false);

    // The SAME registrar instance was re-synced (seed + reload).
    expect(scene.registrar.syncCalls).toHaveLength(2);
    expect([...scene.registrar.catalog.keys()]).toEqual(["live-role"]);

    // The role-snapshot generation was rebuilt from the SAME array, and the
    // skill catalog was refreshed exactly once.
    expect(scene.snapshotCalls).toHaveLength(1);
    expect(scene.snapshotCalls[0]).toBe(scene.roles);
    expect(scene.skillsRefreshes()).toBe(1);
  });

  it("invalidates the asset index so rebuilt snapshot tools serve the new snapshot", async () => {
    const scene = await createLiveReloadScene();
    expect(await runAssetSearch(scene.tools(), "stale-skill")).toContain("stale-role");

    await scene.reloader.reload();

    // The rebuilt tools serve the NEW snapshot. The roles array is the SAME
    // reference as the boot generation's, so without the asset-index
    // invalidation the stale cache (keyed by reference identity) would still
    // answer with the pre-reload role here.
    expect(await runAssetSearch(scene.tools(), "fresh-skill")).toContain("live-role");
    expect(await runAssetSearch(scene.tools(), "stale-skill")).not.toContain("stale-role");
  });

  it("rejects a second concurrent reload with the single-flight guard", async () => {
    writeRole("live-role", ["fresh-skill"]);

    const roles: ResolvedRole[] = [];
    const registrar = createRegistrarSpy();
    const snapshotCalls: ResolvedRole[][] = [];
    const reloader = new DshRoleboxReloader({
      directories: directories(),
      resolvedRoles: roles,
      roleFunctionsMap: new Map<string, ResolvedFunction[]>(),
      registrar,
      refreshRoleSnapshotTools: (nextRoles) => {
        snapshotCalls.push(nextRoles);
        return 4;
      },
      refreshSkills: () => {},
    });

    // reload() runs synchronously up to its first await, so the guard is
    // already held when the second call is issued.
    const first = reloader.reload();
    const second: DshRoleboxReloadResult = await reloader.reload();
    expect(second).toEqual({ kind: "busy" });

    expect((await first).kind).toBe("reloaded");
    expect(snapshotCalls).toHaveLength(1);

    // The guard is released once the first reload settles.
    expect((await reloader.reload()).kind).toBe("reloaded");
    expect(snapshotCalls).toHaveLength(2);
  });

  it("returns a disabled result under the ROLEBOX_HOT_RELOAD kill switch", async () => {
    writeRole("live-role", ["fresh-skill"]);

    for (const value of ["false", "0"]) {
      process.env.ROLEBOX_HOT_RELOAD = value;
      const roles: ResolvedRole[] = [staleRole("stale-role", "stale-skill")];
      const registrar = createRegistrarSpy();
      const snapshotCalls: ResolvedRole[][] = [];
      let skillsRefreshes = 0;
      const reloader = new DshRoleboxReloader({
        directories: directories(),
        resolvedRoles: roles,
        roleFunctionsMap: new Map<string, ResolvedFunction[]>(),
        registrar,
        refreshRoleSnapshotTools: (nextRoles) => {
          snapshotCalls.push(nextRoles);
          return 4;
        },
        refreshSkills: () => {
          skillsRefreshes++;
        },
      });

      const disabledResult: DshRoleboxReloadResult = await reloader.reload();
      expect(reloader.isDisabled).toBe(true);
      expect(disabledResult).toEqual({ kind: "disabled" });

      // Nothing was touched.
      expect(roles).toHaveLength(1);
      expect(roles[0].id).toBe("stale-role");
      expect(registrar.syncCalls).toHaveLength(0);
      expect(snapshotCalls).toHaveLength(0);
      expect(skillsRefreshes).toBe(0);
    }

    process.env.ROLEBOX_HOT_RELOAD = "true";
    const reloader = new DshRoleboxReloader({
      directories: directories(),
      resolvedRoles: [],
      roleFunctionsMap: new Map<string, ResolvedFunction[]>(),
      registrar: createRegistrarSpy(),
      refreshRoleSnapshotTools: () => 4,
      refreshSkills: () => {},
    });
    expect(reloader.isDisabled).toBe(false);
  });

  it("restores the previous roles, functions, open-role registry and agent catalog when a refresh throws mid-reload", async () => {
    const state = await seedStaleRoleState({ open: true });
    const { reloader, refreshedIds, skillsRefreshes } = createThrowingSnapshotReloader(state);

    const result: DshRoleboxReloadResult = await reloader.reload();

    expect(result).toEqual({
      kind: "failed",
      reason: "role-snapshot re-registration failed",
    });

    // The swap DID happen (the refresh saw the freshly resolved role), and the
    // rollback re-ran the seam once more against the restored array.
    expect(refreshedIds).toEqual([["live-role"], ["stale-role"]]);

    // ...and was rolled back: the captured containers are the same objects and
    // hold the same contents as before the reload.
    expectRoleStateRestored(state, { open: true });

    // The skill refresh never ran (the throw came first).
    expect(skillsRefreshes()).toBe(0);
  });

  it("releases the single-flight guard after a refresh fails mid-reload", async () => {
    const state = await seedStaleRoleState();
    const { reloader } = createThrowingSnapshotReloader(state);

    expect(await reloader.reload()).toEqual({
      kind: "failed",
      reason: "role-snapshot re-registration failed",
    });

    // The guard is released, so a later attempt is not stuck "in progress".
    const retry = await reloader.reload();
    expect(retry).toEqual({
      kind: "failed",
      reason: "role-snapshot re-registration failed",
    });
  });

  it("restores the previous state when the skill refresh throws after the tool rebuild", async () => {
    const state = await seedStaleRoleState();

    const refreshedIds: string[][] = [];
    const generations: Array<Record<string, DshToolDefinition>> = [];
    const reloader = new DshRoleboxReloader({
      directories: directories(),
      resolvedRoles: state.roles,
      roleFunctionsMap: state.functions,
      registrar: state.registrar,
      refreshRoleSnapshotTools: (nextRoles) => {
        refreshedIds.push(nextRoles.map((role) => role.id));
        const compiled = compileSnapshot(nextRoles);
        generations.push(compiled);
        return Object.keys(compiled).length;
      },
      // Throws AFTER the role-snapshot generation was rebuilt from the new
      // roles and the asset index was re-warmed with their assets.
      refreshSkills: () => {
        throw new Error("skill catalog refresh failed");
      },
    });

    const result: DshRoleboxReloadResult = await reloader.reload();

    expect(result).toEqual({
      kind: "failed",
      reason: "skill catalog refresh failed",
    });
    expect(refreshedIds).toEqual([["live-role"], ["stale-role"]]);
    expectRoleStateRestored(state);

    // The generation that remains registered was rebuilt from the restored
    // array on rollback, so it serves the previous roles again — the failed
    // attempt's generation (which captured the NEW roles' assets in its
    // closure) was disposed.
    const currentTools = generations.at(-1)!;
    expect(await runAssetSearch(currentTools, "stale-skill")).toContain("stale-role");
    expect(await runAssetSearch(currentTools, "fresh-skill")).not.toContain("live-role");
  });

  async function runFailingRegistrarReload() {
    writeRole("live-role", ["fresh-skill"]);
    const stale = staleRole("stale-role", "stale-skill");
    const roles: ResolvedRole[] = [stale];
    const catalog = new Map<AgentDefinition, unknown>();
    const staleDef: AgentDefinition = {
      id: "stale-role",
      name: "stale-role",
      description: "stale",
      systemPrompt: "stale",
      mode: RoleMode.Primary,
    };
    catalog.set(staleDef as never, true);
    const liveDef: AgentDefinition = {
      id: "live-role",
      name: "live-role",
      description: "live",
      systemPrompt: "live",
      mode: RoleMode.Primary,
    };
    let failLiveSync = true;
    const registrar: IAgentRegistrar = {
      async register(agents) {
        for (const agent of agents) catalog.set(agent as never, true);
      },
      async unregister(ids) {
        for (const id of ids) {
          for (const key of [...catalog.keys()]) {
            if ((key as unknown as AgentDefinition).id === id) catalog.delete(key);
          }
        }
      },
      async sync(agents) {
        if (failLiveSync && agents.some((agent) => agent.id === "live-role")) {
          // Partial mutation before failure: the new agent is already registered.
          catalog.set(liveDef as never, true);
          throw new Error("provider registration failed mid-sync");
        }
        catalog.clear();
        for (const agent of agents) catalog.set(agent as never, true);
        return { added: [], removed: [], unchanged: [] };
      },
      async list() {
        return [...catalog.keys()].map((key) => (key as unknown as AgentDefinition).id).sort();
      },
    };

    let snapshotRefreshes = 0;
    const reloader = new DshRoleboxReloader({
      directories: directories(),
      resolvedRoles: roles,
      roleFunctionsMap: new Map(),
      registrar,
      refreshRoleSnapshotTools: () => {
        snapshotRefreshes += 1;
        return 1;
      },
      refreshSkills: () => {},
    });
    const result = await reloader.reload();
    return { result, roles, catalog, snapshotRefreshes: () => snapshotRefreshes };
  }

  it("rolls back agent catalog when registrar sync fails mid-way", async () => {
    const { result, roles, catalog } = await runFailingRegistrarReload();
    expect(result).toEqual({ kind: "failed", reason: "provider registration failed mid-sync" });
    expect(roles.map((role) => role.id)).toEqual(["stale-role"]);
    expect([...catalog.keys()].map((key) => (key as unknown as AgentDefinition).id)).toEqual(["stale-role"]);
  });

  it("does not refresh role-snapshot tools when registrar sync fails before the tool refresh step", async () => {
    const { result, snapshotRefreshes } = await runFailingRegistrarReload();
    expect(result).toEqual({ kind: "failed", reason: "provider registration failed mid-sync" });
    // The failure happened before the tool refresh step, so rollback must not
    // touch the role-snapshot tool generation.
    expect(snapshotRefreshes()).toBe(0);
  });

  it("restores the model-resolver cache when reload fails after init", async () => {
    const snapshot = snapshotModelResolver();
    try {
      const stale = staleRole("stale-role", "stale-skill");
      const roles: ResolvedRole[] = [stale];
      const aliasPath = join(configDir, "role_config.yaml");
      writeFileSync(aliasPath, 'model_aliases:\n  demo-alias: example-provider/old-model\n', "utf-8");
      initModelResolver(configDir, "dsh");
      expect(resolveModel("demo-alias")).toBe("example-provider/old-model");

      // Change the alias on disk, then make the reload fail after initModelResolver.
      writeFileSync(aliasPath, 'model_aliases:\n  demo-alias: example-provider/new-model\n', "utf-8");
      writeRole("live-role", []);
      const reloader = new DshRoleboxReloader({
        directories: directories(),
        resolvedRoles: roles,
        roleFunctionsMap: new Map(),
        registrar: createRegistrarSpy(),
        refreshRoleSnapshotTools: () => {
          throw new Error("refresh failed");
        },
        refreshSkills: () => {},
      });
      const result = await reloader.reload();
      expect(result).toEqual({ kind: "failed", reason: "refresh failed" });
      expect(roles.map((role) => role.id)).toEqual(["stale-role"]);
      // The resolver was rolled back to the pre-reload cache generation.
      expect(resolveModel("demo-alias")).toBe("example-provider/old-model");
    } finally {
      restoreModelResolverSnapshot(snapshot);
    }
  });
});
