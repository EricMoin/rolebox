/**
 * Pi entry — `/rolebox-reload` command behavior.
 *
 * Boots the real entry on a top-level mock host, invokes the registered
 * command with mock ExtensionCommandContext values, and verifies: the command
 * uses the host's command-context `reload()` when present; a host without
 * `reload()` still degrades gracefully with a user-visible error notification;
 * a rejected `reload()` is reported without throwing into Pi; and the command
 * is not registered in child processes (covered by the child tests).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension, { getPiNotificationManager } from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

const ROLE_YAML = `\
name: Engineer
description: Test role
prompt: |
  You are a test engineer.
`;

interface CommandRecord {
  description?: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
}

interface MockPi {
  pi: any;
  handlers: Map<string, Array<(...args: any[]) => any>>;
  commands: Map<string, CommandRecord>;
  fallbackNotify: ReturnType<typeof vi.fn>;
}

function createMockPi(sessionDir: string): MockPi {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, CommandRecord>();
  const fallbackNotify = vi.fn();
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: (name: string, options: CommandRecord) => {
      commands.set(name, options);
    },
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: {
      sessionDir,
      hasUI: true,
      ui: { notify: fallbackNotify },
    },
  };
  return { pi, handlers, commands, fallbackNotify };
}

let workspace: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function commandContext(
  options: { reload?: () => Promise<void> | void; notify?: ReturnType<typeof vi.fn> } = {},
) {
  const notify = options.notify ?? vi.fn();
  return {
    ctx: {
      cwd: workspace,
      hasUI: true,
      ui: { notify },
      sessionManager: {
        getSessionId: () => "reload-session",
        getEntries: () => [],
      },
      ...(options.reload === undefined ? {} : { reload: options.reload }),
    },
    notify,
  };
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-reload-command-")));
  const roleDir = join(workspace, "rolebox", "engineer");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ROLE_YAML, "utf-8");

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
    for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown after a failing assertion.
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

describe("Pi entry — /rolebox-reload command", () => {
  it("registers the top-level command with a description and handler", () => {
    const command = mockPi.commands.get("rolebox-reload");
    expect(command).toBeDefined();
    expect(command?.description).toContain("Reload Pi");
    expect(command?.handler).toBeFunction();
  });

  it("invokes the host command-context reload() and returns", async () => {
    let thisValue: unknown;
    const reload = vi.fn(async function (this: unknown) {
      thisValue = this;
      return undefined;
    });
    const { ctx, notify } = commandContext({ reload });
    const command = mockPi.commands.get("rolebox-reload")!;
    await command.handler("", ctx);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(thisValue).toBe(ctx);
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("unavailable"), "error");
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("failed"), "error");
  });

  it("reports an unavailable reload through ui.notify(error) without throwing", async () => {
    const { ctx, notify } = commandContext();
    const command = mockPi.commands.get("rolebox-reload")!;
    await expect(command.handler("", ctx)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    const [message, level] = notify.mock.calls[0]!;
    expect(level).toBe("error");
    expect(message).toContain("unavailable");
    expect(message).toContain("does not provide command-context reload()");
    expect(message).toContain("/reload");
  });

  it("falls back to the attached extension context's ui.notify when the command context has no ui", async () => {
    const command = mockPi.commands.get("rolebox-reload")!;
    await command.handler("", { cwd: workspace, ui: undefined });
    // The fallback notification is only used when the command context has no UI;
    // here the attached pi.ctx carries mockPi.fallbackNotify, not a fresh spy.
    expect(mockPi.fallbackNotify).toHaveBeenCalledWith(
      expect.stringContaining("unavailable"),
      "error",
    );
  });

  it("reports a rejected reload as a user-visible error without throwing", async () => {
    const reload = vi.fn(async () => {
      throw new Error("Wait for the current response to finish before reloading.");
    });
    const { ctx, notify } = commandContext({ reload });
    const command = mockPi.commands.get("rolebox-reload")!;
    await expect(command.handler("", ctx)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    const [message, level] = notify.mock.calls[0]!;
    expect(level).toBe("error");
    expect(message).toContain("rolebox-reload failed");
    expect(message).toContain("Wait for the current response to finish before reloading.");
    expect(message).toContain("/reload");
  });

  it("shuts down rolebox state on session_shutdown so a reload starts clean", async () => {
    expect(getPiNotificationManager()).toBeDefined();
    for (const handler of mockPi.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "reload" }, commandContext().ctx);
    }
    expect(getPiNotificationManager()).toBeUndefined();
  });
});
