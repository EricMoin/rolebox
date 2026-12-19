/**
 * Pi entry session-scoped active role integration tests.
 *
 * Boots the real Pi extension with two roles that differ in prompt, host tool
 * policy and memory ownership, switches roles independently in two sessions,
 * and verifies tool policy, memory identity, graph attribution and
 * before_agent_start prompt injection all resolve the acting role by session.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { PiProcessSessionAdapter } from "../../../src/platform/adapters/pi/session/process-session.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { graphStoreRoot } from "../../../src/graph/store/schema.ts";
import { roleboxDataDir } from "../../../src/platform/paths.ts";

const ROLE_A_YAML = `\
name: Role A
description: Restricted role
prompt: |
  You are role A.
tools:
  bash: false
`;

const ROLE_B_YAML = `\
name: Role B
description: Open role
prompt: |
  You are role B.
`;

interface MockPi {
  pi: any;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  tools: Map<string, any>;
  appended: Array<{ customType: string; data: unknown }>;
}

function createMockPi(sessionDir: string): MockPi {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const tools = new Map<string, any>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: { name: string }) => {
      tools.set(toolDef.name, toolDef);
    },
    registerCommand: (
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, options.handler);
    },
    registerShortcut: () => {},
    appendEntry: (customType: string, data: unknown) => {
      appended.push({ customType, data });
    },
    setModel: async () => true,
    getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name })),
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers, commands, tools, appended };
}

let workspace: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function sessionCtx(sessionID: string, entries: unknown[] = []) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => entries,
    },
  };
}

async function switchRole(roleId: string, sessionID: string): Promise<void> {
  const command = mockPi.commands.get("role");
  expect(command).toBeFunction();
  await command!(roleId, sessionCtx(sessionID));
}

async function emitToolCall(toolName: string, sessionID: string) {
  const event = {
    type: "tool_call",
    toolCallId: `call-${toolName}-${sessionID}`,
    toolName,
    input: { command: "echo hi" },
  };
  const ctx = sessionCtx(sessionID);
  let result: { block?: boolean; reason?: string } | undefined;
  for (const handler of mockPi.allHandlers.get("tool_call") ?? []) {
    const handlerResult = await handler(event, ctx);
    if (handlerResult) {
      result = handlerResult;
      if (result?.block) return result;
    }
  }
  return result;
}

async function runBeforeAgentStart(sessionID: string): Promise<string> {
  let systemPrompt = "Base prompt";
  const ctx = sessionCtx(sessionID);
  for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
    const result = await handler({ systemPrompt, prompt: "" }, ctx);
    if (result && typeof result.systemPrompt === "string") {
      systemPrompt = result.systemPrompt;
    }
  }
  return systemPrompt;
}

async function invokeTool(
  name: string,
  args: Record<string, unknown>,
  sessionID: string,
): Promise<string> {
  const tool = mockPi.tools.get(name);
  expect(tool, `tool ${name} should be registered`).toBeDefined();
  const result = await tool.execute(
    `call-${name}-${sessionID}`,
    args,
    new AbortController().signal,
    () => {},
    sessionCtx(sessionID),
  );
  return (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-session-roles-")));
  for (const [roleId, yaml] of [
    ["role-a", ROLE_A_YAML],
    ["role-b", ROLE_B_YAML],
  ] as const) {
    const roleDir = join(workspace, "rolebox", roleId);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
  }

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  // Graph declaration must not spawn real Pi child processes.
  vi.spyOn(PiProcessSessionAdapter.prototype, "create").mockImplementation(
    async (options) => ({
      id: "worker-session-role-scoping",
      directory: options.directory,
      parentID: options.parentID,
      summary: { additions: 0, deletions: 0, files: 0 },
      title: "Worker",
      version: "1.0",
      time: { created: Date.now(), updated: Date.now() },
    }),
  );
  vi.spyOn(PiProcessSessionAdapter.prototype, "prompt").mockResolvedValue({
    id: "worker-session-role-scoping",
  });
  vi.spyOn(PiProcessSessionAdapter.prototype, "abort").mockResolvedValue(true);

  mockPi = createMockPi(join(workspace, "sessions"));
  await initExtension(mockPi.pi);
});

afterAll(async () => {
  try {
    for (const handler of mockPi.allHandlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown after a failing assertion.
  }
  vi.restoreAllMocks();
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  if (originalEngineRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY;
  else process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
  if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
  else process.env.ROLEBOX_DATA_DIR = originalDataDir;
  if (originalActiveAgent === undefined) delete process.env.ROLEBOX_ACTIVE_AGENT;
  else process.env.ROLEBOX_ACTIVE_AGENT = originalActiveAgent;
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Pi entry — session-scoped active roles", () => {
  it("isolates tool policy across two sessions with different roles", async () => {
    await switchRole("role-a", "sess-a");
    await switchRole("role-b", "sess-b");

    const blocked = await emitToolCall("bash", "sess-a");
    expect(blocked).toMatchObject({ block: true });
    expect(blocked?.reason).toContain('"role-a"');

    expect(await emitToolCall("bash", "sess-b")).toBeUndefined();
  });

  it("injects each session's own role prompt in before_agent_start", async () => {
    const promptA = await runBeforeAgentStart("sess-a");
    const promptB = await runBeforeAgentStart("sess-b");
    expect(promptA).toContain("You are role A.");
    expect(promptA).not.toContain("You are role B.");
    expect(promptB).toContain("You are role B.");
    expect(promptB).not.toContain("You are role A.");
  });

  it("routes memory tool ownership by session role", async () => {
    const written = await invokeTool(
      "memory_write",
      {
        title: "Session A memory",
        content: "Remembered only for role A",
        scope: "role",
        category: "fact",
      },
      "sess-a",
    );
    expect(written).toContain("Memory written");

    const listA = await invokeTool("memory_list", {}, "sess-a");
    const listB = await invokeTool("memory_list", {}, "sess-b");
    expect(listA).toContain("Session A memory");
    expect(listB).not.toContain("Session A memory");
  });

  it("attributes declared graphs to each session's active role", async () => {
    for (const [sessionID, graphId] of [
      ["sess-a", "role-scope-a"],
      ["sess-b", "role-scope-b"],
    ] as const) {
      const declared = await invokeTool(
        "graph_declare",
        {
          declaration: {
            version: 3,
            name: graphId,
            nodes: [
              {
                id: "work",
                agent: "role-a",
                prompt: "Work",
                outcomes: [{ id: "done" }],
              },
            ],
            edges: [],
          },
        },
        sessionID,
      );
      expect(declared).toContain('"persisted": true');
    }

    const storeRoot = graphStoreRoot(roleboxDataDir(), workspace);
    const store = GraphStore.openFile(storeRoot);
    try {
      expect(store.readInvocationOrigin("role-scope-a")?.sessionId).toBe("sess-a");
      expect(store.readInvocationOrigin("role-scope-a")?.agent).toBe("role-a");
      expect(store.readInvocationOrigin("role-scope-b")?.sessionId).toBe("sess-b");
      expect(store.readInvocationOrigin("role-scope-b")?.agent).toBe("role-b");
    } finally {
      store.close();
    }
  });
});
