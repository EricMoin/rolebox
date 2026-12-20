/**
 * Pi entry graph boot recovery is deferred to the first top-level
 * session_start, skipped in child processes, and filtered to Pi-owned sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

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

function emptyRecoveryReport() {
  return {
    started: [],
    resumed: [],
    refused: [],
    effectRefusals: [],
    divergences: [],
    completed: [],
    awaitingCompletion: [],
    controlled: [],
    stopped: [],
    failedAttempts: [],
    unconfirmedExecutions: [],
    cancellations: [],
    cancelBlocked: [],
    expiredApprovals: [],
    reexecuted: [],
  };
}

interface Fixture {
  workspace: string;
  sessionDir: string;
  mockPi: MockPi;
  restore(): Promise<void>;
}

async function boot(options: { child?: boolean } = {}): Promise<Fixture> {
  const originalCwd = process.cwd();
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  const originalDataDir = process.env.ROLEBOX_DATA_DIR;
  const originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-graph-recovery-")));
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ROLE_YAML, "utf-8");
  const sessionDir = join(workspace, "custom-sessions");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "2026-01-01T00-00-00-000Z_header-session.jsonl"),
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "header-session",
      timestamp: "2026-01-01T00:00:00Z",
      cwd: workspace,
    })}\n`,
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  delete process.env.ROLEBOX_ENGINE_RECOVERY;
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  if (options.child) process.env.ROLEBOX_ACTIVE_AGENT = "engineer";
  else delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  const mockPi = createMockPi();
  await initExtension(mockPi.pi);

  return {
    workspace,
    sessionDir,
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

function sessionCtx(fixture: Fixture, sessionId: string) {
  return {
    cwd: fixture.workspace,
    hasUI: false,
    ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => fixture.sessionDir,
      getEntries: () => [],
    },
    modelRegistry: { find: () => undefined },
    model: { provider: "test-provider", id: "test-model" },
    isIdle: () => true,
  };
}

describe("Pi entry — deferred Pi-owned graph recovery", () => {
  it("does no recovery during init, then recovers once on session_start scoped to Pi-owned sessions", async () => {
    const recoverSpy = vi
      .spyOn(OutcomeHost.prototype, "recoverDeclaredGraphs")
      .mockResolvedValue(emptyRecoveryReport() as never);
    vi.spyOn(OutcomeHost.prototype, "retainAwaitingCompletions").mockResolvedValue({
      watched: [],
      settled: [],
      unwatched: [],
    } as never);
    const fixture = await boot();
    restoreFixture = fixture.restore;
    expect(recoverSpy).not.toHaveBeenCalled();

    const ctx = sessionCtx(fixture, "pi-current-session");
    for (const handler of fixture.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    expect(recoverSpy).toHaveBeenCalledTimes(1);
    const options = recoverSpy.mock.calls[0]?.[0];
    expect(options?.sessionIds).toBeDefined();
    expect(options!.sessionIds!.has("pi-current-session")).toBe(true);
    expect(options!.sessionIds!.has("header-session")).toBe(true);
    expect(options!.sessionIds!.has("foreign-dsh-session")).toBe(false);

    for (const handler of fixture.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "resume" }, ctx);
    }
    expect(recoverSpy).toHaveBeenCalledTimes(1);
  });

  it("skips graph recovery entirely in child processes", async () => {
    const recoverSpy = vi
      .spyOn(OutcomeHost.prototype, "recoverDeclaredGraphs")
      .mockResolvedValue(emptyRecoveryReport() as never);
    const fixture = await boot({ child: true });
    restoreFixture = fixture.restore;
    const ctx = sessionCtx(fixture, "child-session");
    for (const handler of fixture.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    expect(recoverSpy).not.toHaveBeenCalled();
  });
});
