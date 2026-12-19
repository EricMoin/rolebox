/**
 * Pi entry host tool_call policy fail-closed test.
 *
 * A spawned child process is seeded through ROLEBOX_ACTIVE_AGENT. When the
 * seeded id does not resolve in the role set, the registered host `tool_call`
 * handler must refuse host built-in tools (fail closed), not allow them.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

function createMockPi(sessionDir: string) {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    ctx: { sessionDir },
  };
  return { pi, allHandlers };
}

let workspace: string;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;
let allHandlers: Map<string, Array<(...args: any[]) => any>>;

async function emitToolCall(toolName: string, sessionID: string) {
  const event = { type: "tool_call", toolCallId: "call-1", toolName, input: { command: "echo hi" } };
  const ctx = { sessionManager: { getSessionId: () => sessionID } };
  let result: { block?: boolean; reason?: string } | undefined;
  for (const handler of allHandlers.get("tool_call") ?? []) {
    const handlerResult = await handler(event, ctx);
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

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-role-policy-fc-")));
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(
    join(roleDir, "role.yaml"),
    "name: Engineer\ndescription: Test role\nprompt: You are a test engineer.\n",
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.env.ROLEBOX_ACTIVE_AGENT = "ghost-role";
  process.chdir(workspace);

  const mock = createMockPi(join(workspace, "sessions"));
  allHandlers = mock.allHandlers;
  await initExtension(mock.pi);
});

afterAll(async () => {
  for (const handler of allHandlers.get("session_shutdown") ?? []) {
    await handler({}, {});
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

describe("Pi entry host tool_call role policy fail-closed", () => {
  it("blocks host built-ins when the active role id is not in the resolved role set", async () => {
    const result = await emitToolCall("bash", "sess-unknown-role");
    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toContain('"bash"');
    expect(result?.reason).toContain('"ghost-role"');
    expect(result?.reason).toContain("fail closed");
  });
});
