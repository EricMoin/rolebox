/**
 * Pi entry — invalid project defaultRole is warned and ignored: it neither
 * promotes a missing role nor replaces the primary role set or activates a
 * role on a new session.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

const ROLE_A_YAML = `\
name: Role A
description: A role
prompt: |
  You are role A.
`;

function createMockPi(sessionDir: string) {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, options.handler);
    },
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers, commands };
}

let workspace: string;
let mockPi: ReturnType<typeof createMockPi>;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function sessionCtx(sessionID: string) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => [],
    },
  };
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-default-role-invalid-")));
  const roleDir = join(workspace, "rolebox", "role-a");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ROLE_A_YAML, "utf-8");
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "missing-role" }),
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

describe("Pi entry — invalid project defaultRole", () => {
  it("ignores a missing defaultRole but keeps the registered primary role usable", async () => {
    for (const handler of mockPi.allHandlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, sessionCtx("sess-invalid"));
    }
    let prompt = "Base prompt";
    for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
      const result = await handler({ systemPrompt: prompt, prompt: "" }, sessionCtx("sess-invalid"));
      if (result && typeof result.systemPrompt === "string") prompt = result.systemPrompt;
    }
    expect(prompt).not.toContain("You are role A.");

    const command = mockPi.commands.get("role");
    expect(command).toBeFunction();
    await command!("role-a", sessionCtx("sess-invalid"));
    for (const handler of mockPi.allHandlers.get("before_agent_start") ?? []) {
      const result = await handler({ systemPrompt: prompt, prompt: "" }, sessionCtx("sess-invalid"));
      if (result && typeof result.systemPrompt === "string") prompt = result.systemPrompt;
    }
    expect(prompt).toContain("You are role A.");
  });
});
