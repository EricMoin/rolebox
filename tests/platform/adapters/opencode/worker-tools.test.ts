import { describe, expect, it } from "vitest";
import { OpencodeWorkerTools } from "../../../../src/platform/adapters/opencode/worker-tools.ts";
import type { OutcomeDispatchRequest } from "../../../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext } from "../../../../src/platform/types.ts";

function request(mode: "native" | "discover" | "code", grants = ["custom_lookup"]): OutcomeDispatchRequest {
  return { graphId: "graph", planRevision: "revision", nodeId: "node", attemptId: "attempt", agent: "worker", outcomes: [{ id: "done", acceptance: [] }],
    prompt: "Task", credential: "fixture", declaredTools: grants, inheritedTools: ["custom_lookup", "mcp_lookup"], toolPresentation: { mode } };
}
const context: CanonicalToolContext = {
  sessionID: "worker", messageID: "message", agent: "worker", directory: "/workspace", worktree: "/workspace",
  abort: new AbortController().signal, metadata() {}, async ask() {},
};

describe("OpenCode graph tool presentation", () => {
  it("inherits the parent's context catalog and activates schemas only after discovery", async () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true, contextCatalogOnly: true,
      catalog: async () => [] });
    controller.filterContext("parent", { mcp_lookup: { description: "MCP lookup", input: {} },
      dispatch: { description: "Dispatch", input: {} } });
    const { declaredTools: _restriction, ...inherited } = request("discover");
    controller.bind("worker", { ...inherited, inheritedTools: controller.inheritedTools!("parent") });
    const fresh = () => Object.fromEntries(["bash", "graph_worker_tools", "mcp_lookup", "private_lookup", "dispatch", "rb_graph_control"]
      .map(name => [name, { description: name, input: {} }]));
    const first = fresh(); controller.filterContext("worker", first);
    expect(Object.keys(first)).toEqual(["bash", "graph_worker_tools"]);
    const described = await controller.createTools().graph_worker_tools!.execute({ action: "describe", name: "mcp_lookup" }, context);
    expect(JSON.stringify(described)).toContain("mcp_lookup");
    const next = fresh(); controller.filterContext("worker", next);
    expect(next.mcp_lookup).toBeDefined();
    expect(next.private_lookup).toBeUndefined();
    for (const name of ["private_lookup", "dispatch", "rb_graph_control"]) {
      expect(() => controller.assertAllowed("worker", name)).toThrow("not granted");
    }
  });

  it("withholds independent team execution from graph workers even with wildcard grants", () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true, catalog: async () => [] });
    const { toolPresentation: _presentation, ...legacy } = request("native", ["*"]);
    controller.bind("worker", legacy);
    for (const tool of ["team_create", "team_add", "team_send_event", "team_resume"]) {
      expect(() => controller.assertAllowed("worker", tool)).toThrow("not granted");
    }
    const catalog = { team_create: { description: "Create a team", input: {} }, bash: { description: "Shell", input: {} } };
    controller.filterContext("worker", catalog);
    expect(Object.keys(catalog)).toEqual(["bash"]);
    expect(() => controller.assertAllowed("creator", "team_create")).not.toThrow();
  });

  it("uses the complete model context catalog for MCP discovery and validates before model use", async () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      contextCatalogOnly: true, catalog: async () => { throw new Error("Incomplete registry must not be used"); } });
    const req = request("discover", ["mcp_lookup"]);
    await controller.prepare(req);
    controller.bind("worker", req);
    const fresh = () => ({ bash: { description: "Shell", input: {} }, mcp_lookup: { description: "MCP", input: {} } });
    const first = fresh(); controller.filterContext("worker", first);
    expect(Object.keys(first)).toEqual(["bash"]);
    const tools = controller.createTools();
    const found = await tools.graph_worker_tools!.execute({ action: "describe", name: "mcp_lookup" }, context);
    expect(JSON.stringify(found)).toContain("mcp_lookup");
    const next = fresh(); controller.filterContext("worker", next);
    expect(next.mcp_lookup).toBeDefined();
    const removed = { bash: { description: "Shell", input: {} } };
    expect(() => controller.filterContext("worker", removed)).not.toThrow();
    expect(Object.keys(removed)).toEqual(["bash"]);
    const unavailable = await tools.graph_worker_tools!.execute({ action: "describe", name: "mcp_lookup" }, context);
    expect(JSON.stringify(unavailable)).toContain("unavailable or not authorized");
  });

  it("activates discovered native tools and keeps graph control and unrelated tools unavailable", async () => {
    const descriptor = { name: "custom_lookup", description: "Look up data", inputSchema: { type: "object" } };
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true, catalog: async () => [descriptor] });
    const req = request("discover");
    await controller.prepare(req);
    controller.bind("worker", req);
    const fresh = () => Object.fromEntries(["bash", "graph_submit_outcome", "graph_worker_tools", "custom_lookup", "unrelated", "graph_control"].map(name => [name, { description: name, input: {} }]));
    const first = fresh(); controller.filterContext("worker", first);
    expect(Object.keys(first).sort()).toEqual(["bash", "graph_submit_outcome", "graph_worker_tools"]);
    await controller.createTools().graph_worker_tools!.execute({ action: "describe", name: "custom_lookup" }, context);
    const next = fresh(); controller.filterContext("worker", next);
    expect(next.custom_lookup).toBeDefined();
    expect(next.unrelated).toBeUndefined();
    expect(() => controller.assertAllowed("worker", "graph_control")).toThrow("not granted");
  });

  it("keeps the OpenCode v2 shell and execute baseline and activates described native tools", async () => {
    const v2Names = ["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write"];
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      contextCatalogOnly: true, catalog: async () => [] });
    const { declaredTools: _restriction, ...inherited } = request("discover");
    controller.bind("worker", { ...inherited, inheritedTools: v2Names });
    const fresh = () => Object.fromEntries(v2Names.map(name => [name, { description: name, input: {} }]));

    const first = fresh(); controller.filterContext("worker", first);
    expect(Object.keys(first).sort()).toEqual(["execute", "shell"]);

    const tools = controller.createTools();
    const listed = await tools.graph_worker_tools!.execute({ action: "list" }, context);
    expect(JSON.stringify(listed)).toContain("write");
    const described = await tools.graph_worker_tools!.execute({ action: "describe", name: "write" }, context);
    expect(JSON.stringify(described)).toContain("write");

    const next = fresh(); controller.filterContext("worker", next);
    expect(Object.keys(next).sort()).toEqual(["execute", "shell", "write"]);
    for (const name of ["execute", "shell", "write"]) {
      expect(() => controller.assertAllowed("worker", name)).not.toThrow();
    }
    expect(() => controller.assertAllowed("worker", "graph_control")).toThrow("not granted");
    expect(() => controller.assertAllowed("worker", "unrelated")).toThrow("not granted");
  });

  it("keeps v2 shell and execute callable even when other native tools are not inherited", () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      contextCatalogOnly: true, catalog: async () => [] });
    controller.bind("worker", request("discover"));
    const tools = Object.fromEntries(
      ["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write"]
        .map(name => [name, { description: name, input: {} }]),
    );
    controller.filterContext("worker", tools);
    expect(Object.keys(tools).sort()).toEqual(["execute", "shell"]);
    expect(() => controller.assertAllowed("worker", "execute")).not.toThrow();
    expect(() => controller.assertAllowed("worker", "shell")).not.toThrow();
    expect(() => controller.assertAllowed("worker", "write")).toThrow("not granted");
  });

  it("keeps authorized v2 native tools visible in native presentation", () => {
    const v2Names = ["edit", "execute", "glob", "grep", "question", "read", "shell", "skill", "subagent", "webfetch", "websearch", "write"];
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      contextCatalogOnly: true, catalog: async () => [] });
    const req = { ...request("discover"), toolPresentation: { mode: "native" as const }, inheritedTools: v2Names };
    controller.bind("worker", req);
    const tools = Object.fromEntries(
      [...v2Names, "graph_control"].map(name => [name, { description: name, input: {} }]),
    );
    controller.filterContext("worker", tools);
    expect(Object.keys(tools).sort()).toEqual([...v2Names].sort());
  });

  it("refuses unsupported code grants before a worker starts", async () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      catalog: async () => [{ name: "mcp_lookup", description: "MCP", inputSchema: {} }] });
    await expect(controller.prepare(request("code", ["mcp_*"]))).rejects.toThrow("code presentation is unsupported");
  });

  it("never bypasses a host rejection through a capability call", async () => {
    let nativeCalls = 0;
    const nativeTool = async () => { nativeCalls++; throw new Error("Extension denied the tool"); };
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      catalog: async () => [{ name: "custom_lookup", description: "Lookup", inputSchema: {} }],
    });
    controller.bind("worker", request("discover"));
    const tools = controller.createTools();
    await tools.graph_worker_tools!.execute({ action: "describe", name: "custom_lookup" }, context);
    await expect(nativeTool()).rejects.toThrow("Extension denied");
    const bypass = await tools.graph_worker_tools!.execute({ action: "call", name: "custom_lookup", arguments: {} }, context);
    expect(JSON.stringify(bypass)).toContain("complete host permission and execution hooks");
    expect(nativeCalls).toBe(1);
  });

  it("rechecks removed tools and blocks startup when enforcement hooks failed", async () => {
    let registered = true;
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      ready: () => false,
      catalog: async () => registered ? [{ name: "custom_lookup", description: "Lookup", inputSchema: {} }] : [],
    });
    await expect(controller.prepare(request("native"))).rejects.toThrow("enforcement hooks are unavailable");
    controller.bind("worker", request("discover"));
    registered = false;
    const result = await controller.createTools().graph_worker_tools!.execute({ action: "describe", name: "custom_lookup" }, context);
    expect(JSON.stringify(result)).toContain("unavailable or not authorized");
  });

  it("does not restore canonical tools omitted from the host's context", async () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      catalog: async () => [{ name: "custom_lookup", description: "Lookup", inputSchema: {} }] });
    controller.bind("worker", request("discover")); controller.filterContext("worker", {});
    const result = await controller.createTools().graph_worker_tools!.execute({ action: "describe", name: "custom_lookup" }, context);
    expect(JSON.stringify(result)).toContain("unavailable or not authorized");
  });

  it("releases per-session binding, active set and catalog on request", () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: true,
      catalog: async () => [] });
    controller.bind("worker", request("native"));
    controller.filterContext("worker", { custom_lookup: { description: "Lookup", input: {} } });
    expect(controller.inheritedTools?.("worker")).toEqual(["custom_lookup"]);
    expect(() => controller.assertAllowed("worker", "custom_lookup")).not.toThrow();
    expect(() => controller.assertAllowed("worker", "unrelated")).toThrow("not granted");

    controller.release("worker");
    expect(controller.inheritedTools?.("worker")).toBeUndefined();
    expect(() => controller.assertAllowed("worker", "unrelated")).not.toThrow();
  });

  it("reports the discover-without-native-activation limitation accurately", async () => {
    const controller = new OpencodeWorkerTools({ host: () => undefined, nativeActivation: false,
      catalog: async () => [{ name: "custom_lookup", description: "Lookup", inputSchema: {} }] });
    await expect(controller.prepare(request("discover"))).rejects.toThrow(
      "Use native presentation, or preload external tools in discover mode.",
    );
  });
});
