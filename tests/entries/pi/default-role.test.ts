/**
 * Pi entry — project `.rolebox/config.json` defaultRole behavior.
 *
 * The project defaultRole is promoted/validated before agent registration and
 * applied only to new/startup sessions with no persisted selection, no
 * in-memory selection and no env-seeded child role.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

const ROLE_A_YAML = `\
name: Role A
description: Open role
prompt: |
  You are role A.
`;

const ROLE_B_YAML = `\
name: Role B
description: Default restricted role
prompt: |
  You are role B.
tools:
  bash: false
`;

interface MockPi {
  pi: any;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  appended: Array<{ customType: string; data: unknown }>;
}

function createMockPi(sessionDir: string): MockPi {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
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
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers, commands, appended };
}

let workspace: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function sessionCtx(
  sessionID: string,
  entries: unknown[] = [],
  notify: (message: string, level?: string) => void = () => {},
  onStatus: (key: string, label: string) => void = () => {},
) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: true,
    ui: {
      notify,
      setStatus: (key: string, label: string) => onStatus(key, label),
      select: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => entries,
    },
  };
}

async function runSessionStart(sessionID: string, event: Record<string, unknown>, entries: unknown[] = []) {
  for (const handler of mockPi.allHandlers.get("session_start") ?? []) {
    await handler(event, sessionCtx(sessionID, entries));
  }
}

async function emitToolCall(toolName: string, sessionID: string) {
  const event = {
    type: "tool_call",
    toolCallId: `call-${toolName}-${sessionID}`,
    toolName,
    input: { command: "echo hi" },
  };
  let result: { block?: boolean; reason?: string } | undefined;
  for (const handler of mockPi.allHandlers.get("tool_call") ?? []) {
    const handlerResult = await handler(event, sessionCtx(sessionID));
    if (handlerResult) {
      result = handlerResult;
      if (result?.block) return result;
    }
  }
  return result;
}

async function runBeforeAgentStart(sessionID: string): Promise<string> {
  let systemPrompt = "Base prompt";
  for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
    const result = await handler({ systemPrompt, prompt: "" }, sessionCtx(sessionID));
    if (result && typeof result.systemPrompt === "string") systemPrompt = result.systemPrompt;
  }
  return systemPrompt;
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-default-role-")));
  for (const [roleId, yaml] of [
    ["role-a", ROLE_A_YAML],
    ["role-b", ROLE_B_YAML],
  ] as const) {
    const roleDir = join(workspace, "rolebox", roleId);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
  }
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "role-b" }),
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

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

describe("Pi entry — project defaultRole", () => {
  it("promotes defaultRole before registration and activates it for a new session", async () => {
    const before = mockPi.appended.length;
    await runSessionStart("sess-default", { type: "session_start", reason: "startup" });

    expect(await emitToolCall("bash", "sess-default")).toMatchObject({ block: true });
    expect(await runBeforeAgentStart("sess-default")).toContain("You are role B.");
    expect(mockPi.appended.slice(before)).toEqual([
      { customType: "rolebox-active-role", data: { id: "role-b" } },
    ]);

    // Other primaries were demoted to "all" before registration; top-level
    // "all" roles remain switchable on Pi.
    const notifications: Array<{ message: string; level?: string }> = [];
    const statuses: Array<{ key: string; label: string }> = [];
    const command = mockPi.commands.get("role");
    expect(command).toBeFunction();
    await command!(
      "role-a",
      sessionCtx(
        "sess-command",
        [],
        (message, level) => notifications.push({ message, level }),
        (key, label) => statuses.push({ key, label }),
      ),
    );
    expect(notifications).toContainEqual({
      message: "Switched to Role A (role-a)",
      level: "info",
    });
    expect(statuses).toContainEqual({ key: "rolebox-role", label: "role: Role A" });
    expect(await runBeforeAgentStart("sess-command")).toContain("You are role A.");
    expect(mockPi.appended.at(-1)).toEqual({
      customType: "rolebox-active-role",
      data: { id: "role-a" },
    });
  });

  it("does not override an explicit persisted clear or persisted role", async () => {
    await runSessionStart("sess-cleared", { type: "session_start", reason: "startup" }, [
      { type: "custom", id: "e-clear", customType: "rolebox-active-role", data: { id: null } },
    ]);
    expect(await emitToolCall("bash", "sess-cleared")).toBeUndefined();
    expect(await runBeforeAgentStart("sess-cleared")).not.toContain("You are role B.");

    await runSessionStart("sess-persisted", { type: "session_start", reason: "resume" }, [
      { type: "custom", id: "e-role", customType: "rolebox-active-role", data: { id: "role-a" } },
    ]);
    expect(await emitToolCall("bash", "sess-persisted")).toBeUndefined();
    expect(await runBeforeAgentStart("sess-persisted")).toContain("You are role A.");
  });

  it("does not apply defaultRole to a resumed session with no selection", async () => {
    await runSessionStart("sess-resume", { type: "session_start", reason: "resume" });
    expect(await emitToolCall("bash", "sess-resume")).toBeUndefined();
    expect(await runBeforeAgentStart("sess-resume")).not.toContain("You are role B.");
  });
});
