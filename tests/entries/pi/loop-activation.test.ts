/**
 * Pi entry `|loop|` activation wiring test.
 *
 * Boots the real Pi extension with a hermetic fixture role, invokes the
 * registered `message_start` handlers with a `|loop:2,fresh| ...` user message,
 * and observes the loop through the registered `loop_status` tool and the
 * persisted loop state written on shutdown. This exercises the entry's
 * `hookPipeline.state.activeLoopManager = loopCoordinator` wiring: without it
 * chat-message activation reports "Loop manager is not available" and no loop
 * is registered. Host process spawning is stubbed so the test stays hermetic.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { PiProcessSessionAdapter } from "../../../src/platform/adapters/pi/session/process-session.ts";
import { functionRuntime } from "../../../src/function/runtime-state.ts";
import { functionSessionState } from "../../../src/function/session-state.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { shortHash } from "../../../src/utils/state-paths.ts";

const SESSION_ID = "sess-entry-loop-activation";

interface MockPi {
  pi: any;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  tools: Map<string, any>;
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
}

function createMockPi(sessionDir: string): MockPi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: (toolDef: any) => {
      tools.set(toolDef.name, toolDef);
    },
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
  return { pi, handlers, tools, commands };
}

let workspace: string;
let piDir: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;
let shutdownDone = false;

function sessionCtx(sessionID: string) {
  return { sessionManager: { getSessionId: () => sessionID } };
}

async function readLoopStatus(): Promise<string> {
  const tool = mockPi.tools.get("loop_status");
  expect(tool).toBeDefined();
  const result = await tool.execute(
    "call-loop-status",
    { session_id: SESSION_ID },
    new AbortController().signal,
    () => {},
    sessionCtx(SESSION_ID),
  );
  return result.content[0].text as string;
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-loop-entry-")));
  piDir = join(workspace, "pi-agent");
  mkdirSync(piDir, { recursive: true });
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(
    join(roleDir, "role.yaml"),
    "name: Engineer\ndescription: Test role\nprompt: You are a test engineer.\n",
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  // Child-process mode is keyed by ROLEBOX_ACTIVE_AGENT; the parent session
  // activates its role through `/role` instead.
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));

  // The loop round's background dispatch must not spawn a real Pi CLI process.
  // Mirror the real create() side effect of registering an inert session record
  // so the notification client delegates the worker prompt to the managed adapter
  // instead of treating it as an external interactive-session prompt.
  vi.spyOn(PiProcessSessionAdapter.prototype, "create").mockImplementation(
    async function (this: PiProcessSessionAdapter, options) {
      const id = "worker-session-loop-test";
      this.restoreSession(id);
      return {
        id,
        directory: options.directory,
        parentID: options.parentID,
        summary: { additions: 0, deletions: 0, files: 0 },
        title: "Loop worker",
        version: "1.0",
        time: { created: Date.now(), updated: Date.now() },
      };
    },
  );
  vi.spyOn(PiProcessSessionAdapter.prototype, "prompt").mockResolvedValue({
    id: "worker-session-loop-test",
  });
  vi.spyOn(PiProcessSessionAdapter.prototype, "abort").mockResolvedValue(true);

  await initExtension(mockPi.pi);
});

afterAll(async () => {
  if (!shutdownDone) {
    try {
      for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown" }, sessionCtx(SESSION_ID));
      }
    } catch {
      // Teardown is best-effort after a failing assertion.
    }
  }
  vi.restoreAllMocks();
  functionRuntime.resetAll();
  functionSessionState.clear(SESSION_ID);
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

describe("Pi entry |loop| activation", () => {
  it("registers a loop through the entry-wired activeLoopManager and cleans it up on shutdown", async () => {
    const ctx = sessionCtx(SESSION_ID);
    const switchRole = mockPi.commands.get("role");
    expect(switchRole).toBeFunction();
    await switchRole!("engineer", ctx);

    const event = {
      type: "message_start",
      message: {
        role: "user",
        content: "|loop:2,fresh| refine the parser",
        timestamp: Date.now(),
      },
    };
    for (const handler of mockPi.handlers.get("message_start") ?? []) {
      await handler(event, ctx);
    }

    // The loop is registered synchronously during the message_start handler;
    // wait for the kickoff microtask to reach the awaiting-worker phase.
    await vi.waitFor(async () => {
      const status = await readLoopStatus();
      expect(status).toContain("## Loop Status");
      expect(status).toContain(`| Origin Session | \`${SESSION_ID}\` |`);
      expect(status).toContain("| Agent | engineer |");
      expect(status).toContain("| Mode | fresh |");
      expect(status).toContain("| Round | 1/2 |");
      expect(status).toContain("| Phase | awaiting_worker |");
    });
    expect(functionSessionState.getActive(SESSION_ID).has("loop")).toBe(true);

    for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, ctx);
    }
    shutdownDone = true;

    // Shutdown persisted the loop state in the workspace-scoped store.
    const loopStateFile = join(workspace, ".rolebox", "state", `loops-${shortHash(workspace)}.json`);
    const persisted = JSON.parse(readFileSync(loopStateFile, "utf-8")) as {
      loops: Array<{ id: string; state: { originSessionId: string; agent: string; mode: string; total: number; basePrompt: string } }>;
    };
    const entry = persisted.loops.find((loop) => loop.id === SESSION_ID);
    expect(entry).toBeDefined();
    expect(entry?.state).toMatchObject({
      originSessionId: SESSION_ID,
      agent: "engineer",
      mode: "fresh",
      total: 2,
      basePrompt: "refine the parser",
    });

    // The disposed coordinator no longer serves the loop.
    expect(await readLoopStatus()).toContain(`No loop found for session: ${SESSION_ID}`);
  });
});
