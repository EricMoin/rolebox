import { describe, expect, it } from "vitest";
import { buildWorkbenchPreset } from "../../../../src/platform/adapters/dsh/workbench-preset.ts";

describe("dsh Workbench preset", () => {
  it("removes native delegation frontends while preserving services, expressions and profile additions", () => {
    const spawn = { id: "spawn", name: "@deepseek-ai/dsh-subagent-spawn-in-process" };
    const fs = { id: "files", name: "@deepseek-ai/dsh-tool-fs", config: { applyPatch: true } };
    const shell = { id: "shell", name: "@deepseek-ai/dsh-tool-bash", disabled: { __jsExpr: "process.platform === 'win32'" } };
    const workflow = { id: "workflow", name: "@deepseek-ai/dsh-workflow-ptc", config: { provider: "spawn" } };
    const custom = { id: "custom", name: "./tools/review.mjs", config: { locale: { __jsExpr: "ctx.locale" } } };
    const profileTool = { id: "custom-review", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "review" } };
    const delegation = {
      id: "delegation", name: "cordis:group", group: true, isolate: { workflowEngine: true },
      config: [
        { id: "spawn-tool", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "spawn" } },
        { id: "fork-tool", name: "@deepseek-ai/dsh-tool-subagent", config: { provider: "fork" } },
        { name: "@deepseek-ai/dsh-tool-subagent-control" },
        { name: "@deepseek-ai/dsh-tool-subagent-control/list-agents" },
        workflow, custom, { name: "@deepseek-ai/dsh-tool-workflow" },
      ],
    };
    const plugins = [spawn, fs, shell, delegation, profileTool];
    const original = structuredClone(plugins);

    const preset = buildWorkbenchPreset(plugins);

    expect(preset).toMatchObject({ id: "rolebox-workbench", name: "Rolebox Workbench" });
    expect(preset.plugins).toEqual([spawn, fs, shell, { ...delegation, config: [workflow, custom] }, profileTool]);
    expect(preset.plugins[1]?.config).not.toBe(fs.config);
    expect(plugins).toEqual(original);
  });

  it("appends guidance to an existing persona even when the profile removed its delegation group", () => {
    const persona = {
      id: "persona", name: "@deepseek-ai/dsh-persona",
      config: { prefix: "You are {{model}}.", suffix: "Follow the workspace conventions." },
    };
    const original = structuredClone(persona);

    const preset = buildWorkbenchPreset([persona]);

    expect(preset.plugins).toHaveLength(1);
    expect(preset.plugins[0]).toMatchObject({
      name: persona.name, config: {
        prefix: persona.config.prefix,
        suffix: expect.stringContaining(persona.config.suffix),
      },
    });
    const { suffix } = preset.plugins[0].config as typeof persona.config;
    const worker = suffix.split("\n").find(line => line.includes("attempt handoff"));
    expect(worker).toContain("task tools available to your assigned role");
    expect(worker).toMatch(/graph_submit_outcome.*host accepts/);
    expect(suffix).toMatch(/coordinating session[^\n]*graph_declare/);
    expect(suffix).toMatch(/team member[^\n]*team_send_event/);
    expect(suffix).toContain("team_list_roles");
    expect(suffix).toContain("hashline_read");
    expect(persona).toEqual(original);
  });

  it("keeps custom delegation tools and their unevaluated Cordis names inside the native group", () => {
    const module = "@deepseek-ai/dsh-tool-subagent";
    const workflow = "@deepseek-ai/dsh-tool-workflow";
    const custom = [
      { name: module, config: { provider: "reviewer", toolName: "ask_reviewer" } },
      { name: workflow, config: { toolName: { __jsExpr: "ctx.workflowTool" } } },
      { name: module, config: { __jsExpr: "ctx.reviewToolConfig" } },
    ];
    const group = { id: "delegation", name: "@deepseek-ai/cordis-plugin-group",
      config: [...custom, { name: workflow }, { name: module, config: { toolName: "subagent_fork" } }] };
    expect(buildWorkbenchPreset([group]).plugins).toEqual([{ ...group, config: custom }]);
  });

  it("respects complete personas, expression-based suffixes and profiles with no persona", () => {
    const complete = {
      id: "persona", name: "@deepseek-ai/dsh-persona",
      config: { prefix: "Only this prompt.", complete: true },
    };
    const dynamic = {
      id: "persona", name: "@deepseek-ai/dsh-persona",
      config: { prefix: "Follow these instructions.", suffix: { __jsExpr: "ctx.roleSuffix" } },
    };
    const custom = { id: "presentation", name: "./presentation.mjs" };
    expect(buildWorkbenchPreset([complete, custom]).plugins).toEqual([complete, custom]);
    expect(buildWorkbenchPreset([dynamic, custom]).plugins).toEqual([dynamic, custom]);
    expect(buildWorkbenchPreset([custom]).plugins).toEqual([custom]);
  });
});
