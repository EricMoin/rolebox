import { describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { createScope } from "@deepseek-ai/dsh-scope";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import SystemPrompt, { renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import { NativeToolRegistry } from "@deepseek-ai/dsh-tool-registry-native";
import * as nativeFiles from "@deepseek-ai/dsh-tool-fs";
import { buildWorkbenchPreset, workbenchPresetPlugin } from "../../../../src/platform/adapters/dsh/workbench-preset.ts";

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

  it("replaces the installed DSH file guidance only when the Workbench persona supplies the alternative", async () => {
    const ctx = new Context();
    try {
      await ctx.plugin(PersistedSessionDataService);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(ToolRuntime);
      ctx.tools.setRoot(new NativeToolRegistry());
      ctx.provide("fs", {} as never);
      ctx.provide("workingDirectory", {} as never);
      await ctx.plugin(nativeFiles);
      ctx.provide("loader", { entries: () => [] } as never);
      let preset = "rolebox-workbench";
      ctx.provide("agentPresets", { composedPreset: () => preset } as never);
      const fileTools = { read: "rolebox_hashline_read", edit: "hashline_edit" };
      await ctx.plugin(workbenchPresetPlugin as never, fileTools as never);

      const agent = { ctx };
      const scoped = createScope(ctx, agent);
      const persona = { name: "@deepseek-ai/dsh-persona", config: { suffix: "Follow the project guide." } };
      const built = buildWorkbenchPreset([persona], fileTools);
      let suffix = (built.plugins[0].config as typeof persona.config).suffix;
      await scoped.ctx.plugin({
        inject: ["systemPrompt"],
        apply(owner: Context) {
          owner.systemPrompt.section({ name: "deployment:persona-suffix", order: 200, text: () => suffix });
        },
      });
      const assemble = () => ctx.systemPrompt.assemble({ scope: agent });
      const workbench = await assemble();
      const text = renderPrompt(workbench);
      expect(text).toContain("use rolebox_hashline_read");
      expect(text).toContain("use hashline_edit");
      expect(text).toContain("LINE#HASH");
      expect(text).toContain("Read an existing file before overwriting it with write.");
      expect(text).not.toMatch(/Use the read tool|Read a file before editing it|prefer edit for targeted changes/);
      for (const name of ["read", "edit", "write"]) expect(ctx.tools.get(name, agent)).toBeDefined();

      preset = "standard";
      const standard = await assemble();
      expect(renderPrompt(standard)).toMatch(/Use the read tool/);
      expect(renderPrompt(standard)).toMatch(/Read a file before editing it/);
      expect(renderPrompt(standard)).toMatch(/prefer edit for targeted changes/);
      expect(workbench.tools).toEqual(standard.tools);

      preset = "rolebox-workbench";
      suffix = persona.config.suffix;
      expect(renderPrompt(await assemble())).toMatch(/Use the read tool/);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("only advertises registered hashline tools", () => {
    const persona = { name: "@deepseek-ai/dsh-persona", config: { suffix: "" } };
    const suffix = (tools: { read?: string; edit?: string }) =>
      (buildWorkbenchPreset([persona], tools).plugins[0].config as typeof persona.config).suffix;
    expect(suffix({ read: "hashline_read" })).toContain("use hashline_read");
    expect(suffix({ read: "hashline_read" })).not.toContain("hashline_edit");
    expect(suffix({ edit: "hashline_edit" })).not.toContain("hashline_");
  });
});
