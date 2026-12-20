/**
 * Pi entry loop state scoping: top-level uses the workspace store and
 * resubscribes only the current session; child processes skip workspace loop
 * state entirely and use an isolated store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { LoopCoordinator } from "../../../src/loop/coordinator.ts";
import { LoopStore } from "../../../src/loop/loop-store.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { shortHash } from "../../../src/utils/state-paths.ts";

const ROLE_YAML = `name: Engineer\ndescription: Test role\nprompt: You are a test engineer.\n`;

interface MockPi {
  pi: any;
  handlers: Map<string, Array<(...args: any[]) => any>>;
}

function createMockPi(): MockPi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
  };
  return { pi, handlers };
}

interface Fixture {
  workspace: string;
  mockPi: MockPi;
  restore(): Promise<void>;
}

async function boot(options: { child?: boolean; loopsJson?: string } = {}): Promise<Fixture> {
  const originalCwd = process.cwd();
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  const originalDataDir = process.env.ROLEBOX_DATA_DIR;
  const originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-loop-scope-")));
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ROLE_YAML, "utf-8");
  if (options.loopsJson !== undefined) {
    const stateDir = join(workspace, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, `loops-${shortHash(workspace)}.json`),
      options.loopsJson,
      "utf-8",
    );
  }

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  if (options.child) process.env.ROLEBOX_ACTIVE_AGENT = "engineer";
  else delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  const mockPi = createMockPi();
  await initExtension(mockPi.pi);

  return {
    workspace,
    mockPi,
    restore: async () => {
      try {
        for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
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
    },
  };
}

let restoreFixture: (() => Promise<void>) | undefined;
beforeEach(() => {
  restoreFixture = undefined;
});
afterEach(async () => {
  await restoreFixture?.();
  restoreFixture = undefined;
  vi.restoreAllMocks();
});

function sessionCtx(workspace: string, sessionId: string) {
  return {
    cwd: workspace,
    hasUI: false,
    ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => join(workspace, "sessions"),
      getEntries: () => [],
    },
    modelRegistry: { find: () => undefined },
    model: { provider: "test-provider", id: "test-model" },
    isIdle: () => true,
  };
}

describe("Pi entry — loop state scoping", () => {
  it("does not eagerly resubscribe at boot and filters resubscribe by session on session_start/agent_settled", async () => {
    const resubscribeSpy = vi
      .spyOn(LoopCoordinator.prototype, "reSubscribeListeners")
      .mockResolvedValue(undefined);
    const fixture = await boot();
    restoreFixture = fixture.restore;
    expect(resubscribeSpy).not.toHaveBeenCalled();

    const ctx = sessionCtx(fixture.workspace, "session-current");
    for (const handler of fixture.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    expect(resubscribeSpy).toHaveBeenCalledWith("session-current");

    resubscribeSpy.mockClear();
    for (const handler of fixture.mockPi.handlers.get("agent_settled") ?? []) {
      await handler({ type: "agent_settled" }, ctx);
    }
    expect(resubscribeSpy).toHaveBeenCalledWith("session-current");
    expect(resubscribeSpy).not.toHaveBeenCalledWith();
  });

  it("does not load or mutate workspace loop state in child mode", async () => {
    const loopsJson = JSON.stringify({ version: 3, loops: [] });
    const loadSpy = vi.spyOn(LoopStore.prototype, "load");
    const fixture = await boot({ child: true, loopsJson });
    restoreFixture = fixture.restore;
    const loopFile = join(
      fixture.workspace,
      ".rolebox",
      "state",
      `loops-${shortHash(fixture.workspace)}.json`,
    );
    const before = readFileSync(loopFile, "utf-8");
    const beforeMtime = statSync(loopFile).mtimeMs;
    expect(loadSpy).not.toHaveBeenCalled();

    const ctx = sessionCtx(fixture.workspace, "child-session");
    for (const handler of fixture.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    expect(loadSpy).not.toHaveBeenCalled();
    for (const handler of fixture.mockPi.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, ctx);
    }
    expect(readFileSync(loopFile, "utf-8")).toBe(before);
    expect(statSync(loopFile).mtimeMs).toBe(beforeMtime);
    // The isolated child store path exists independently of the workspace file.
    expect(existsSync(loopFile)).toBe(true);
  });
});
