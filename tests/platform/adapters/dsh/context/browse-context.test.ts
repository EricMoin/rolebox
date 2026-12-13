
/**
 * The dsh browse workflow block — registered set, role grant, worker grant and
 * collision aliases.
 *
 * `createDshBrowseContext` (src/platform/adapters/dsh/context/browse-context.ts) is the
 * browse counterpart of the computer context: it advertises a `browse_*` tool
 * only when the host registered it AND the acting role's `tools:` map grants it
 * AND — for a graph worker — the node's declared grant admits it. The rendered
 * block is rewritten to the registered aliases, so the prompt names the tool the
 * model must actually call.
 */

import { describe, expect, it } from "vitest";
import { createDshBrowseContext } from "../../../../../src/platform/adapters/dsh/context/browse-context.ts";
import { createDshComputerContext } from "../../../../../src/platform/adapters/dsh/context/computer-context.ts";
import type { DshContextOptions } from "../../../../../src/platform/adapters/dsh/context/session-context.ts";
import { BROWSE_TOOL_NAMES } from "../../../../../src/loader/browse-grants.ts";
import { COMPUTER_TOOL_NAMES } from "../../../../../src/loader/computer-grants.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

function role(id: string, tools?: Record<string, boolean>): ResolvedRole {
  return {
    id,
    config: { name: id, description: id, prompt: id, ...(tools === undefined ? {} : { tools }) },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

function fixture() {
  const parent = role("parent");
  const child = { ...role("parent--child"), parentId: parent.id, inheritedFrom: {} };
  parent.subagents.push(child);
  let active: string | null = null;
  let tools: readonly string[] = BROWSE_TOOL_NAMES;
  const options: DshContextOptions = {
    roles: () => [parent],
    activeRole: () => active,
    session: () => undefined,
    tools: () => tools,
  };
  return {
    options,
    parent,
    child,
    render: createDshBrowseContext(options),
    active: (value: string | null) => {
      active = value;
    },
    tools: (value: readonly string[]) => {
      tools = value;
    },
  };
}

describe("DSH browse workflow", () => {
  const workbench = { get: () => ({ composedPreset: () => "rolebox-workbench" }) };

  it("uses the primary broker's current selection after a role switch, including collision aliases", () => {
    const f = fixture();
    const selected: string[] = [];
    f.options.primaryDiscovery = () => ({ name: "rb_role_tools", selected });
    const agent = { id: "s", ctx: workbench, session: { events: [{ type: "tool/call", data: { name: "browse_open" } }] } };
    const overview = f.render(agent);
    expect(overview).toContain("rb_role_tools");
    expect(overview).not.toContain("browse_open");
    selected.push("browse_snapshot");
    expect(f.render(agent)).toContain("## Browser use workflow");
    expect(f.render(agent)).toContain("rb_role_tools");
    selected.length = 0;
    expect(f.render(agent)).toBe(overview);
  });

  it("expands only the family used by this Workbench session, including host PTC calls", () => {
    const f = fixture();
    f.tools([...BROWSE_TOOL_NAMES, ...COMPUTER_TOOL_NAMES]);
    const desktop = createDshComputerContext(f.options);
    const events: { type: string; data: unknown }[] = [
      { type: "tool/call", data: { name: "browse_open" } },
      { type: "user/message", data: { text: "browse_open computer_status" } },
    ];
    const agent = { id: "s", ctx: workbench, session: { events, inheritedEventCount: 1 } };
    const overview = f.render(agent);
    expect(overview).toContain("web pages");
    expect(overview).not.toContain("browse_open");
    const desktopOverview = desktop(agent);
    expect(desktopOverview).toContain("computer_status");
    expect(desktopOverview).not.toContain("## Computer use workflow");
    events.push({ type: "tool/call", data: { name: "browse_snapshot" } });
    expect(f.render(agent)).toContain("## Browser use workflow");
    expect(desktop(agent)).toBe(desktopOverview);
    events.push({ type: "tool/ptc-dispatch", data: { name: "computer_status" } });
    expect(desktop(agent)).toContain("## Computer use workflow");
    f.tools([]);
    expect(f.render(agent)).toBe("");
    expect(desktop(agent)).toBe("");
  });

  it("expands a worker guide on selection, matching the current grant and registered aliases", () => {
    const f = fixture();
    f.options.names = () => new Map([["browse_status", "rb_browse_status"]]);
    f.options.tools = () => ["rb_browse_status", "browse_open"];
    f.options.worker = () => ({ agent: "parent--child", inheritedTools: ["rb_browse_status"], toolPresentation: { mode: "discover" } });
    const events: { type: string; data: unknown }[] = [];
    const agent = { id: "worker", ctx: workbench, session: { events } };
    const overview = f.render(agent);
    expect(overview).toContain('graph_worker_tools(action="search"');
    events.push({ type: "tool/call", data: { name: "graph_worker_tools", arguments: '{"action":"search","query":"rb_browse_status"}' } },
      { type: "tool/call", data: { name: "graph_worker_tools", arguments: '{"action":"describe","name":"browse_open"}' } });
    expect(f.render(agent)).toBe(overview);
    events.push({ type: "tool/call", data: { name: "graph_worker_tools", arguments: '{"action":"describe","name":"rb_browse_status"}' } });
    expect(f.render(agent)).toContain("rb_browse_status");
    expect(f.render(agent)).not.toContain("browse_open");
    events.length = 0;
    f.options.workerSelectedTools = () => ["rb_browse_status"];
    expect(f.render(agent)).toContain("## Browser use workflow");
    f.options.workerSelectedTools = () => [];
    f.options.worker = () => ({ agent: "parent--child", toolPresentation: { mode: "discover", preload: ["rb_browse_status"] } });
    expect(f.render(agent)).toContain("## Browser use workflow");
    f.child.config.tools = { rb_browse_status: false, browse_open: false };
    expect(f.render(agent)).toBe("");
  });

  it("teaches the workflow for the registered tools, and nothing when none is registered", () => {
    const f = fixture();
    const base = f.render({});
    expect(base).toContain("browse_snapshot");
    expect(base).toContain("browse_open");
    expect(base).toContain("browse_close");
    f.tools([]);
    expect(f.render({})).toBe("");
  });

  it("only advertises the tools the host registered", () => {
    const f = fixture();
    f.tools(["browse_status"]);
    const result = f.render({});
    expect(result).toContain("browse_status");
    expect(result).not.toContain("browse_snapshot");
    expect(result).not.toContain("browse_click");
  });

  it("ignores a registered tool from another family", () => {
    const f = fixture();
    f.tools(COMPUTER_TOOL_NAMES);
    expect(f.render({})).toBe("");
  });

  it("respects explicit role restrictions and does not advertise an unknown role", () => {
    const f = fixture();
    f.active("parent");
    f.parent.config.tools = { "browse_*": false, browse_status: true };
    const result = f.render({});
    expect(result).toContain("browse_status");
    expect(result).not.toContain("browse_snapshot");
    expect(result).not.toContain("browse_click");
    f.active("unknown");
    expect(f.render({})).toBe("");
  });

  it.each(["native", "discover", "code"] as const)("follows worker grants and %s presentation", mode => {
    const f = fixture();
    f.options.worker = () => ({
      agent: "parent--child",
      inheritedTools: ["browse_open", "browse_snapshot"],
      toolPresentation: { mode },
    });
    const result = f.render({ id: "worker" });
    expect(result).toContain("browse_open");
    expect(result).toContain("browse_snapshot");
    expect(result).not.toContain("browse_click");
    if (mode === "discover") {
      expect(result).toContain('action="describe"');
      expect(result).not.toContain('action="call"');
    }
    if (mode === "code") expect(result).toContain("graph_worker_code");
    f.options.worker = () => ({ agent: "parent--child" });
    expect(f.render({ id: "worker" })).toContain("browse_open");
    f.options.worker = () => ({ agent: "parent--child", declaredTools: [] });
    expect(f.render({ id: "worker" })).toContain("browse_open");
    f.options.worker = () => ({ agent: "parent--child", inheritedTools: [] });
    expect(f.render({ id: "worker" })).toBe("");
  });

  it("rewrites every name to the registered collision alias", () => {
    const f = fixture();
    f.active("parent");
    const names = new Map(BROWSE_TOOL_NAMES.map(name => [name, `rolebox_${name}`]));
    f.options.names = () => names;
    f.tools([...names.values()]);
    const result = f.render({});
    expect(result).toContain("rolebox_browse_snapshot");
    expect(result).toContain("rolebox_browse_close");
    expect(result).not.toMatch(/(^|[^_a-z])browse_snapshot/);
  });

  it("uses the child's own identity, including its restrictions", () => {
    const f = fixture();
    f.active("parent");
    f.parent.config.tools = { "browse_*": false };
    f.child.config.tools = { browse_click: false };
    const agent = {
      id: "child-session",
      session: {
        id: "child-session",
        inheritedEventCount: 1,
        events: [
          { type: "subagent/descriptor", data: { provider: "parent" } },
          { type: "subagent/descriptor", data: { provider: "parent--child" } },
        ],
      },
    };
    const result = f.render(agent);
    // The parent's blanket denial does not follow the child…
    expect(result).toContain("browse_snapshot");
    // …but the child's own exact denial does.
    expect(result).not.toContain("browse_click");
  });
  it("renders '' instead of throwing when a host resolver fails", () => {
    const failures: Array<Partial<DshContextOptions>> = [
      { tools: () => { throw new Error("tools unavailable"); } },
      { roles: () => { throw new Error("roles unavailable"); } },
      { activeRole: () => { throw new Error("active role unavailable"); } },
      { session: () => { throw new Error("session unavailable"); } },
      { names: () => { throw new Error("names unavailable"); } },
      { primaryDiscovery: () => { throw new Error("discovery unavailable"); } },
      { worker: () => { throw new Error("worker unavailable"); } },
    ];
    for (const override of failures) {
      const f = fixture();
      Object.assign(f.options, override);
      expect(() => f.render({ id: "s" })).not.toThrow();
      expect(f.render({ id: "s" })).toBe("");
    }
  });
});

describe("workflow-context module surface", () => {
  it("keeps the tool-selection helper internal to the module", async () => {
    const module = await import("../../../../../src/platform/adapters/dsh/context/workflow-context.ts");
    expect(Object.keys(module)).toEqual(["resolveDshWorkflowPresentation"]);
  });
});
