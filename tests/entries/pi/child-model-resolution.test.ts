/**
 * Pi entry child-model resolution with host state arriving only through
 * session_start/model_select (no pi.ctx) and re-registration of agent configs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { PiProcessSessionAdapter } from "../../../src/platform/adapters/pi/session/process-session.ts";
import type { PiProcessAgentConfig } from "../../../src/platform/adapters/pi/session/process-session-types.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

const ROLE_YAMLS: Array<[string, string]> = [
  [
    "unresolvable-role",
    [
      "name: Unresolvable",
      "description: Role with an absent model",
      "prompt: You are unresolvable.",
      "model: missing-provider/absent-model",
      "subagents:",
      "  - name: Child",
      "    description: Inherits the role model",
      "    prompt: You are a child.",
      "",
    ].join("\n"),
  ],
  [
    "resolvable-role",
    [
      "name: Resolvable",
      "description: Role with a resolvable model",
      "prompt: You are resolvable.",
      "model: host-provider/resolvable-model",
      "",
    ].join("\n"),
  ],
  [
    "bare-role",
    [
      "name: Bare",
      "description: Role with a bare model id",
      "prompt: You are bare.",
      "model: bare-model",
      "",
    ].join("\n"),
  ],
];

interface MockPi {
  pi: any;
  handlers: Map<string, Array<(...args: any[]) => any>>;
}

function createMockPi(options: { settings?: unknown } = {}): MockPi {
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
    ...(options.settings === undefined ? {} : { getSettings: () => options.settings }),
  };
  return { pi, handlers };
}

interface Fixture {
  workspace: string;
  restore(): Promise<void>;
}

async function bootFixture(options: { settings?: unknown }): Promise<{
  fixture: Fixture;
  mockPi: MockPi;
  configs: Map<string, PiProcessAgentConfig>;
}> {
  const originalCwd = process.cwd();
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  const originalDataDir = process.env.ROLEBOX_DATA_DIR;
  const originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-child-model-")));
  for (const [roleId, yaml] of ROLE_YAMLS) {
    const roleDir = join(workspace, "rolebox", roleId);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
  }
  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  const configs = new Map<string, PiProcessAgentConfig>();
  const originalRegister = PiProcessSessionAdapter.prototype.registerAgentConfig;
  const registerSpy = vi
    .spyOn(PiProcessSessionAdapter.prototype, "registerAgentConfig")
    .mockImplementation(function (
      this: PiProcessSessionAdapter,
      agentId: string,
      config: PiProcessAgentConfig,
    ) {
      configs.set(agentId, config);
      return originalRegister.call(this, agentId, config);
    });

  const mockPi = createMockPi(options);
  await initExtension(mockPi.pi);

  return {
    fixture: {
      workspace,
      restore: async () => {
        try {
          for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
            await handler({ type: "session_shutdown" }, {});
          }
        } catch {
          // Best-effort teardown.
        }
        registerSpy.mockRestore();
        for (const [roleId] of ROLE_YAMLS) roleFunctionsMap.delete(roleId);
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
    },
    mockPi,
    configs,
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

function realContext(
  workspace: string,
  sessionId: string,
  modelRegistry: { find(provider: string, id: string): unknown },
  model?: unknown,
) {
  return {
    cwd: workspace,
    hasUI: false,
    ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionDir: () => join(workspace, "sessions"),
      getEntries: () => [],
    },
    modelRegistry,
    ...(model === undefined ? {} : { model }),
    isIdle: () => true,
  };
}

describe("Pi entry — child model resolution", () => {
  it("re-registers configs on session_start/model_select with host-provider/id fallbacks", async () => {
    const settings = undefined;
    const booted = await bootFixture({ settings });
    restoreFixture = booted.fixture.restore;
    const { workspace } = booted.fixture;
    const registry = {
      find: (provider: string, id: string) =>
        provider === "host-provider" &&
        (id === "resolvable-model" || id === "bare-model" || id === "host-model")
          ? { provider, id }
          : undefined,
    };
    const ctx = realContext(workspace, "model-session", registry, {
      provider: "host-provider",
      id: "host-model",
    });
    for (const handler of booted.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }

    expect(booted.configs.get("unresolvable-role")?.model).toBe("host-provider/host-model");
    const childId = [...booted.configs.keys()].find((id) => id.startsWith("unresolvable-role--"));
    expect(childId).toBeDefined();
    expect(booted.configs.get(childId!)?.model).toBe("host-provider/host-model");
    expect(booted.configs.get("resolvable-role")?.model).toBe("host-provider/resolvable-model");
    expect(booted.configs.get("bare-role")?.model).toBe("host-provider/bare-model");
    for (const config of booted.configs.values()) {
      expect(config.model).not.toBe("host-model");
      expect(config.model).not.toBe("missing-provider/absent-model");
    }

    for (const handler of booted.mockPi.handlers.get("model_select") ?? []) {
      await handler(
        { type: "model_select", model: { provider: "new-provider", id: "new-model" } },
        ctx,
      );
    }
    expect(booted.configs.get("unresolvable-role")?.model).toBe("new-provider/new-model");
    expect(booted.configs.get("resolvable-role")?.model).toBe("host-provider/resolvable-model");
  });

  it("uses pi.getSettings() defaultProvider/defaultModel when session_start carries no host model", async () => {
    const booted = await bootFixture({
      settings: { defaultProvider: "settings-provider", defaultModel: "settings-model" },
    });
    restoreFixture = booted.fixture.restore;
    const { workspace } = booted.fixture;
    const registry = { find: () => undefined };
    const ctx = realContext(workspace, "settings-session", registry);
    for (const handler of booted.mockPi.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }
    expect(booted.configs.get("unresolvable-role")?.model).toBe(
      "settings-provider/settings-model",
    );
  });
});
