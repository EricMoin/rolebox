import { describe, expect, it } from "vitest";
import { createDiscoveryRolePrompt, usesDshRoleToolDiscovery, roleToolPreload } from "../../../../src/platform/adapters/dsh/preset-discovery.ts";
import type { ResolvedRole } from "../../../../src/types.ts";

function role(id: string): ResolvedRole {
  return { id, config: { name: id, description: "Designs the artifact.", prompt: "## Available public agents\n\nKeep this role-authored text." },
    prompt: "", skills: [], references: [], functions: [], subagents: [] };
}

describe("DSH preset discovery", () => {
  it.each(["standard", "rolebox-workbench"])("uses preset defaults only when the role omits tool_preload in %s", preset => {
    const config = role("designer").config;
    const aliases = new Map([["load_reference", "rb_load_reference"], ["hashline_read", "rb_hashline_read"], ["hashline_edit", "hashline_edit"]]);
    const files = preset === "standard" ? ["read"] : ["rb_hashline_read", "hashline_edit"];
    expect(roleToolPreload(undefined, aliases, preset)).toEqual(files);
    expect(roleToolPreload(config, aliases, preset)).toEqual(["load_role_skill", "rb_load_reference", ...files]);
    expect(roleToolPreload({ ...config, tool_preload: [] }, aliases, preset)).toEqual([]);
    expect(roleToolPreload({ ...config, tool_preload: ["read", "load_reference"] }, aliases, preset)).toEqual(["read", "rb_load_reference"]);
  });

  it("skips unregistered hashline defaults even if another provider owns their names", () => {
    const names = new Map([["hashline_read", "hashline_read"]]);
    expect(roleToolPreload(undefined, names, "rolebox-workbench")).toEqual(["hashline_read"]);
    expect(roleToolPreload(undefined, new Map(), "rolebox-workbench")).toEqual([]);
  });

  it("uses each live agent's binding, including recomposition", () => {
    const bindings = new Map<object, string>();
    const registry = { composedPreset: (scope: object) => bindings.get(scope) };
    const agent = () => ({ ctx: { get: (name: string) => name === "agentPresets" ? registry : undefined } });
    const parent = agent();
    const worker = agent();
    bindings.set(parent.ctx, "rolebox-workbench");
    bindings.set(worker.ctx, "rolebox-workbench");
    expect(usesDshRoleToolDiscovery({ agent: parent })).toBe(true);
    bindings.set(parent.ctx, "standard");
    expect(usesDshRoleToolDiscovery({ agent: parent })).toBe(true);
    bindings.set(parent.ctx, "custom");
    expect(usesDshRoleToolDiscovery({ agent: parent })).toBe(false);
    expect(usesDshRoleToolDiscovery({ agent: worker })).toBe(true);
    expect(usesDshRoleToolDiscovery({ agent: { id: "headless" } })).toBe(false);
  });

  it("preserves role-authored instructions, lists private IDs and discovers public peers through the registered name", () => {
    const director = role("director");
    director.subagents.push({ ...role("director--design"), parentId: director.id, inheritedFrom: {} });
    const roles = [director, role("other-role")];
    const names = new Map([["graph_declare", "graph_declare"], ["rolebox_team_list_roles", "team_list_roles"]]);
    const render = createDiscoveryRolePrompt(() => roles, names);
    const first = render("director");
    expect(first).toContain(director.config.prompt);
    expect(first).toContain("director--design");
    expect(first).toContain("Designs the artifact.");
    expect(first).toContain("rolebox_team_list_roles");
    expect(first).not.toContain("other-role");
    expect(first).not.toContain("graph_audit");
    expect(render("director--design")).toBeUndefined();

    roles[0] = { ...director, config: { ...director.config, prompt: "Revised brief.", tools: { "team_*": false, graph_declare: false } } };
    const afterReload = render("director");
    expect(afterReload).toContain("Revised brief.");
    expect(afterReload).not.toMatch(/director--design|team_list_roles/);
  });

  it("invalidates the cached discovery prompt when registered tool names grow or change", () => {
    const director = role("director");
    director.subagents.push({ ...role("director--design"), parentId: director.id, inheritedFrom: {} });
    const roles = [director];
    const names = new Map<string, string>([["read", "read"]]);
    const render = createDiscoveryRolePrompt(() => roles, names);

    const before = render("director");
    expect(before).not.toContain("rolebox_team_list_roles");
    expect(before).not.toContain("graph_declare_alias");

    names.set("rolebox_team_list_roles", "team_list_roles");
    names.set("graph_declare_alias", "graph_declare");
    const afterGrowth = render("director");
    expect(afterGrowth).toContain("rolebox_team_list_roles");
    expect(afterGrowth).toContain("graph_declare_alias");

    // Same-size alias change also invalidates the cached prompt.
    names.delete("rolebox_team_list_roles");
    names.set("renamed_team_tool", "team_list_roles");
    const afterRename = render("director");
    expect(afterRename).toContain("renamed_team_tool");
    expect(afterRename).not.toContain("rolebox_team_list_roles");
  });
});
