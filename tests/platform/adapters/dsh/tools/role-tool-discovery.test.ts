import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { installDshRoleToolDiscovery } from "../../../../../src/platform/adapters/dsh/tools/role-tool-discovery.ts";
import type { DshWorkerAgent, DshGraphWorkerRegistry } from "../../../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import { loadDshWorkerExecutorFactory, type DshWorkerToolExecutor } from "../../../../../src/platform/adapters/dsh/execution/worker-executor.ts";
import type { DshToolDefinition } from "../../../../../src/platform/adapters/dsh/tools/tool-factory.ts";

function tool(name: string): DshToolDefinition {
  return { name, description: name, parameters: { type: "object", properties: {} },
    output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
    execute: async () => name };
}

class NativeExecutor {
  describe(definitions: readonly DshToolDefinition[]) { return { schemas: definitions }; }
  async execute() { return {}; }
}

function harness(collision = false, hostExecutor: DshWorkerToolExecutor = new NativeExecutor()) {
  let preset = "rolebox-workbench";
  let roleId = "director";
  let preload = ["read"];
  let worker = false;
  const tools = new Map(["read", "write", "graph_declare", "graph_submit_outcome", "rb_graph_worker_tools", "conditional",
    ...(collision ? ["role_tools"] : [])].map(name => [name, tool(name)]));
  const events = new Map<string, (...args: unknown[]) => unknown>();
  let executor: DshWorkerToolExecutor | undefined;
  let guard: Parameters<NonNullable<DshGraphWorkerRegistry["guard"]>>[0] | undefined;
  const agent = { id: "main", ctx: {
    get: () => ({ composedPreset: () => preset }),
    tools: {
      register(def: DshToolDefinition) { tools.set(def.name, def); return () => { tools.delete(def.name); }; },
      setExecutor(value: DshWorkerToolExecutor) { executor = value; return () => { executor = undefined; }; },
    },
  } };
  const notifyChange = vi.fn();
  const boundary = installDshRoleToolDiscovery({
    tools: {
      definitions: (_agent, toolSet?: unknown) => [...tools.values()].filter(tool => toolSet !== "step" || tool.name !== "conditional"),
      selectExecutor: scope => scope === agent && executor ? executor : hostExecutor,
      guard(fn) { guard = fn; return () => { guard = undefined; }; },
    },
    subscribe(event, fn) { events.set(event, fn); return () => { events.delete(event); }; },
    agentOf: id => id === agent.id ? agent : undefined,
    skipAgent: () => worker,
    canonicalName: name => name.replace(/^rb_/, ""),
    allowed: (id, name) => id !== "director" || name !== "write",
    roleOf: () => ({ id: roleId, preload }),
    createExecutor: Object.assign(() => ({ executor: new NativeExecutor(), invoke: async () => ({}) }), { parentScopeOf: () => undefined }),
    notifyChange,
  });
  return {
    agent, tools, boundary, notifyChange, events,
    begin: () => events.get("session/event")?.({ id: agent.id }, { type: "turn/start" }),
    role: (id: string, tools: string[]) => { roleId = id; preload = tools; },
    preset: (name: string) => { preset = name; },
    worker: () => { worker = true; },
    names: () => (executor ?? hostExecutor).describe([...tools.values()]).schemas.map(tool => tool.name).sort(),
    guard: (name: string) => guard?.({ name, agent }),
    call: (input: object, caller: DshWorkerAgent = agent) => tools.get(boundary.discoveryNameOf(agent)!)!.execute({ ...input }, {
      agent: caller, callId: "call", signal: new AbortController().signal, toolSet: "step", deferContext() {}, concludeTurn() {},
    }),
  };
}

describe("DSH primary role discovery", () => {
  it.each(["standard", "rolebox-workbench"])("discovers only authorized role tools in %s while retaining the independent child catalog", async preset => {
    const f = harness();
    f.preset(preset);
    f.begin();
    expect(f.names()).toEqual(["read", "role_tools"]);
    expect(f.boundary.catalogOf(f.agent)?.map(tool => tool.name)).toContain("write");
    expect(f.boundary.catalogOf(f.agent)?.map(tool => tool.name)).not.toContain("role_tools");
    expect(f.boundary.authorizedToolsOf(f.agent)).toEqual(["conditional", "graph_declare", "read"]);
    expect(await f.call({ action: "search", query: "graph" })).toEqual({ offset: 0, total: 1, tools: [{ name: "graph_declare", description: "graph_declare" }] });
    for (const hidden of ["write", "graph_submit_outcome", "rb_graph_worker_tools", "conditional"]) {
      await expect(f.call({ action: "describe", name: hidden })).rejects.toThrow("available to this role");
    }
    expect(f.guard("write")).toContain("unavailable");
    expect(f.guard("rb_graph_worker_tools")).toContain("unavailable");
    expect(f.names()).toEqual(["read", "role_tools"]);
    expect(await f.call({ action: "describe", name: "graph_declare" })).toMatchObject({ name: "graph_declare", inputSchema: { type: "object" } });
    expect(f.notifyChange).toHaveBeenCalledTimes(1);
    expect(f.names()).toEqual(["graph_declare", "read", "role_tools"]);
    f.role("designer", ["write"]);
    expect(f.names()).toEqual(["role_tools", "write"]);
    f.role("director", ["read"]);
    expect(f.names()).toEqual(["read", "role_tools"]);
    f.tools.set("late", tool("late"));
    expect(await f.call({ action: "describe", name: "late" })).toMatchObject({ name: "late" });
    f.tools.delete("late");
    expect(f.names()).toEqual(["read", "role_tools"]);
    await expect(f.call({ action: "list" }, { id: "foreign" })).rejects.toThrow("owning");
    f.events.get("agent/disposed")?.({ agent: f.agent });
    expect(f.boundary.discoveryNameOf(f.agent)).toBeUndefined();
    f.boundary.dispose();
    expect(f.events.size).toBe(0);
  });

  it("preserves another preset's tool surface, defers blank-session binding, and skips workers", () => {
    const f = harness();
    f.events.get("agent/created")?.({ agent: f.agent, source: "startup" });
    f.preset("custom");
    f.begin();
    expect(f.names()).toContain("write");
    expect(f.boundary.discoveryNameOf(f.agent)).toBeUndefined();
    f.preset("rolebox-workbench");
    f.worker();
    f.begin();
    expect(f.names()).not.toContain("role_tools");
    f.boundary.dispose();
  });

  it("discovers native Standard delegation tools without adding them to the initial request", async () => {
    const f = harness();
    f.preset("standard");
    for (const name of ["subagent", "workflow"]) f.tools.set(name, tool(name));
    f.begin();
    try {
      expect(f.names()).toEqual(["read", "role_tools"]);
      for (const name of ["subagent", "workflow"]) {
        expect(await f.call({ action: "search", query: name })).toMatchObject({ tools: [{ name }] });
        await f.call({ action: "describe", name });
        expect(f.names()).toContain(name);
      }
    } finally { f.boundary.dispose(); }
  });

  it("uses a free discovery name when the profile already registers role_tools", async () => {
    const f = harness(true);
    f.begin();
    expect(f.names()).toEqual(["rb_role_tools", "read"]);
    expect(f.boundary.isDiscoveryTool(f.agent, "role_tools")).toBe(false);
    expect(f.boundary.catalogOf(f.agent)?.map(tool => tool.name)).toContain("role_tools");
    expect(await f.call({ action: "describe", name: "role_tools" })).toMatchObject({ name: "role_tools" });
    expect(f.names()).toEqual(["rb_role_tools", "read", "role_tools"]);
    f.boundary.dispose();
  });

  it.each([{ names: [] }, { names: ["run_code"] }, { names: ["write"] }])("preserves a custom executor's own projected entries $names", ({ names }) => {
    // Same constructor name, unrelated implementation and projection.
    const CustomExecutor = class NativeExecutor {
      describe() { return { schemas: names.map(tool) }; }
      async execute() { return {}; }
    };
    const f = harness(false, new CustomExecutor());
    f.begin();
    expect(f.boundary.discoveryNameOf(f.agent)).toBeUndefined();
    expect(f.names()).toEqual(names);
    expect(f.boundary.catalogOf(f.agent)?.map(tool => tool.name)).toEqual(names);
    expect(f.guard("write")).toContain("unavailable");
    f.worker();
    expect(f.guard("write")).toBeUndefined();
    f.boundary.dispose();
  });
});

const source = process.env.DSH_SOURCE_DIR;
it.skipIf(!source || !existsSync(resolve(source, "packages/core/tool-registry-native/lib/index.js")))(
  "admits discovered tools on the next real DSH registry step and preserves a raw scoped catalog", async () => {
    const anchor = resolve(source!, "packages/preset/agent-preset-registry/package.json");
    const resolver = createRequire(anchor);
    // The DSH loader and the preset must share scope maps and backend identity.
    const host = (name: string) => resolver(`@deepseek-ai/${name}`);
    const { Context } = await host("cordis");
    const ctx = new Context();
    const agent = { id: "main", ctx: undefined as DshWorkerAgent["ctx"] };
    let stop: (() => void) | undefined;
    try {
      ctx.baseUrl = new URL(".", pathToFileURL(anchor)).href;
      await ctx.plugin(host("cordis-plugin-loader").default);
      for (const name of ["dsh-session-projection", "dsh-system-prompt", "dsh-tools"]) {
        await ctx.plugin((await ctx.loader.import(`@deepseek-ai/${name}`)).default);
      }
      const { NativeToolRegistry, ToolStep } = await ctx.loader.import("@deepseek-ai/dsh-tools/pipeline");
      const { createScope } = await ctx.loader.import("@deepseek-ai/dsh-scope");
      ctx.provide("agentPresets", { composedPreset: () => "rolebox-workbench" });
      const native = new NativeToolRegistry();
      native.register(tool("root_extra"));
      ctx.tools.setRoot(native);
      await ctx.plugin({ inject: ["tools", "agentPresets"], apply(owner: unknown) { agent.ctx = createScope(owner, agent).ctx; } });
      for (const name of ["read", "edit", "write", "graph_submit_outcome"]) ctx.tools.register(tool(name));
      const createExecutor = await loadDshWorkerExecutorFactory(ctx, "registry");
      const install = () => installDshRoleToolDiscovery({
        tools: ctx.tools, subscribe: (event, fn) => ctx.on(event, fn), agentOf: () => agent,
        skipAgent: () => false, roleOf: () => ({ id: "director", preload: ["read"] }), allowed: (_id, name) => name !== "write",
        canonicalName: name => name, createExecutor,
      });
      const discovery = install();
      stop = discovery.dispose;
      discovery.prepare(agent);
      async function capture() {
        const step = ToolStep.capture(ctx.tools, agent);
        const { tools } = await ctx.systemPrompt.assemble({ scope: agent, toolStep: step });
        return { step, names: tools.map((tool: { name: string }) => tool.name).sort() };
      }
      async function call(name: string, args: object, step: object) {
        const batch = await ctx.tools.execute({ agent, calls: [{ type: "tool-call", id: "call", name, arguments: JSON.stringify(args) }],
          signal: new AbortController().signal, toolStep: step });
        return batch.results[0].result;
      }
      const first = await capture();
      expect(first.names).toEqual(["read", "role_tools"]);
      expect(discovery.catalogOf(agent)?.map(tool => tool.name)).toContain("write");
      expect(discovery.catalogOf(agent)?.map(tool => tool.name)).toContain("root_extra");
      expect((await call("edit", {}, first.step)).isError).toBe(true);
      expect((await call("role_tools", { action: "describe", name: "edit" }, first.step)).value).toMatchObject({ name: "edit" });
      expect((await call("edit", {}, first.step)).isError).toBe(true);
      const second = await capture();
      expect(second.names).toEqual(["edit", "read", "role_tools"]);
      expect((await call("edit", {}, second.step)).value).toBe("edit");

      // A foreign catalog can change between plugin generations. DSH keeps
      // the disposed root selected until the new generation supplies its own.
      discovery.dispose();
      expect(() => ctx.tools.getAll(agent)).toThrow(/registry/i);
      const external = new NativeToolRegistry();
      external.register(tool("role_tools"));
      ctx.tools.include(external);
      const reloaded = install();
      stop = reloaded.dispose;
      reloaded.prepare(agent);
      const fresh = await capture();
      expect(fresh.names).toEqual(["rb_role_tools", "read"]);
      expect(reloaded.catalogOf(agent)?.map(tool => tool.name)).toContain("role_tools");
      expect((await call("rb_role_tools", { action: "describe", name: "role_tools" }, fresh.step)).value).toMatchObject({ name: "role_tools" });

      const providerScope = {};
      const other = { id: "other", ctx: undefined as DshWorkerAgent["ctx"] };
      await ctx.plugin({ inject: ["tools", "agentPresets"], apply(owner: unknown) {
        const scoped = createScope(owner, providerScope).ctx;
        const CustomRoot = class NativeToolRegistry {
          include() { return () => {}; }
          getAll() { return [tool("program")]; }
          get(name: string) { return this.getAll().find(entry => entry.name === name); }
          register() { return () => {}; }
        };
        scoped.tools.setRoot(new CustomRoot());
        other.ctx = createScope(owner, other, { parent: providerScope }).ctx;
      } });
      reloaded.prepare(other);
      expect(reloaded.discoveryNameOf(other)).toBeUndefined();
      expect(ctx.tools.getAll(other).map((entry: { name: string }) => entry.name)).toEqual(["program"]);
      expect(reloaded.catalogOf(other)?.map(entry => entry.name)).toEqual(["program"]);
    } finally {
      stop?.();
      await ctx.fiber.dispose();
    }
  },
);
