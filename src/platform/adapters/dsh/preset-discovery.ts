import { buildPrimaryRolePrompt } from "../../../prompt/builder.ts";
import { DEFAULT_FUNCTIONS, FunctionSource } from "../../../constants.ts";
import { findRoleAgent } from "../../../resolver/role-visibility.ts";
import type { ResolvedFunction, ResolvedRole, SubAgentConfig } from "../../../types.ts";
import { dshRoleToolRule } from "./tools/role-tool-policy.ts";

export const workbenchPresetId = "rolebox-workbench";

export function isDshDiscoveryPreset(id: string | null | undefined): boolean {
  return id === "standard" || id === workbenchPresetId;
}

/** Resolve the role's startup hints against names published by this DSH profile. */
export function roleToolPreload(
  role: SubAgentConfig | undefined, registeredNames: ReadonlyMap<string, string>, preset: string | undefined,
): string[] {
  const publishedName = (name: string) => registeredNames.get(name) ?? name;
  if (role?.tool_preload !== undefined) return role.tool_preload.map(publishedName);

  // Only preload rolebox's own hashline registrations. A profile can disable
  // them or another plugin can already own their canonical names.
  const files = preset === workbenchPresetId
    ? ["hashline_read", "hashline_edit"].flatMap(name => registeredNames.get(name) ?? [])
    : [publishedName("read")];
  return role ? [publishedName("load_role_skill"), publishedName("load_reference"), ...files] : files;
}

/** Graph workers inherit a live preset binding even when their session records no selection. */
export function dshAgentPreset(context: { agent?: unknown }): string | undefined {
  const agent = context.agent as { ctx?: { get?(name: string): unknown } } | null | undefined;
  const scope = agent?.ctx;
  if (!scope?.get) return;
  try {
    const registry = scope.get("agentPresets") as { composedPreset?(scope: object): string | undefined } | undefined;
    return registry?.composedPreset?.(scope);
  } catch {
    // Some headless profiles have no preset service in the Agent scope.
    return;
  }
}

export function usesDshRoleToolDiscovery(context: { agent?: unknown }): boolean {
  return isDshDiscoveryPreset(dshAgentPreset(context));
}

interface DiscoveryPromptCacheEntry {
  readonly prompt: string;
  readonly registeredNames: ReadonlyArray<readonly [string, string]>;
}

function sameRegisteredNames(
  snapshot: ReadonlyArray<readonly [string, string]>,
  current: ReadonlyMap<string, string>,
): boolean {
  if (snapshot.length !== current.size) return false;
  let index = 0;
  for (const [name, key] of current) {
    const entry = snapshot[index++];
    if (entry === undefined || entry[0] !== name || entry[1] !== key) return false;
  }
  return true;
}

export function createDiscoveryRolePrompt(roles: () => readonly ResolvedRole[], registeredNames: ReadonlyMap<string, string>) {
  // Reload replaces the resolved role objects, including their skill/reference
  // catalogs. The cache entry also snapshots the registeredNames map: the entry
  // bridge populates/updates tool aliases over time, so a prompt rendered
  // before all names are published (or before an alias changes) must rebuild
  // once the map no longer matches the snapshot.
  const cache = new WeakMap<ResolvedRole, DiscoveryPromptCacheEntry>();
  return (roleId: string): string | undefined => {
    const role = roles().find(candidate => candidate.id === roleId);
    if (!role) return undefined;
    const cached = cache.get(role);
    if (cached !== undefined && sameRegisteredNames(cached.registeredNames, registeredNames)) return cached.prompt;
    const allowedName = (canonical: string) => {
      for (const [name, key] of registeredNames) {
        if (key === canonical && dshRoleToolRule(role.config.tools, name, key) !== false) return name;
      }
    };
    const prompt = buildPrimaryRolePrompt(role, {
      compactDelegation: { graphTool: allowedName("graph_declare"), teamTool: allowedName("team_list_roles") },
    });
    if (registeredNames.size > 0) {
      cache.set(role, { prompt, registeredNames: [...registeredNames].map(([name, key]) => [name, key] as const) });
    }
    return prompt;
  };
}

export function discoveryRoleFunctions(roles: readonly ResolvedRole[], roleId: string, functions: ResolvedFunction[]): ResolvedFunction[] {
  const config = findRoleAgent(roles, roleId)?.config;
  if (!config) return functions;
  return functions.filter(fn => fn.source !== FunctionSource.BuiltIn || !DEFAULT_FUNCTIONS.includes(fn.name) ||
    config.functions?.includes(fn.name) || config.auto_activate?.includes(fn.name));
}
