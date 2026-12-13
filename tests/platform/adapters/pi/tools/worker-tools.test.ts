import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerPiGraphWorker } from "../../../../../src/platform/adapters/pi/execution/graph-worker.ts";
import {
  piWorkerToolAllowed,
  piWorkerToolConfig,
  validatePiWorkerTools,
} from "../../../../../src/platform/adapters/pi/tools/worker-tools.ts";
import { zodShapeToJsonSchema } from "../../../../../src/platform/tool-factory-helpers.ts";
import type { CanonicalToolDef } from "../../../../../src/platform/types.ts";

const keys = ["ROLEBOX_GRAPH_WORKER_ENDPOINT", "ROLEBOX_GRAPH_WORKER_TOKEN", "ROLEBOX_GRAPH_WORKER_ROUTE", "ROLEBOX_GRAPH_WORKER_TOOLS"];
const original = new Map(keys.map(key => [key, process.env[key]]));
afterEach(() => { for (const [key, value] of original) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

function setup(mode: "native" | "discover" | "code", options: { grants?: readonly string[]; inheritedTools?: readonly string[] } = { grants: ["mcp_*"], inheritedTools: ["bash", "mcp_lookup"] }) {
  const tools = new Map<string, any>(["bash", "mcp_lookup", "unrelated", "graph_status"].map(name => [name, { name, description: name, parameters: { type: "object" } }]));
  const hooks = new Map<string, (...args: any[]) => any>();
  let active: string[] = [];
  let shutdown = false;
  process.env.ROLEBOX_GRAPH_WORKER_ENDPOINT = "http://127.0.0.1:9/invoke";
  process.env.ROLEBOX_GRAPH_WORKER_TOKEN = "fixture-token";
  delete process.env.ROLEBOX_GRAPH_WORKER_ROUTE;
  process.env.ROLEBOX_GRAPH_WORKER_TOOLS = JSON.stringify({ ...piWorkerToolConfig(["bash", "unrelated"], options.grants, { mode: "native" }, {}, options.inheritedTools), presentation: { mode } });
  registerPiGraphWorker({
    registerTool(tool: any) { tools.set(tool.name, tool); },
    getAllTools: () => [...tools.values()],
    setActiveTools(names) { active = names; },
    on(event, handler) { hooks.set(event, handler); },
  });
  const start = () => hooks.get("session_start")!({}, { shutdown() { shutdown = true; } });
  return { tools, hooks, start, active: () => active, shutdown: () => shutdown };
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

  it("stops before an agent turn when code requests an external tool without an invocation API", () => {
    const fixture = setup("code");
    expect(fixture.start).toThrow("Pi code presentation is unsupported");
    expect(fixture.shutdown()).toBe(true);
    expect(fixture.active()).toEqual([]);
    expect(fixture.hooks.get("tool_call")!({ toolName: "bash" })).toMatchObject({ block: true });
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

  it("cannot bypass a native extension denial through the discovery call action", async () => {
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
    const bypass = await capability.execute("broker", { action: "call", name: "mcp_lookup", arguments: {} }, new AbortController().signal, () => {}, { sessionID: "worker" });
    expect(JSON.stringify(bypass)).toContain("complete host tool_call hooks");
    expect(executed).toBe(0);
  });
});
