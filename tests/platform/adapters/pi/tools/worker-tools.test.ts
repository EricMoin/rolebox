import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerPiGraphWorker } from "../../../../../src/platform/adapters/pi/execution/graph-worker.ts";
import {
  piWorkerSpawnTools,
  piWorkerToolAllowed,
  piWorkerToolConfig,
  validatePiWorkerTools,
} from "../../../../../src/platform/adapters/pi/tools/worker-tools.ts";
import { zodShapeToJsonSchema } from "../../../../../src/platform/tool-factory-helpers.ts";
import type { CanonicalToolDef } from "../../../../../src/platform/types.ts";

const keys = ["ROLEBOX_GRAPH_WORKER_ENDPOINT", "ROLEBOX_GRAPH_WORKER_TOKEN", "ROLEBOX_GRAPH_WORKER_ROUTE", "ROLEBOX_GRAPH_WORKER_TOOLS"];
const original = new Map(keys.map(key => [key, process.env[key]]));
afterEach(() => { for (const [key, value] of original) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

function setup(
  mode: "native" | "discover" | "code",
  options: {
    grants?: readonly string[];
    inheritedTools?: readonly string[];
    delegationTools?: readonly string[];
    preload?: readonly string[];
  } = { grants: ["mcp_*"], inheritedTools: ["bash", "mcp_lookup"] },
) {
  const tools = new Map<string, any>(["bash", "mcp_lookup", "unrelated", "graph_status"].map(name => [name, { name, description: name, parameters: { type: "object" } }]));
  const hooks = new Map<string, (...args: any[]) => any>();
  let active: string[] = [];
  let shutdown = false;
  process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT = "http://127.0.0.1:9/invoke";
  process.env.ROLEBOX_GRAPH_WORKER_TOKEN = "fixture-token";
  delete process.env.ROLEBOX_GRAPH_WORKER_ROUTE;
  const base = piWorkerToolConfig(
    ["bash", "unrelated"],
    options.grants,
    { mode: "native" },
    {},
    options.inheritedTools,
    options.delegationTools,
  );
  const presentation = { mode, ...(options.preload === undefined ? {} : { preload: options.preload }) };
  process.env.ROLEBOX_GRAPH_WORKER_TOOLS = JSON.stringify({ ...base, presentation });
  registerPiGraphWorker({
    registerTool(tool: any) { tools.set(tool.name, tool); },
    getAllTools: () => [...tools.values()],
    setActiveTools(names) { active = names; },
    on(event, handler) { hooks.set(event, handler); },
  });
  const start = () => hooks.get("session_start")!({}, { shutdown() { shutdown = true; } });
  const execute = (name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = { sessionID: "worker" }) =>
    tools.get(name).execute("call", args, new AbortController().signal, () => {}, ctx);
  return { tools, hooks, start, execute, active: () => active, shutdown: () => shutdown };
}

function nestedOutcome(
  name: string,
  result: { content?: unknown[]; details?: unknown; isError?: boolean } = {},
  isError = false,
) {
  return {
    toolCall: { type: "toolCall", id: "nested/1", name, arguments: {} },
    result: {
      content: result.content ?? [{ type: "text", text: `${name} result` }],
      details: result.details ?? {},
      ...(result.isError === undefined ? {} : { isError: result.isError }),
    },
    isError,
    durationMs: 1,
  };
}

describe("Pi graph tool presentation", () => {
  it("discovers inherited task tools without loading their schemas until described", async () => {
    const fixture = setup("discover", { inheritedTools: ["mcp_lookup", "unrelated"] });
    fixture.start();
    expect(fixture.active()).not.toContain("mcp_lookup");
    const result = await fixture.tools.get("graph_worker_tools").execute("describe", { action: "describe", name: "mcp_lookup" },
      new AbortController().signal, () => {}, { sessionID: "worker" });
    expect(JSON.stringify(result)).toContain("mcp_lookup");
    expect(fixture.active()).toContain("mcp_lookup");
    expect(fixture.hooks.get("tool_call")!({ toolName: "unrelated" })).toBeUndefined();
    for (const toolName of ["graph_control", "dispatch", "rb_dispatch", "team_create", "task", "task_retry"]) {
      expect(fixture.hooks.get("tool_call")!({ toolName })).toMatchObject({ block: true });
    }
  });

  it("keeps explicit tools within parent authorization", () => {
    const fixture = setup("native", { grants: ["mcp_*"], inheritedTools: ["unrelated"] });
    fixture.start();
    expect(fixture.active()).toContain("unrelated");
    expect(fixture.active()).not.toContain("mcp_lookup");
  });

  it("uses the child's loaded custom/MCP catalog and limits native calls to parent authorization", () => {
    const fixture = setup("native");
    fixture.start();
    expect(fixture.active().sort()).toEqual(["bash", "graph_submit_outcome", "mcp_lookup"]);
    expect(fixture.hooks.get("tool_call")!({ toolName: "unrelated" })).toMatchObject({ block: true });
    expect(fixture.hooks.get("tool_call")!({ toolName: "graph_status" })).toMatchObject({ block: true });
    expect(fixture.hooks.get("tool_call")!({ toolName: "mcp_lookup" })).toBeUndefined();
  });

  it("describes and activates the actual native external tool without widening other grants", async () => {
    const fixture = setup("discover");
    fixture.start();
    expect(fixture.active()).not.toContain("mcp_lookup");
    const result = await fixture.tools.get("graph_worker_tools").execute("call", { action: "describe", name: "mcp_lookup" }, new AbortController().signal, () => {}, { sessionID: "worker" });
    expect(result.content[0].text).toContain("mcp_lookup");
    expect(fixture.active()).toContain("mcp_lookup");
    expect(fixture.active()).not.toContain("unrelated");
  });

  it("accepts code presentation, keeps granted tools callable but hidden, and exposes the capability pair", () => {
    const fixture = setup("code");
    expect(() => fixture.start()).not.toThrow();
    expect(fixture.shutdown()).toBe(false);
    expect(fixture.tools.has("graph_worker_tools")).toBe(true);
    expect(fixture.tools.has("graph_worker_code")).toBe(true);
    expect(fixture.active().sort()).toEqual([
      "bash", "graph_submit_outcome", "graph_worker_code", "graph_worker_tools", "mcp_lookup",
    ]);
    expect(fixture.active()).not.toContain("unrelated");
    expect(fixture.active()).not.toContain("graph_status");
    expect(fixture.hooks.get("tool_call")!({ toolName: "bash" })).toBeUndefined();
    expect(fixture.hooks.get("tool_call")!({ toolName: "mcp_lookup" })).toBeUndefined();
    expect(fixture.hooks.get("tool_call")!({ toolName: "unrelated" })).toMatchObject({ block: true });

    const codeTool = fixture.tools.get("graph_worker_code");
    const loadout = (declared: string[]) => codeTool.prepareLoadout({
      declared: declared.map(name => ({ name })),
      callable: [], registered: [], getExposure: () => "direct", getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    });
    expect(loadout(fixture.active())).toEqual({ hiddenDeclarations: ["bash", "mcp_lookup"] });
    expect(loadout(["graph_worker_tools", "graph_worker_code", "graph_submit_outcome"]))
      .toBeUndefined();
  });

  it("keeps preloaded tools declared in code mode while granted tools stay callable", () => {
    const fixture = setup("code", { grants: ["mcp_*"], inheritedTools: ["bash", "mcp_lookup"], preload: ["mcp_lookup"] });
    fixture.start();
    expect(fixture.active()).toContain("mcp_lookup");
    const loadout = fixture.tools.get("graph_worker_tools").prepareLoadout({
      declared: fixture.active().map((name: string) => ({ name })),
    });
    expect(loadout).toEqual({ hiddenDeclarations: ["bash"] });
  });

  it("completes discovery presentation and supports the call action through the host pipeline", async () => {
    const fixture = setup("discover");
    fixture.start();
    const calls: Array<{ name: string; args: unknown; signal?: AbortSignal }> = [];
    const result = await fixture.execute(
      "graph_worker_tools",
      { action: "call", name: "mcp_lookup", arguments: { query: "needle" } },
      {
        sessionID: "worker",
        executeTool: async (name: string, args: unknown, options?: { signal?: AbortSignal }) => {
          calls.push({ name, args, signal: options?.signal });
          return nestedOutcome(name, { content: [{ type: "text", text: "lookup answer" }], details: { count: 2 } });
        },
      },
    );
    expect(calls.map(call => ({ name: call.name, args: call.args }))).toEqual([
      { name: "mcp_lookup", args: { query: "needle" } },
    ]);
    expect(result.content[0].text).toContain("lookup answer");
    expect(result.details?.error).toBeUndefined();
    expect(result.details?.nativeResult).toMatchObject({ isError: false, details: { count: 2 } });
    expect(fixture.active()).toContain("mcp_lookup");
  });

  it("maps a never-reject executeTool isError outcome into a failed worker result", async () => {
    const fixture = setup("code");
    fixture.start();
    const result = await fixture.execute(
      "graph_worker_tools",
      { action: "call", name: "mcp_lookup", arguments: {} },
      {
        sessionID: "worker",
        executeTool: async () => ({
          toolCall: { type: "toolCall", id: "nested/1", name: "mcp_lookup", arguments: {} },
          result: {
            content: [{ type: "text", text: "Extension denied lookup" }],
            details: { code: "DENIED" },
            isError: true,
          },
          isError: true,
        }),
      },
    );
    expect(result.content[0].text).toContain("Extension denied lookup");
    expect(result.details).toMatchObject({
      error: true,
      nativeResult: { isError: true, details: { code: "DENIED" } },
    });
  });

  it("refuses unauthorized broker targets without calling executeTool", async () => {
    const fixture = setup("code", { grants: ["mcp_*"], inheritedTools: ["bash"] });
    fixture.start();
    let calls = 0;
    const ctx = {
      sessionID: "worker",
      executeTool: async (name: string) => {
        calls++;
        return nestedOutcome(name);
      },
    };
    for (const name of ["mcp_lookup", "unrelated", "graph_control", "graph_audit", "graph_worker_code"]) {
      const result = await fixture.execute(
        "graph_worker_tools",
        { action: "call", name, arguments: {} },
        ctx,
      );
      expect(result.details?.error, name).toBe(true);
      expect(result.content[0].text, name).toContain("not authorized");
    }
    expect(calls).toBe(0);
  });

  it("isolates concurrent broker calls to their own per-call Pi context", async () => {
    const fixture = setup("code");
    fixture.start();
    const marker = (name: string) => ({
      sessionID: "worker",
      executeTool: async (tool: string) => {
        expect(tool).toBe("mcp_lookup");
        await new Promise(resolve => setTimeout(resolve, name === "first" ? 25 : 5));
        return nestedOutcome(tool, { content: [{ type: "text", text: `${name} context` }] });
      },
    });
    const [first, second] = await Promise.all([
      fixture.execute("graph_worker_tools", { action: "call", name: "mcp_lookup", arguments: {} }, marker("first")),
      fixture.execute("graph_worker_tools", { action: "call", name: "mcp_lookup", arguments: {} }, marker("second")),
    ]);
    expect(first.content[0].text).toContain("first context");
    expect(second.content[0].text).toContain("second context");
    expect(first.content[0].text).not.toContain("second context");
    expect(second.content[0].text).not.toContain("first context");
  });

  it("runs graph_worker_code broker calls through the per-call executeTool and preserves results", async () => {
    const fixture = setup("code");
    fixture.start();
    const calls: Array<{ name: string; args: unknown }> = [];
    const result = await fixture.execute(
      "graph_worker_code",
      { source: "const value = await tools.call('mcp_lookup', { query: 'x' }); emit(value); return { answer: value.content[0].text };", timeoutMs: 10_000 },
      {
        sessionID: "worker",
        executeTool: async (name: string, args: unknown) => {
          calls.push({ name, args });
          return nestedOutcome(name, {
            content: [{ type: "text", text: "code answer" }, { type: "image", mimeType: "image/png", data: "cGl4ZWxz" }],
            details: { tags: ["a"] },
          });
        },
      },
    );
    expect(calls).toEqual([{ name: "mcp_lookup", args: { query: "x" } }]);
    expect(result.content[0].text).toContain("code answer");
    expect(result.details?.nativeResult).toMatchObject({
      value: { answer: "code answer" },
      calls: 1,
    });
    expect(result.content).toContainEqual(expect.objectContaining({
      type: "image",
      mimeType: "image/png",
      data: "cGl4ZWxz",
    }));
  });

  it("registers granted delegation graph tools from config while refusing graph_audit", () => {
    const fixture = setup("discover", {
      grants: ["mcp_*"],
      inheritedTools: ["bash", "mcp_lookup"],
      delegationTools: ["graph_declare", "graph_wait", "graph_status", "graph_control"],
    });
    fixture.start();
    for (const name of ["graph_submit_outcome", "graph_declare", "graph_wait", "graph_status", "graph_control"]) {
      expect(fixture.tools.has(name), name).toBe(true);
      expect(fixture.hooks.get("tool_call")!({ toolName: name }), name).toBeUndefined();
    }
    expect(fixture.tools.has("graph_audit")).toBe(false);
    expect(fixture.hooks.get("tool_call")!({ toolName: "graph_audit" })).toMatchObject({ block: true });
    expect(fixture.active()).toEqual(expect.arrayContaining([
      "graph_submit_outcome", "graph_declare", "graph_wait", "graph_status", "graph_control",
    ]));
  });

  it("never exposes delegation graph tools without a delegation grant", () => {
    const fixture = setup("discover", { grants: ["mcp_*"], inheritedTools: ["bash", "mcp_lookup"] });
    fixture.start();
    expect(fixture.tools.has("graph_declare")).toBe(false);
    expect(fixture.tools.has("graph_wait")).toBe(false);
    for (const name of ["graph_declare", "graph_wait", "graph_status", "graph_control", "graph_audit"]) {
      expect(fixture.hooks.get("tool_call")!({ toolName: name }), name).toMatchObject({ block: true });
    }
  });

  it("ignores legacy node grants for tools not loaded by the worker while still rejecting missing preloads", () => {
    const config = piWorkerToolConfig(["bash"], ["mcp_missing"], { mode: "native" }, {});

    expect(config.grants).toEqual(["mcp_missing"]);
    expect(config.presentation).toEqual({ mode: "native" });
    expect(() => validatePiWorkerTools(config, [{ name: "bash" }])).not.toThrow();

    // Positive control: the same absent tool IS rejected when listed for preload.
    const withPreload = {
      ...config,
      presentation: { mode: "native" as const, preload: ["mcp_missing"] },
    };
    expect(() => validatePiWorkerTools(withPreload, [{ name: "bash" }])).toThrow(
      /unavailable or unauthorized/,
    );
  });

  it("allows the delivery channel and baseline bash outside task-tool grants", () => {
    const presented = piWorkerToolConfig(["bash"], undefined, { mode: "native" }, {});
    expect(presented.baseline).toEqual(["bash", "graph_submit_outcome"]);
    expect(piWorkerToolAllowed("graph_submit_outcome", presented)).toBe(true);
    expect(piWorkerToolAllowed("bash", presented)).toBe(true);

    const plain = piWorkerToolConfig([], undefined, undefined, {}, []);
    expect(piWorkerToolAllowed("graph_submit_outcome", plain)).toBe(true);
    expect(piWorkerToolAllowed("bash", plain)).toBe(false);
  });

  it("accepts code presentation and filters delegation tools to the downward vocabulary", () => {
    const lookup: CanonicalToolDef = {
      description: "Lookup", args: { query: z.string() }, async execute() { return "ok"; },
    };
    const declare: CanonicalToolDef = {
      description: "Declare", args: {}, async execute() { return "ok"; },
    };
    const config = piWorkerToolConfig(
      ["bash"],
      undefined,
      { mode: "code", preload: ["lookup"] },
      { lookup, graph_declare: declare },
      undefined,
      ["graph_declare", "graph_audit", "graph_declare"],
    );
    expect(config.presentation).toEqual({ mode: "code", preload: ["lookup"] });
    expect(config.proxies.map(tool => tool.name)).toEqual(["lookup"]);
    expect(config.delegationTools).toEqual(["graph_declare"]);
    expect(piWorkerToolAllowed("lookup", config)).toBe(true);
    expect(piWorkerToolAllowed("graph_declare", config)).toBe(true);
    expect(piWorkerToolAllowed("graph_audit", config)).toBe(false);
    expect(() => validatePiWorkerTools(config, [{ name: "bash" }, { name: "lookup" }])).not.toThrow();
    expect(new Set(piWorkerSpawnTools({ ...config, inheritedTools: ["read"] }))).toEqual(new Set([
      "bash", "graph_submit_outcome", "graph_declare", "lookup", "graph_worker_tools", "graph_worker_code", "read",
    ]));
  });

  it("scrubs channel environment variables before throwing on incomplete or invalid configuration", () => {
    process.env.ROLEBOX_GRAPH_WORKER_TOKEN = "secret-token";
    delete process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT;
    expect(() => registerPiGraphWorker({ registerTool() {} })).toThrow("Incomplete graph worker channel");
    for (const key of keys) expect(process.env[key]).toBeUndefined();

    process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT = "http://127.0.0.1:9/invoke";
    process.env.ROLEBOX_GRAPH_WORKER_TOKEN = "secret-token";
    process.env.ROLEBOX_GRAPH_WORKER_ROUTE = "/route";
    process.env.ROLEBOX_GRAPH_WORKER_TOOLS = "{not json";
    const registered: string[] = [];
    expect(() =>
      registerPiGraphWorker({
        registerTool(tool: any) { registered.push(tool.name); },
        getAllTools: () => [],
        setActiveTools() {},
        on() {},
      }),
    ).toThrow();
    // Configuration is validated before any tool registration.
    expect(registered).toEqual([]);
    for (const key of keys) expect(process.env[key]).toBeUndefined();
  });

  it("resets discover-mode temporary activations on the next agent start", async () => {
    const fixture = setup("discover");
    fixture.start();
    expect(fixture.active()).not.toContain("mcp_lookup");
    await fixture.tools.get("graph_worker_tools").execute(
      "describe",
      { action: "describe", name: "mcp_lookup" },
      new AbortController().signal,
      () => {},
      { sessionID: "worker" },
    );
    expect(fixture.active()).toContain("mcp_lookup");

    await fixture.hooks.get("before_agent_start")!({}, { shutdown() {} });
    expect(fixture.active()).not.toContain("mcp_lookup");
    expect(fixture.active()).toContain("bash");
  });

  it("builds proxy schemas with the shared Pi tool schema mapper", () => {
    const args = {
      query: z.string().min(1),
      limit: z.number().int().default(5),
    };
    const tool: CanonicalToolDef = {
      description: "Lookup records",
      args,
      async execute() {
        return "ok";
      },
    };

    const config = piWorkerToolConfig(["bash"], undefined, undefined, { lookup: tool });

    expect(config.proxies).toEqual([
      {
        name: "lookup",
        description: "Lookup records",
        inputSchema: zodShapeToJsonSchema(args),
        source: "rolebox",
      },
    ]);
  });

  it("routes the discovery call action through the host pipeline so an extension denial is not bypassed", async () => {
    const { ExtensionRunner } = await import("@earendil-works/pi-coding-agent");
    const fixture = setup("discover"); fixture.start();
    let executed = 0;
    fixture.tools.get("mcp_lookup").execute = async () => { executed++; return "never"; };
    // Exercise the installed SDK's actual blocking dispatcher with a fixture context.
    const runner = Object.create(ExtensionRunner.prototype) as InstanceType<typeof ExtensionRunner>;
    Object.assign(runner, { createContext: () => ({}), extensions: [{ handlers: new Map([["tool_call", [
      (event: { toolName: string }) => event.toolName === "mcp_lookup" ? { block: true, reason: "Extension denied lookup" } : undefined,
    ]]]) }] });
    const native = await runner.emitToolCall({ type: "tool_call", toolName: "mcp_lookup", toolCallId: "native", input: {} });
    expect(native).toMatchObject({ block: true, reason: "Extension denied lookup" });
    const capability = fixture.tools.get("graph_worker_tools");
    const bypass = await capability.execute(
      "broker",
      { action: "call", name: "mcp_lookup", arguments: {} },
      new AbortController().signal,
      () => {},
      {
        sessionID: "worker",
        executeTool: async () => {
          const blocked = await runner.emitToolCall({
            type: "tool_call", toolName: "mcp_lookup", toolCallId: "nested/1", input: {},
          });
          return nestedOutcome(
            "mcp_lookup",
            {
              content: [{ type: "text", text: blocked?.block ? blocked.reason : "ran" }],
              isError: Boolean(blocked?.block),
            },
            Boolean(blocked?.block),
          );
        },
      },
    );
    expect(JSON.stringify(bypass)).toContain("Extension denied lookup");
    expect(bypass.details?.error).toBe(true);
    expect(executed).toBe(0);
  });
});
