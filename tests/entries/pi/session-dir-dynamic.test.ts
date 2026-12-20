/**
 * Pi entry session-directory resolution with a real-like session_start ctx
 * (no pi.ctx and no pi.sessionDir): session tools must use
 * ctx.sessionManager.getSessionDir().
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

const ROLE_YAML = `name: Engineer\ndescription: Test role\nprompt: You are a test engineer.\n`;

interface MockPi {
  pi: any;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  tools: Map<string, any>;
}

function createMockPi(): MockPi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: { name: string }) => {
      tools.set(toolDef.name, toolDef);
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name })),
    sendMessage: () => {},
    sendUserMessage: () => {},
  };
  return { pi, handlers, tools };
}

let workspace: string;
let customSessionDir: string;
let sessionFile: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function realContext(sessionId: string) {
  return {
    cwd: workspace,
    hasUI: false,
    ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => customSessionDir,
      getSessionFile: () => sessionFile,
      getEntries: () => [],
    },
    modelRegistry: { find: () => undefined },
    model: { provider: "test-provider", id: "test-model" },
    isIdle: () => true,
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: Record<string, unknown>,
): Promise<string> {
  const tool = mockPi.tools.get(name);
  expect(tool, `tool ${name} should be registered`).toBeDefined();
  const result = await tool.execute(
    `call-${name}`,
    args,
    new AbortController().signal,
    () => {},
    ctx,
  );
  return (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-session-dir-entry-")));
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ROLE_YAML, "utf-8");

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  customSessionDir = join(workspace, "rpc-session-dir");
  mkdirSync(customSessionDir, { recursive: true });
  const manager = SessionManager.create(workspace, customSessionDir, {
    id: "rpc-custom-session",
  });
  manager.appendMessage({
    role: "user",
    content: "hello from custom session directory",
    timestamp: 100,
  } as unknown as Parameters<typeof manager.appendMessage>[0]);
  const file = manager.getSessionFile();
  if (!file) throw new Error("fixture: host did not create a session file");
  sessionFile = file;

  mockPi = createMockPi();
  await initExtension(mockPi.pi);
  for (const handler of mockPi.handlers.get("session_start") ?? []) {
    await handler(
      { type: "session_start", reason: "startup" },
      realContext("rpc-custom-session"),
    );
  }
});

afterAll(async () => {
  try {
    for (const handler of mockPi?.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown.
  }
  roleFunctionsMap.delete("engineer");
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

describe("Pi entry — dynamic session directory", () => {
  it("lists, reads and forks sessions from ctx.sessionManager.getSessionDir() with no pi.ctx", async () => {
    const ctx = realContext("rpc-custom-session");
    const listed = await callTool("session_list", {}, ctx);
    expect(listed).toContain("rpc-custom-session");

    const read = await callTool("session_read", { session_id: "rpc-custom-session" }, ctx);
    expect(read).toContain("hello from custom session directory");

    const forked = await callTool("session_fork", { session_id: "rpc-custom-session" }, ctx);
    expect(forked).toContain("Session Forked Successfully");
  });
});
