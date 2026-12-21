/**
 * Pi entry — child-process mode keeps the parent-side TUI header wiring off.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { createMockPi, type MockPiFixture } from "../../helpers/pi-mocks.ts";

const RESTRICTED_YAML = `\
name: Restricted
description: Seeded child role
prompt: |
  You are restricted.
`;

let workspace: string;
let mockPi: MockPiFixture;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;
let originalTeamMember: string | undefined;

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;
  originalTeamMember = process.env.ROLEBOX_TEAM_MEMBER;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-header-child-")));
  const roleDir = join(workspace, "rolebox", "restricted");
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), RESTRICTED_YAML, "utf-8");
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.env.ROLEBOX_ACTIVE_AGENT = "restricted";
  delete process.env.ROLEBOX_TEAM_MEMBER;
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));
  Object.assign(mockPi.pi, { getSettings: () => ({ quietStartup: false }) });
  await initExtension(mockPi.pi as never);
});

afterAll(async () => {
  try {
    for (const handler of mockPi.allHandlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "quit" }, {});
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
  if (originalTeamMember === undefined) delete process.env.ROLEBOX_TEAM_MEMBER;
  else process.env.ROLEBOX_TEAM_MEMBER = originalTeamMember;
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Pi entry — child-process header guard", () => {
  it("does not wire the TUI header or parent role commands in child-process mode", async () => {
    expect(mockPi.registeredCommands.map((command) => command.name)).not.toContain("role");
    expect(mockPi.registeredCommands.map((command) => command.name)).not.toContain(
      "rolebox-reload",
    );

    let headerCalls = 0;
    const ctx = {
      cwd: workspace,
      directory: workspace,
      hasUI: true,
      mode: "tui",
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
        setHeader: () => {
          headerCalls++;
        },
      },
      sessionManager: {
        getSessionId: () => "child-header-session",
        getEntries: () => [],
      },
    };

    for (const handler of mockPi.allHandlers.get("session_start") ?? []) {
      await handler({ type: "session_start", reason: "startup" }, ctx);
    }

    expect(headerCalls).toBe(0);
  });
});
