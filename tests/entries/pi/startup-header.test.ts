/**
 * Pi entry — rolebox TUI startup header installation, reapplication, quiet
 * startup handling, non-TUI safety and preservation of existing Pi wiring.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import type { PiHeaderFactory } from "../../../src/platform/adapters/pi/extension-api.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";
import { displayWidth, stripAnsi } from "../../../src/utils/text-format.ts";
import { createMockPi, type MockPiFixture } from "../../helpers/pi-mocks.ts";

const ALPHA_YAML = `\
name: Alpha
description: Startup header role
prompt: |
  You are Alpha.
skills:
  - alpha-kit
`;

const TAGLINE = "Composable AI agent teams, defined in YAML.";
const HALF_BLOCK = /[\u2580\u2584\u2588]/;

interface HeaderCall {
  self: unknown;
  factory: unknown;
}

interface TuiCtxOptions {
  sessionID?: string;
  entries?: unknown[];
  mode?: unknown;
  hasMode?: boolean;
  includeUi?: boolean;
  includeSetHeader?: boolean;
}

function createTuiCtx(options: TuiCtxOptions = {}) {
  const headerCalls: HeaderCall[] = [];
  const statuses: Array<{ key: string; label: string }> = [];
  const notifications: Array<{ message: string; level?: string }> = [];
  const ui: Record<string, unknown> = {
    setStatus: (key: string, label: string) => statuses.push({ key, label }),
    notify: (message: string, level?: string) => notifications.push({ message, level }),
    select: async () => undefined,
  };
  if (options.includeSetHeader !== false) {
    ui.setHeader = function (this: unknown, factory: unknown) {
      headerCalls.push({ self: this, factory });
    };
  }
  const ctx: Record<string, unknown> = {
    cwd: workspace,
    directory: workspace,
    hasUI: true,
    sessionManager: {
      getSessionId: () => options.sessionID ?? "header-session",
      getEntries: () => options.entries ?? [],
    },
  };
  if (options.includeUi !== false) ctx.ui = ui;
  if (options.hasMode !== false) {
    ctx.mode = "mode" in options ? options.mode : "tui";
  }
  return { ctx, ui, headerCalls, statuses, notifications };
}

async function runSessionStart(
  event: Record<string, unknown>,
  ctx: unknown,
  fixture: MockPiFixture = mockPi,
): Promise<void> {
  for (const handler of fixture.allHandlers.get("session_start") ?? []) {
    await handler(event, ctx);
  }
}

let workspace: string;
let mockPi: MockPiFixture;
let quietStartup: unknown = false;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-startup-header-")));
  const roleDir = join(workspace, "rolebox", "alpha");
  mkdirSync(join(roleDir, "skills", "alpha-kit"), { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), ALPHA_YAML, "utf-8");
  writeFileSync(
    join(roleDir, "skills", "alpha-kit", "SKILL.md"),
    "---\ndescription: alpha skill\n---\nalpha instructions.\n",
    "utf-8",
  );
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "alpha" }),
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));
  Object.assign(mockPi.pi, { getSettings: () => ({ quietStartup }) });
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
  roleFunctionsMap.delete("alpha");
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

describe("Pi entry — TUI startup header", () => {
  it("installs a rolebox header on TUI session_start and preserves status/skill discovery", async () => {
    quietStartup = false;
    const tui = createTuiCtx({ sessionID: "header-success" });
    await runSessionStart({ type: "session_start", reason: "startup" }, tui.ctx);

    expect(tui.headerCalls).toHaveLength(1);
    expect(tui.headerCalls[0]!.self).toBe(tui.ui);
    const factory = tui.headerCalls[0]!.factory;
    expect(typeof factory).toBe("function");

    const component = (factory as PiHeaderFactory)(
      {},
      {
        fg: (_token, text) => text,
        bold: (text) => text,
        getColorMode: () => "truecolor",
      },
    );
    const lines = component.render(80);
    const plain = lines.map(stripAnsi).join("\n");
    expect(plain).toContain("rolebox");
    expect(plain).toContain(TAGLINE);
    expect(plain).toMatch(HALF_BLOCK);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
    expect(() => component.invalidate()).not.toThrow();

    // Existing Pi behaviors: footer role status and session-scoped skill discovery.
    expect(tui.statuses).toContainEqual({ key: "rolebox-role", label: "role: Alpha" });
    const discover = mockPi.allHandlers.get("resources_discover")?.[0];
    expect(discover).toBeFunction();
    const resources = await discover!(
      { type: "resources_discover", reason: "startup" },
      tui.ctx,
    );
    expect(resources.skillPaths).toContain(
      join(workspace, "rolebox", "alpha", "skills", "alpha-kit"),
    );
  });

  it("re-applies the header on every TUI session_start reason", async () => {
    quietStartup = false;
    const steps: Array<{
      event: Record<string, unknown>;
      sessionID: string;
    }> = [
      { event: { type: "session_start", reason: "startup" }, sessionID: "header-reapply" },
      { event: { type: "session_start", reason: "reload" }, sessionID: "header-reapply" },
      { event: { type: "session_start", reason: "new" }, sessionID: "header-reapply-new" },
      { event: { type: "session_start", reason: "resume" }, sessionID: "header-reapply-resume" },
      {
        event: { type: "session_start", reason: "fork", previousSessionEntries: [] },
        sessionID: "header-reapply-fork",
      },
    ];
    for (const step of steps) {
      const tui = createTuiCtx({ sessionID: step.sessionID });
      await runSessionStart(step.event, tui.ctx);
      expect(tui.headerCalls).toHaveLength(1);
      expect(typeof tui.headerCalls[0]!.factory).toBe("function");
    }
  });

  it("suppresses the header for quietStartup true and re-reads settings each session_start", async () => {
    const steps: Array<{
      quiet: unknown;
      reason: string;
      expected: number;
    }> = [
      { quiet: true, reason: "startup", expected: 0 },
      { quiet: "header", reason: "reload", expected: 1 },
      { quiet: false, reason: "new", expected: 1 },
      { quiet: true, reason: "resume", expected: 0 },
    ];
    for (const step of steps) {
      quietStartup = step.quiet;
      const tui = createTuiCtx({ sessionID: "header-quiet" });
      await runSessionStart({ type: "session_start", reason: step.reason }, tui.ctx);
      expect(tui.headerCalls).toHaveLength(step.expected);
    }
  });

  it("leaves the built-in header untouched outside TUI or when mode/ui/setHeader is missing", async () => {
    quietStartup = false;

    for (const mode of ["rpc", "json", "print"]) {
      const tui = createTuiCtx({ sessionID: `header-non-tui-${mode}`, mode });
      await expect(
        runSessionStart({ type: "session_start", reason: "startup" }, tui.ctx),
      ).resolves.toBeUndefined();
      expect(tui.headerCalls).toHaveLength(0);
    }

    const explicitUndefinedMode = createTuiCtx({
      sessionID: "header-mode-undefined",
      mode: undefined,
    });
    await runSessionStart(
      { type: "session_start", reason: "startup" },
      explicitUndefinedMode.ctx,
    );
    expect(explicitUndefinedMode.headerCalls).toHaveLength(0);

    const missingMode = createTuiCtx({
      sessionID: "header-mode-missing",
      hasMode: false,
    });
    await runSessionStart({ type: "session_start", reason: "startup" }, missingMode.ctx);
    expect(missingMode.headerCalls).toHaveLength(0);

    const missingSetHeader = createTuiCtx({
      sessionID: "header-set-header-missing",
      includeSetHeader: false,
    });
    await expect(
      runSessionStart({ type: "session_start", reason: "startup" }, missingSetHeader.ctx),
    ).resolves.toBeUndefined();
    expect(missingSetHeader.headerCalls).toHaveLength(0);

    const missingUi = createTuiCtx({
      sessionID: "header-ui-missing",
      includeUi: false,
    });
    await expect(
      runSessionStart({ type: "session_start", reason: "startup" }, missingUi.ctx),
    ).resolves.toBeUndefined();
    expect(missingUi.headerCalls).toHaveLength(0);

    const malformedSetHeader = createTuiCtx({
      sessionID: "header-set-header-bad",
      includeSetHeader: false,
    });
    malformedSetHeader.ui.setHeader = "not-a-function";
    await expect(
      runSessionStart({ type: "session_start", reason: "startup" }, malformedSetHeader.ctx),
    ).resolves.toBeUndefined();
    expect(malformedSetHeader.headerCalls).toHaveLength(0);
  });
});
