/**
 * Pi entry — child/graph-worker processes do not wire the role switcher and
 * keep their ROLEBOX_ACTIVE_AGENT-seeded role fixed.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

const RESTRICTED_ROLE_YAML = `\
name: Restricted
description: Seeded worker role
prompt: |
  You are restricted.
tools:
  bash: false
`;

const OPEN_ROLE_YAML = `\
name: Open
description: Other role
prompt: |
  You are open.
`;

function createMockPi(sessionDir: string) {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands: string[] = [];
  const shortcuts: string[] = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: (name: string) => {
      commands.push(name);
    },
    registerShortcut: (shortcut: string) => {
      shortcuts.push(shortcut);
    },
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers, commands, shortcuts };
}

let workspace: string;
let mockPi: ReturnType<typeof createMockPi>;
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

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-child-role-")));
  for (const [roleId, yaml] of [
    ["restricted", RESTRICTED_ROLE_YAML],
    ["open", OPEN_ROLE_YAML],
  ] as const) {
    const roleDir = join(workspace, "rolebox", roleId);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
  }
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "open" }),
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.env.ROLEBOX_ACTIVE_AGENT = "restricted";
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

describe("Pi entry — child-process role switcher guard", () => {
  it("does not register role-switch commands or shortcuts", () => {
    expect(mockPi.commands).not.toContain("role");
    expect(mockPi.commands).not.toContain("rolebox-reload");
    expect(mockPi.shortcuts).not.toContain("ctrl+shift+r");
  });

  it("keeps the env-seeded role fixed across session_start and defaultRole", async () => {
    // A persisted different role in the session must not replace the seeded
    // child role, and the project defaultRole must not either.
    for (const handler of mockPi.allHandlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "new" }, sessionCtx("child-session"));
      await handler(
        { type: "session_start", reason: "resume" },
        sessionCtx("child-session", [
          { type: "custom", id: "e1", customType: "rolebox-active-role", data: { id: "open" } },
        ]),
      );
    }

    const blocked = await emitToolCall("bash", "child-session");
    expect(blocked).toMatchObject({ block: true });
    expect(blocked?.reason).toContain('"restricted"');
  });
});
