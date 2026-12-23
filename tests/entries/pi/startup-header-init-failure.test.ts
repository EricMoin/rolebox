/**
 * Pi entry — an initialization failure before completion must leave Pi's
 * built-in startup header untouched (the header wiring is registered last).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";

const ALPHA_YAML = `\
name: Alpha
description: Init failure role
prompt: |
  You are Alpha.
`;

let workspace: string;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

beforeAll(() => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-header-init-failure-")));
  const roleDir = join(workspace, "rolebox", "alpha");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ALPHA_YAML, "utf-8");
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);
});

afterAll(() => {
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  if (originalEngineRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY;
  else process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
  if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
  else process.env.ROLEBOX_DATA_DIR = originalDataDir;
  if (originalActiveAgent === undefined) delete process.env.ROLEBOX_ACTIVE_AGENT;
  else process.env.ROLEBOX_ACTIVE_AGENT = originalActiveAgent;
  process.chdir(originalCwd);
  try { rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch { /* Windows may keep an unclosed directory handle briefly; the tree is outside the repository. */ }
});

describe("Pi entry — init failure header guard", () => {
  it("does not wire the header when extension initialization throws", async () => {
    const allHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const pi: any = {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        if (event === "resources_discover") {
          throw new Error("simulated init failure");
        }
        allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
      },
      registerTool: () => {},
      registerCommand: () => {},
      registerShortcut: () => {},
      appendEntry: () => {},
      setModel: async () => true,
      getAllTools: () => [],
      setActiveTools: () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      getSettings: () => ({ quietStartup: false }),
      ctx: { sessionDir: join(workspace, "sessions") },
    };

    await expect(initExtension(pi)).rejects.toThrow("simulated init failure");
    expect((allHandlers.get("session_start") ?? []).length).toBeGreaterThan(0);

    const setHeader = vi.fn();
    const ctx = {
      cwd: workspace,
      directory: workspace,
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
        setHeader,
      },
      sessionManager: {
        getSessionId: () => "init-failure-session",
        getEntries: () => [],
      },
    };
    for (const handler of allHandlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }

    expect(setHeader).not.toHaveBeenCalled();
  });
});
