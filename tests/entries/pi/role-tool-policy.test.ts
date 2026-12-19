/**
 * Pi entry host tool_call role-policy wiring tests.
 *
 * Runs the real Pi extension entry point against a hermetic role fixture and
 * invokes the registered `tool_call` handlers for Pi's own built-in tools
 * (`bash`, `read`, `write`, ...) — not compiled rolebox tools. Proves that the
 * acting top-level role's `role.yaml` `tools:` map blocks host tool execution,
 * applies aliases and trailing wildcards, injects the reason as a pending
 * correction, and leaves the base agent unrestricted.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

const RESTRICTED_ROLE_YAML = `\
name: Restricted
description: Role with alias-denied host tools
prompt: |
  You are restricted.
tools:
  Bash: false
  Read: false
`;

const WILDCARD_ROLE_YAML = `\
name: Wildcard
description: Role with a deny-all tools map and one exact allow
prompt: |
  You are wildcard.
tools:
  "*": false
  read: true
`;

interface MockPi {
  pi: any;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  registeredTools: string[];
}

function createMockPi(sessionDir: string): MockPi {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const registeredTools: string[] = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: { name: string }) => {
      registeredTools.push(toolDef.name);
    },
    registerCommand: (
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands.set(name, options.handler);
    },
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    ctx: { sessionDir },
  };
  return { pi, allHandlers, commands, registeredTools };
}

let workspace: string;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;
let mockPi: MockPi;

function sessionCtx(sessionID: string) {
  return { sessionManager: { getSessionId: () => sessionID } };
}

/** Mimic Pi's ExtensionRunner.emitToolCall merge/block semantics. */
async function emitToolCall(
  event: { type: "tool_call"; toolCallId: string; toolName: string; input: Record<string, unknown> },
  sessionID: string,
): Promise<{ block?: boolean; reason?: string } | undefined> {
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

async function switchRole(roleId: string, sessionID: string): Promise<void> {
  const command = mockPi.commands.get("role");
  expect(command).toBeFunction();
  await command!(roleId, sessionCtx(sessionID));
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

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-role-policy-")));
  const roleboxDir = join(workspace, "rolebox");
  const piAgentDir = join(workspace, "pi-agent");

  for (const [roleId, yaml] of [
    ["restricted", RESTRICTED_ROLE_YAML],
    ["wildcard", WILDCARD_ROLE_YAML],
  ] as const) {
    const roleDir = join(roleboxDir, roleId);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
  }

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));
  await initExtension(mockPi.pi);
});

afterAll(async () => {
  for (const handler of mockPi.allHandlers.get("session_shutdown") ?? []) {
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

describe("Pi entry host tool_call role policy", () => {
  it("leaves the base agent unrestricted before any role is active", async () => {
    const result = await emitToolCall(
      { type: "tool_call", toolCallId: "call-base", toolName: "bash", input: { command: "echo hi" } },
      "sess-base",
    );
    expect(result).toBeUndefined();
  });

  it("blocks host built-ins for an active top-level role using host aliases", async () => {
    await switchRole("restricted", "sess-restricted");

    const bash = await emitToolCall(
      { type: "tool_call", toolCallId: "call-bash", toolName: "bash", input: { command: "rm -rf x" } },
      "sess-restricted",
    );
    expect(bash).toMatchObject({ block: true });
    expect(bash?.reason).toContain('"bash"');
    expect(bash?.reason).toContain('"restricted"');
    expect(bash?.reason).toContain("disabled for the active role");

    const read = await emitToolCall(
      { type: "tool_call", toolCallId: "call-read", toolName: "read", input: { path: "a.ts" } },
      "sess-restricted",
    );
    expect(read).toMatchObject({ block: true });
    expect(read?.reason).toContain('"read"');

    // No rule for grep: host execution is allowed.
    const grep = await emitToolCall(
      { type: "tool_call", toolCallId: "call-grep", toolName: "grep", input: { pattern: "x" } },
      "sess-restricted",
    );
    expect(grep).toBeUndefined();
  });

  it("injects the denial reason as a correction for the next prompt", async () => {
    await switchRole("restricted", "sess-correction");
    const bash = await emitToolCall(
      { type: "tool_call", toolCallId: "call-correction", toolName: "bash", input: { command: "echo hi" } },
      "sess-correction",
    );
    expect(bash?.block).toBe(true);
    expect(bash?.reason).toBeDefined();

    const prompt = await runBeforeAgentStart("sess-correction");
    expect(prompt).toContain(bash!.reason!);
    // The pending correction is consumed by the transform.
    const nextPrompt = await runBeforeAgentStart("sess-correction");
    expect(nextPrompt).not.toContain(bash!.reason!);
  });

  it("enforces wildcard deny with an exact allow on host built-ins", async () => {
    await switchRole("wildcard", "sess-wildcard");

    const read = await emitToolCall(
      { type: "tool_call", toolCallId: "call-wild-read", toolName: "read", input: { path: "a.ts" } },
      "sess-wildcard",
    );
    expect(read).toBeUndefined();

    const write = await emitToolCall(
      {
        type: "tool_call",
        toolCallId: "call-wild-write",
        toolName: "write",
        input: { path: "a.ts", content: "x" },
      },
      "sess-wildcard",
    );
    expect(write).toMatchObject({ block: true });
    expect(write?.reason).toContain('"write"');
    expect(write?.reason).toContain('"wildcard"');

    const bash = await emitToolCall(
      { type: "tool_call", toolCallId: "call-wild-bash", toolName: "bash", input: { command: "echo hi" } },
      "sess-wildcard",
    );
    expect(bash).toMatchObject({ block: true });
    expect(bash?.reason).toContain("disabled for the active role");
  });

  it("clears enforcement when the active role is cleared back to the base agent", async () => {
    await switchRole("none", "sess-clear");
    const result = await emitToolCall(
      { type: "tool_call", toolCallId: "call-cleared", toolName: "bash", input: { command: "echo hi" } },
      "sess-clear",
    );
    expect(result).toBeUndefined();
  });
});
