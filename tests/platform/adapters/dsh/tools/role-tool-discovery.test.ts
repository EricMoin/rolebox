import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { installDshRoleToolDiscovery } from "../../../../../src/platform/adapters/dsh/tools/role-tool-discovery.ts";
import { dshAgentPreset, roleToolPreload } from "../../../../../src/platform/adapters/dsh/preset-discovery.ts";
import type { DshWorkerAgent, DshGraphWorkerRegistry } from "../../../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import { loadDshWorkerExecutorFactory, type DshWorkerExecutorFactory, type DshWorkerToolExecutor } from "../../../../../src/platform/adapters/dsh/execution/worker-executor.ts";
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
  const tools = new Map(["read", "write", "bash", "graph_declare", "graph_submit_outcome", "rb_graph_worker_tools", "conditional",
    ...(collision ? ["role_tools"] : [])].map(name => [name, tool(name)]));
  const events = new Map<string, (...args: unknown[]) => unknown>();
  const eventOptions = new Map<string, boolean | { prepend?: boolean } | undefined>();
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
    subscribe(event, fn, options) {
      events.set(event, fn);
      eventOptions.set(event, options);
      return () => { events.delete(event); eventOptions.delete(event); };
    },
    agentOf: id => id === agent.id ? agent : undefined,
    skipAgent: () => worker,
    canonicalName: name => name.replace(/^rb_/, ""),
    allowed: (id, name) => id !== "director" || name !== "write",
    roleOf: () => ({ id: roleId, preload }),
    createExecutor: Object.assign(() => ({ executor: new NativeExecutor(), invoke: async () => ({}) }), { parentScopeOf: () => undefined }),
    notifyChange,
  });
  return {
    agent, tools, boundary, notifyChange, events, eventOptions,
    begin: () => events.get("session/event")?.({ id: agent.id }, { type: "turn/start" }),
    role: (id: string, tools: string[]) => { roleId = id; preload = tools; },
    preset: (name: string) => { preset = name; },
    worker: () => { worker = true; },
    names: () => (executor ?? hostExecutor).describe([...tools.values()]).schemas.map(tool => tool.name).sort(),
    guard: (name: string) => guard?.({ name, agent }),
    preExecute: (exec: { name: string; agent?: DshWorkerAgent; parent?: unknown; toolSet?: unknown; toolStep?: unknown }, next = () => ({ kind: "allow" })) =>
      events.get("tools/pre-execute")?.({ agent, ...exec }, next),
    call: (input: object, caller: DshWorkerAgent = agent, step: { toolSet?: unknown; toolStep?: unknown } = { toolSet: "step" }) =>
      tools.get(boundary.discoveryNameOf(agent)!)!.execute({ ...input }, {
        agent: caller, callId: "call", signal: new AbortController().signal, ...step, deferContext() {}, concludeTurn() {},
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
    expect(f.boundary.authorizedToolsOf(f.agent)).toEqual(["bash", "conditional", "graph_declare", "read"]);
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

  it("supports batch describe with deduplication and partial unavailable reporting", async () => {
    const f = harness();
    f.begin();
    try {
      const result = await f.call({ action: "describe", names: ["bash", "graph_declare", "bash", "write", "missing"] });
      expect(result).toEqual({
        tools: [
          { name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } },
          { name: "graph_declare", description: "graph_declare", inputSchema: { type: "object", properties: {} } },
        ],
        unavailable: ["write", "missing"],
      });
      expect(f.notifyChange).toHaveBeenCalledTimes(1);
      expect(f.names()).toEqual(["bash", "graph_declare", "read", "role_tools"]);

      // Describing already-selected tools with both name and names deduplicates without another change notification.
      const repeat = await f.call({ action: "describe", name: "bash", names: ["graph_declare", "bash"] });
      expect(repeat).toEqual({
        tools: [
          { name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } },
          { name: "graph_declare", description: "graph_declare", inputSchema: { type: "object", properties: {} } },
        ],
      });
      expect(f.notifyChange).toHaveBeenCalledTimes(1);

      await expect(f.call({ action: "describe", names: ["write", "missing"] })).rejects.toThrow(/Unavailable: write, missing/);
      await expect(f.call({ action: "describe", names: [] })).rejects.toThrow();
    } finally { f.boundary.dispose(); }
  });

  it("passes preloaded, discovery, nested, unauthorized, conditional and unknown calls through pre-execute", () => {
    const f = harness();
    f.begin();
    try {
      expect(f.eventOptions.get("tools/pre-execute")).toEqual({ prepend: true });
      const step1 = { id: "step-1" };

      // Preloaded, discovery, nested, unauthorized, conditional, and unknown calls pass through.
      for (const pass of [
        { name: "read", toolStep: step1 },
        { name: "role_tools", toolStep: step1 },
        { name: "bash", parent: Symbol("parent"), toolStep: step1 },
        { name: "write", toolStep: step1 },
        { name: "conditional", toolSet: "step" },
        { name: "nonexistent", toolStep: step1 },
      ]) {
        const next = vi.fn(() => ({ kind: "allow" }));
        expect(f.preExecute(pass, next)).toEqual({ kind: "allow" });
        expect(next).toHaveBeenCalledTimes(1);
      }
      expect(f.notifyChange).not.toHaveBeenCalled();
    } finally { f.boundary.dispose(); }
  });

  it("auto-discloses an authorized undisclosed tool on pre-execute and denies first and duplicate calls in that step", () => {
    const f = harness();
    f.begin();
    try {
      const step1 = { id: "step-1" };
      const step2 = { id: "step-2" };

      // First call to an authorized undisclosed tool discloses it and returns its schema.
      const next1 = vi.fn(() => ({ kind: "allow" }));
      const firstDecision = f.preExecute({ name: "bash", toolStep: step1 }, next1) as { kind: string; reason?: string; info?: { code?: string } };
      expect(next1).not.toHaveBeenCalled();
      expect(firstDecision.kind).toBe("deny");
      expect(firstDecision.info?.code).toBe("TOOL_DISCLOSED");
      expect(firstDecision.reason).toContain('"bash"');
      expect(firstDecision.reason).toContain('"inputSchema"');
      expect(f.notifyChange).toHaveBeenCalledTimes(1);
      expect(f.names()).toEqual(["bash", "read", "role_tools"]);

      // A duplicate call in the same step is still blocked with a compact retry notice.
      const nextDup = vi.fn(() => ({ kind: "allow" }));
      const dupDecision = f.preExecute({ name: "bash", toolStep: step1 }, nextDup) as { kind: string; reason?: string; info?: { code?: string } };
      expect(nextDup).not.toHaveBeenCalled();
      expect(dupDecision.kind).toBe("deny");
      expect(dupDecision.info?.code).toBe("TOOL_DISCLOSED");
      expect(dupDecision.reason).toContain("just enabled during this step");
      expect(dupDecision.reason).not.toContain('"inputSchema"');

      // On the next step, the disclosed tool executes normally.
      const next2 = vi.fn(() => ({ kind: "allow" }));
      expect(f.preExecute({ name: "bash", toolStep: step2 }, next2)).toEqual({ kind: "allow" });
      expect(next2).toHaveBeenCalledTimes(1);
    } finally { f.boundary.dispose(); }
  });

  it("does not block a described preloaded tool and blocks same-step calls to a just-described hidden tool until next step", async () => {
    const f = harness();
    f.begin();
    try {
      const step2 = { id: "step-2" };

      // Describing an already-preloaded tool does not block calling it in the same step.
      await f.call({ action: "describe", name: "read" }, f.agent, { toolStep: step2 });
      const nextRead = vi.fn(() => ({ kind: "allow" }));
      expect(f.preExecute({ name: "read", toolStep: step2 }, nextRead)).toEqual({ kind: "allow" });
      expect(nextRead).toHaveBeenCalledTimes(1);

      // Describing a hidden tool in step2 blocks calling it in the same step2, then allows step3.
      await f.call({ action: "describe", name: "graph_declare" }, f.agent, { toolStep: step2 });
      const sameStep = f.preExecute({ name: "graph_declare", toolStep: step2 }) as { kind: string; reason?: string };
      expect(sameStep.kind).toBe("deny");
      expect(sameStep.reason).toContain("just enabled during this step");
      expect(f.preExecute({ name: "graph_declare", toolStep: { id: "step-3" } })).toEqual({ kind: "allow" });
    } finally { f.boundary.dispose(); }
  });

  async function mountExecutorPipeline() {
    const { Context } = await import("@deepseek-ai/cordis");
    const { default: dshSystemPrompt } = await import("@deepseek-ai/dsh-system-prompt");
    const { default: dshTools, defineTool } = await import("@deepseek-ai/dsh-tools");
    const { NativeToolExecutor } = await import("@deepseek-ai/dsh-tool-executor-native");
    const { createScope } = await import("@deepseek-ai/dsh-scope");
    const ctx = new Context();
    try {
      await ctx.plugin(dshSystemPrompt);
      await ctx.plugin(dshTools);
      const nativeExecutor = new NativeToolExecutor(ctx);
      ctx.tools.setExecutor(nativeExecutor);
      ctx.provide("agentPresets", { composedPreset: () => "rolebox-workbench" } as never);

      const approvalSpy = vi.fn(() => ({ kind: "ask" as const, reason: "confirm bash" }));
      ctx.on("tools/pre-execute", async (exec, next) => exec.name === "bash" ? approvalSpy() : next());

      const bashRun = vi.fn(async () => "ok");
      ctx.tools.register(defineTool({
        name: "read",
        description: "read",
        parameters: {},
        output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
        execute: async () => "read",
      }));
      ctx.tools.register(defineTool({
        name: "bash",
        description: "Run shell commands",
        parameters: {},
        output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
        execute: bashRun,
      }));

      const agent = { id: "main", ctx: undefined as DshWorkerAgent["ctx"] };
      await ctx.plugin({
        inject: ["tools", "agentPresets"],
        apply(owner: InstanceType<typeof Context>) { agent.ctx = createScope(owner, agent).ctx as unknown as DshWorkerAgent["ctx"]; },
      });
      const createExecutor = Object.assign(() => ({ executor: new NativeToolExecutor(ctx) as unknown as DshWorkerToolExecutor, invoke: async () => ({}) }), {
        parentScopeOf: () => undefined,
      });
      const discovery = installDshRoleToolDiscovery({
        tools: ctx.tools as unknown as DshGraphWorkerRegistry,
        subscribe: (event, fn, opts) => ctx.on(event as never, fn as never, opts),
        agentOf: () => agent,
        skipAgent: () => false,
        roleOf: () => ({ id: "director", preload: ["read"] }),
        allowed: () => true,
        canonicalName: name => name,
        createExecutor,
        notifyChange: () => ctx.emit("tools/change"),
      });
      discovery.prepare(agent);
      return {
        ctx,
        agent,
        runtimeAgent: agent as never,
        signal: new AbortController().signal,
        approvalSpy,
        bashRun,
        async dispose() {
          discovery.dispose();
          await ctx.fiber.dispose();
        },
      };
    } catch (error) {
      await ctx.fiber.dispose();
      throw error;
    }
  }

  it("intercepts undisclosed calls before earlier approval hooks on the real DSH executor pipeline", async () => {
    const p = await mountExecutorPipeline();
    try {
      const step1 = await p.ctx.tools.resolve({ agent: p.runtimeAgent, signal: p.signal, modelSelection: { provider: "p", model: "m" } });
      const firstBatch = await p.ctx.tools.execute({
        agent: p.runtimeAgent,
        calls: [{ type: "tool-call", id: "c1" as never, name: "bash", arguments: "{}" }],
        signal: p.signal,
        toolSet: step1,
      });
      step1.dispose();
      expect(firstBatch.results[0].result.isError).toBe(true);
      expect(firstBatch.results[0].result.error?.info?.code).toBe("TOOL_DISCLOSED");
      expect(firstBatch.results[0].result.error?.message).toContain("Run shell commands");
      expect(p.approvalSpy).not.toHaveBeenCalled();
      expect(p.bashRun).not.toHaveBeenCalled();
    } finally {
      await p.dispose();
    }
  });

  it("exposes the disclosed tool on the next real registry step and reaches normal approval policy", async () => {
    const p = await mountExecutorPipeline();
    try {
      const step1 = await p.ctx.tools.resolve({ agent: p.runtimeAgent, signal: p.signal, modelSelection: { provider: "p", model: "m" } });
      const firstBatch = await p.ctx.tools.execute({
        agent: p.runtimeAgent,
        calls: [{ type: "tool-call", id: "c1" as never, name: "bash", arguments: "{}" }],
        signal: p.signal,
        toolSet: step1,
      });
      step1.dispose();
      expect(firstBatch.results[0].result.isError).toBe(true);

      // Next step now exposes bash and reaches normal approval / execution policy.
      const step2 = await p.ctx.tools.resolve({ agent: p.runtimeAgent, signal: p.signal, modelSelection: { provider: "p", model: "m" } });
      const assembled = await p.ctx.systemPrompt.assemble({ scope: p.agent, toolSet: step2 });
      expect(assembled.tools.map(s => s.name)).toContain("bash");
      const secondBatch = await p.ctx.tools.execute({
        agent: p.runtimeAgent,
        calls: [{ type: "tool-call", id: "c2" as never, name: "bash", arguments: "{}" }],
        signal: p.signal,
        toolSet: step2,
      });
      step2.dispose();
      expect(p.approvalSpy).toHaveBeenCalledTimes(1);
      expect(secondBatch.results[0].result.isError).toBe(true);
      expect(secondBatch.results[0].result.error?.info?.code).toBe("APPROVAL_UNAVAILABLE");
    } finally {
      await p.dispose();
    }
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
      const projection = (await ctx.loader.import("@deepseek-ai/dsh-session-projection")).default;
      if (projection.inject?.includes("sessionData")) {
        await ctx.plugin((await ctx.loader.import("@deepseek-ai/dsh-session-data-persisted")).default);
      }
      await ctx.plugin(projection);
      for (const name of ["dsh-system-prompt", "dsh-tools"]) {
        await ctx.plugin((await ctx.loader.import(`@deepseek-ai/${name}`)).default);
      }
      const { NativeToolRegistry, ToolStep } = await ctx.loader.import("@deepseek-ai/dsh-tools/pipeline");
      const { createScope } = await ctx.loader.import("@deepseek-ai/dsh-scope");
      ctx.provide("agentPresets", { composedPreset: () => "rolebox-workbench" });
      const native = new NativeToolRegistry();
      native.register(tool("root_extra"));
      ctx.tools.setRoot(native);
      await ctx.plugin({ inject: ["tools", "agentPresets"], apply(owner: unknown) { agent.ctx = createScope(owner, agent).ctx; } });
      const published = new Map([["hashline_read", "hashline_read"], ["hashline_edit", "hashline_edit"]]);
      for (const name of ["read", "edit", "write", "graph_submit_outcome", ...published.values()]) ctx.tools.register(tool(name));
      const createExecutor = await loadDshWorkerExecutorFactory(ctx, "registry");
      const install = () => installDshRoleToolDiscovery({
        tools: ctx.tools, subscribe: (event, fn, opts) => ctx.on(event, fn, opts), agentOf: () => agent,
        skipAgent: () => false, roleOf: agent => ({ preload: roleToolPreload(undefined, published, dshAgentPreset({ agent })) }),
        allowed: (_id, name) => name !== "write",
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
      expect(first.names).toEqual(["hashline_edit", "hashline_read", "role_tools"]);
      expect(discovery.catalogOf(agent)?.map(tool => tool.name)).toContain("write");
      expect(discovery.catalogOf(agent)?.map(tool => tool.name)).toContain("root_extra");
      expect((await call("edit", {}, first.step)).isError).toBe(true);
      expect((await call("role_tools", { action: "describe", name: "edit" }, first.step)).value).toMatchObject({ name: "edit" });
      expect((await call("edit", {}, first.step)).isError).toBe(true);
      const second = await capture();
      expect(second.names).toEqual(["edit", "hashline_edit", "hashline_read", "role_tools"]);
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
      expect(fresh.names).toEqual(["hashline_edit", "hashline_read", "rb_role_tools"]);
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

describe("DSH role tool discovery event boundary", () => {
  function mountBoundary() {
    const events = new Map<string, (...args: unknown[]) => unknown>();
    const agent = {
      id: "main",
      session: { id: "main" },
      ctx: {
        get: () => ({ composedPreset: () => "rolebox-workbench" }),
        tools: {
          register: () => () => {},
          setRoot: () => () => {},
        },
      },
    };
    const discovery = installDshRoleToolDiscovery({
      tools: {
        definitions: () => [],
        selectExecutor: () => undefined as unknown as DshWorkerToolExecutor,
      },
      subscribe(event, listener) {
        events.set(event, listener);
        return () => {
          events.delete(event);
        };
      },
      agentOf: id => (id === "main" ? (agent as unknown as DshWorkerAgent) : undefined),
      skipAgent: () => false,
      canonicalName: name => name,
      allowed: () => true,
      roleOf: () => ({ id: "director", preload: [] }),
      createExecutor: (() => {
        throw new Error("factory boom");
      }) as unknown as DshWorkerExecutorFactory,
    });
    return { events, agent, discovery };
  }

  it("registers four host subscriptions and contains malformed event payloads", () => {
    const { events, discovery } = mountBoundary();
    try {
      // session/event, agent/created, agent/disposed, tools/pre-execute.
      expect(events.size).toBe(4);
      expect(events.get("session/event")?.(null, null)).toBeUndefined();
      expect(events.get("session/event")?.({}, { type: "turn/start" })).toBeUndefined();
      expect(events.get("session/event")?.(null, { type: "turn/start" })).toBeUndefined();
      expect(events.get("agent/created")?.({})).toBeUndefined();
      expect(events.get("agent/created")?.({ source: "resume", agent: null })).toBeUndefined();
      expect(events.get("agent/created")?.({
        source: "resume",
        agent: {
          session: {
            snapshotEvents() {
              throw new Error("bad session");
            },
          },
        },
      })).toBeUndefined();
      expect(events.get("agent/disposed")?.({})).toBeUndefined();
    } finally {
      discovery.dispose();
    }
  });

  it("contains prepare failures on a valid turn/start and keeps host subscriptions intact", () => {
    const { events, agent, discovery } = mountBoundary();
    try {
      // A prepare failure on a valid turn/start is contained, leaves no surface
      // bound, and keeps the host subscriptions intact.
      expect(events.get("session/event")?.({ id: "main" }, { type: "turn/start" })).toBeUndefined();
      expect(discovery.discoveryNameOf(agent as unknown as DshWorkerAgent)).toBeUndefined();
      expect(events.size).toBe(4);
      // Direct prepare() keeps its throwing contract for callers/tests.
      expect(() => discovery.prepare(agent as unknown as DshWorkerAgent)).toThrow("factory boom");
    } finally {
      discovery.dispose();
    }
  });

  it("clears all host subscriptions on dispose", () => {
    const { events, discovery } = mountBoundary();
    try {
      expect(events.size).toBe(4);
    } finally {
      discovery.dispose();
    }
    expect(events.size).toBe(0);
  });
});
