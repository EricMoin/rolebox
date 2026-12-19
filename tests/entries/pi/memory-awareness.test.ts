/**
 * Pi entry memory-awareness integration tests.
 *
 * Boots the real Pi extension with two roles (one default memory config, one
 * opted out) and exercises the real `before_agent_start` prompt transform,
 * `message_start` prompt capture, `session_compact` marker wiring and the
 * shared memory store.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { MemoryStore } from "../../../src/memory/store.ts";

const ROLE_A_YAML = `\
name: Role A
description: Memory role
prompt: |
  You are role A.
`;

const ROLE_B_YAML = `\
name: Role B
description: Opted-out role
prompt: |
  You are role B.
memory:
  recall: false
  session_focus: false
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

async function emitMessageStart(sessionID: string, text: string, timestamp = Date.now()): Promise<void> {
  const event = {
    type: "message_start",
    message: { role: "user", content: text, timestamp },
  };
  const ctx = sessionCtx(sessionID);
  for (const handler of mockPi.allHandlers.get("message_start") ?? []) {
    await handler(event, ctx);
  }
}

async function runBeforeAgentStart(
  sessionID: string,
  options: { prompt?: string; systemPrompt?: string; entries?: unknown[] } = {},
): Promise<string> {
  let systemPrompt = options.systemPrompt ?? "Base prompt";
  const event = {
    type: "before_agent_start",
    messageType: "user",
    prompt: options.prompt ?? "",
    systemPrompt,
  };
  const ctx = sessionCtx(sessionID, options.entries ?? []);
  for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
    const result = await handler({ ...event, systemPrompt }, ctx);
    if (result && typeof result.systemPrompt === "string") {
      systemPrompt = result.systemPrompt;
    }
  }
  return systemPrompt;
}

function seedMemory(input: {
  scope?: "workspace" | "workspace_role";
  roleId?: string;
  title: string;
  content: string;
  sessionId?: string;
  tags?: string[];
  relevance?: "high" | "medium" | "low";
}): string {
  const store = MemoryStore.open(workspace);
  try {
    return store.write({
      scope: input.scope ?? "workspace",
      role_id: input.roleId ?? (input.scope === "workspace_role" ? "role-a" : "shared"),
      category: "note",
      title: input.title,
      content: input.content,
      tags: input.tags ?? [],
      relevance: input.relevance ?? "high",
      session_id: input.sessionId ?? "seed-session",
      source_sessions: [input.sessionId ?? "seed-session"],
    });
  } finally {
    store.close();
  }
}

let roleAFocusId: string;
let roleBFocusId: string;
let compactFocusId: string;
let markerFocusId: string;
let updateFocusId: string;

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-memory-entry-")));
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

  mockPi = createMockPi(join(workspace, "sessions"));
  await initExtension(mockPi.pi);

  seedMemory({
    title: "Deployment migration",
    content: "Shared deployment migration checklist.",
  });
  seedMemory({
    title: "Compression rollback",
    content: "Roll back compression changes safely.",
  });
  seedMemory({
    scope: "workspace_role",
    roleId: "role-a",
    title: "Role A deployment",
    content: "Role A private deployment migration content.",
    sessionId: "sess-a",
  });
  seedMemory({
    scope: "workspace_role",
    roleId: "role-b",
    title: "Role B deployment",
    content: "Role B private deployment migration content.",
    sessionId: "sess-b",
  });
  roleAFocusId = seedMemory({
    scope: "workspace_role",
    roleId: "role-a",
    title: "Session focus — sess-a",
    content: "Goal: ship Pi memory awareness.",
    tags: ["session-focus"],
    sessionId: "sess-a",
  });
  roleBFocusId = seedMemory({
    scope: "workspace_role",
    roleId: "role-b",
    title: "Session focus — sess-b",
    content: "Role B focus must stay hidden when opted out.",
    tags: ["session-focus"],
    sessionId: "sess-b",
  });
  compactFocusId = seedMemory({
    scope: "workspace_role",
    roleId: "role-a",
    title: "Session focus — sess-com",
    content: "Goal: compacted focus.",
    tags: ["session-focus"],
    sessionId: "sess-compaction",
  });
  markerFocusId = seedMemory({
    scope: "workspace_role",
    roleId: "role-a",
    title: "Session focus — sess-mar",
    content: "Goal: marked focus.",
    tags: ["session-focus"],
    sessionId: "sess-marker",
  });
  updateFocusId = seedMemory({
    scope: "workspace_role",
    roleId: "role-a",
    title: "Session focus — sess-upd",
    content: "Goal: old focus content.",
    tags: ["session-focus"],
    sessionId: "sess-update",
  });
});

afterAll(async () => {
  try {
    for (const handler of mockPi.allHandlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown after failing assertions.
  }
  vi.restoreAllMocks();
  roleFunctionsMap.delete("role-a");
  roleFunctionsMap.delete("role-b");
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

describe("Pi entry — memory awareness", () => {
  it("injects per-session focus and recall blocks and honors role opt-out", async () => {
    await switchRole("role-a", "sess-a");
    await switchRole("role-b", "sess-b");
    await emitMessageStart("sess-a", "deployment migration", 100);
    await emitMessageStart("sess-b", "deployment migration", 200);

    const promptA = await runBeforeAgentStart("sess-a");
    expect(promptA).toContain("You are role A.");
    expect(promptA).toContain("## Relevant memory");
    expect(promptA).toContain("Role A private deployment migration content.");
    expect(promptA).toContain("Shared deployment migration checklist.");
    expect(promptA).not.toContain("Role B private deployment migration content.");
    expect(promptA).toContain("## Session focus");
    expect(promptA).toContain("Goal: ship Pi memory awareness.");
    expect(promptA).toContain(`memory_update(id=${roleAFocusId})`);

    const promptB = await runBeforeAgentStart("sess-b");
    expect(promptB).toContain("You are role B.");
    expect(promptB).not.toContain("## Relevant memory");
    expect(promptB).not.toContain("## Session focus");
    expect(promptB).not.toContain("Role A private deployment migration content.");
    expect(promptB).not.toContain("Role B focus must stay hidden when opted out.");
    expect(roleBFocusId).not.toBe("");
  });

  it("uses the current prompt captured from message_start instead of a stale transcript", async () => {
    await switchRole("role-a", "sess-stale");
    const staleEntries = [{
      type: "message",
      id: "old-message",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "deployment migration", timestamp: 1 },
    }];

    const stalePrompt = await runBeforeAgentStart("sess-stale", { entries: staleEntries });
    expect(stalePrompt).not.toContain("## Relevant memory");

    await emitMessageStart("sess-stale", "compression rollback", 300);
    const captured = await runBeforeAgentStart("sess-stale", { entries: staleEntries });
    expect(captured).toContain("## Relevant memory");
    expect(captured).toContain("Roll back compression changes safely.");
    expect(captured).not.toContain("Shared deployment migration checklist.");

    await emitMessageStart("sess-stale", "deployment migration", 400);
    const next = await runBeforeAgentStart("sess-stale", { entries: staleEntries });
    expect(next).toContain("Shared deployment migration checklist.");
    expect(next).not.toContain("Roll back compression changes safely.");
  });

  it("captures the current prompt from before_agent_start too", async () => {
    await switchRole("role-a", "sess-event");
    const prompt = await runBeforeAgentStart("sess-event", { prompt: "deployment migration" });
    expect(prompt).toContain("## Relevant memory");
    expect(prompt).toContain("Shared deployment migration checklist.");
  });

  it("asks for a focus refresh after Pi session-entry and session_compact compactions without leaking summaries", async () => {
    await switchRole("role-a", "sess-compaction");
    const future = new Date(Date.now() + 60_000).toISOString();
    const summaryBody = "SECRET COMPACTED SUMMARY BODY";
    const prompt = await runBeforeAgentStart("sess-compaction", {
      entries: [{
        type: "compaction",
        id: "cmp-entry",
        parentId: "e1",
        timestamp: future,
        summary: summaryBody,
      }],
    });
    expect(prompt).toContain(`refresh this entry with memory_update(id=${compactFocusId})`);
    expect(prompt).not.toContain(summaryBody);

    await switchRole("role-a", "sess-marker");
    const ctx = sessionCtx("sess-marker");
    for (const handler of mockPi.allHandlers.get("session_compact") ?? []) {
      await handler({
        type: "session_compact",
        reason: "manual",
        fromExtension: false,
        willRetry: false,
        compactionEntry: {
          type: "compaction",
          id: "cmp-marker",
          parentId: "e1",
          timestamp: future,
          summary: summaryBody,
        },
      }, ctx);
    }
    const marked = await runBeforeAgentStart("sess-marker", { entries: [] });
    expect(marked).toContain(`refresh this entry with memory_update(id=${markerFocusId})`);
    expect(marked).not.toContain(summaryBody);
  });

  it("updates and clears the focal entry", async () => {
    await switchRole("role-a", "sess-update");
    const before = await runBeforeAgentStart("sess-update");
    expect(before).toContain("Goal: old focus content.");
    expect(before).toContain(`memory_update(id=${updateFocusId})`);

    const store = MemoryStore.open(workspace);
    try {
      expect(store.update(updateFocusId, { content: "Goal: updated focus content." }, "role-a")).toBe(true);
    } finally {
      store.close();
    }
    const updated = await runBeforeAgentStart("sess-update");
    expect(updated).toContain("Goal: updated focus content.");
    expect(updated).not.toContain("Goal: old focus content.");

    const clearStore = MemoryStore.open(workspace);
    try {
      clearStore.delete(updateFocusId, "role-a");
    } finally {
      clearStore.close();
    }
    const cleared = await runBeforeAgentStart("sess-update");
    expect(cleared).toContain("write the single session-focus memory entry");
    expect(cleared).not.toContain(updateFocusId);
  });
});
