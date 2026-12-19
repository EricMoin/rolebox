/**
 * Pi loop-tool wiring: the six shared loop_* tools are registered through the
 * service stack and delegate to the live LoopCoordinator.
 */

import { describe, expect, it, vi } from "vitest";
import { PiLightweightServiceStack } from "../../../../../src/platform/adapters/pi/service-stack.ts";
import { createLoopTools } from "../../../../../src/loop/loop-tools.ts";
import type { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";
import type { ISessionClient } from "../../../../../src/platform/ports/session-client.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const LOOP_TOOLS = [
  "loop_start",
  "loop_status",
  "loop_cancel",
  "loop_output",
  "loop_history",
  "loop_list",
];

const emptyRole: ResolvedRole = {
  id: "test-role",
  config: { name: "Test Role", description: "", prompt: "" },
  prompt: "",
  skills: [],
  functions: [],
  references: [],
  subagents: [],
};

function makeSessionClient(): ISessionClient {
  return {
    list: async () => [],
    messages: async () => [],
  } as unknown as ISessionClient;
}

describe("Pi loop tools", () => {
  it("registers all six shared loop_* tools on the Pi tool surface", async () => {
    const registered = new Map<string, any>();
    const stack = new PiLightweightServiceStack({
      pi: {
        registerTool: (toolDef: any) => registered.set(toolDef.name, toolDef),
      },
      resolvedRoles: [emptyRole],
      loopTools: createLoopTools({} as LoopCoordinator, makeSessionClient()),
    });
    await stack.init();
    for (const name of LOOP_TOOLS) {
      expect(registered.has(name), `missing ${name}`).toBe(true);
      expect(stack.getCanonicalTools()[name]).toBeDefined();
    }
  });

  it("delegates compiled loop tool execution to the LoopCoordinator", async () => {
    const register = vi.fn(() => ({ ok: true as const }));
    const getAllLoopStates = vi.fn(() => new Map());
    const coordinator = {
      register,
      getAllLoopStates,
    } as unknown as LoopCoordinator;
    const registered = new Map<string, any>();
    const stack = new PiLightweightServiceStack({
      pi: {
        registerTool: (toolDef: any) => registered.set(toolDef.name, toolDef),
      },
      resolvedRoles: [emptyRole],
      loopTools: createLoopTools(coordinator, makeSessionClient(), {
        resolveAgent: (context) =>
          context.agent || "resolved-role",
      }),
    });
    await stack.init();

    const start = registered.get("loop_start");
    expect(start).toBeDefined();
    const result = await start.execute(
      "call-1",
      { prompt: "refine the parser", iterations: 2, mode: "fresh" },
      new AbortController().signal,
      () => {},
      { sessionID: "sess-pi-loop" },
    );
    expect(result.content[0].text).toContain("Loop started");
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith({
      originSessionId: "sess-pi-loop",
      agent: "resolved-role",
      prompt: "refine the parser",
      mode: "fresh",
      iterations: 2,
      objective: undefined,
    });

    const list = registered.get("loop_list");
    const listed = await list.execute(
      "call-2",
      {},
      new AbortController().signal,
      () => {},
      { sessionID: "sess-pi-loop" },
    );
    expect(getAllLoopStates).toHaveBeenCalled();
    expect(listed.content[0].text).toContain("No loops");
  });
});
