/**
 * Sidebar state/renderer regressions for the Logs controls.
 *
 * These mount the REAL sidebar renderer and drive the same TuiPanelHub actions
 * the keymap layer calls, then read a captured frame: the tab-line level suffix
 * must follow level actions just like the Logs header, and the channel cycle
 * must walk every channel observed in the view even though selecting one resets
 * the buffer to that channel only.
 */

import { describe, it, expect, afterEach, beforeEach, beforeAll } from "vitest";
import { RGBA } from "@opentui/core";
import { testRender } from "@opentui/solid";
import type { TestRendererSetup } from "@opentui/core/testing";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFileSink } from "../../src/log/sinks/file.ts";
import type { LogRecord } from "../../src/log/types.ts";
import { SIDEBAR_WIDTH } from "../../src/tui/layout.ts";
import { createTuiPanelHub, type TuiPanelHub } from "../../src/tui/controller.ts";
import type { ThemeColors } from "../../src/tui/helpers.ts";

type StateModule = typeof import("../../src/tui/state.tsx");

let state: StateModule;
let setup: TestRendererSetup | undefined;
let hub: TuiPanelHub | undefined;
let rootDir: string;
let workspaceDir: string;
let logDir: string;
let env: Record<string, string | undefined>;

const c: ThemeColors = {
  info: RGBA.fromValues(80 / 255, 160 / 255, 255 / 255, 1),
  success: RGBA.fromValues(80 / 255, 200 / 255, 120 / 255, 1),
  warning: RGBA.fromValues(255 / 255, 200 / 255, 80 / 255, 1),
  error: RGBA.fromValues(255 / 255, 80 / 255, 80 / 255, 1),
  secondary: RGBA.fromValues(180 / 255, 180 / 255, 200 / 255, 1),
  textMuted: RGBA.fromValues(140 / 255, 140 / 255, 160 / 255, 1),
  text: RGBA.fromValues(220 / 255, 220 / 255, 230 / 255, 1),
  primary: RGBA.fromValues(255 / 255, 120 / 255, 200 / 255, 1),
  border: RGBA.fromValues(90 / 255, 90 / 255, 110 / 255, 1),
  borderSubtle: RGBA.fromValues(90 / 255, 90 / 255, 110 / 255, 1),
};

beforeAll(async () => {
  state = await import("../../src/tui/state.tsx");
});

beforeEach(() => {
  env = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("ROLEBOX_LOG")) {
      env[key] = process.env[key];
      delete process.env[key];
    }
  }
  rootDir = join(tmpdir(), `rolebox-tui-sidebar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  workspaceDir = join(rootDir, "workspace");
  logDir = join(rootDir, "logs");
  mkdirSync(join(workspaceDir, ".rolebox", "state"), { recursive: true });
  mkdirSync(logDir, { recursive: true });
  process.env.ROLEBOX_LOG_DIR = logDir;
});

afterEach(() => {
  if (setup) {
    (setup.renderer as unknown as { destroy?: () => void }).destroy?.();
    setup = undefined;
  }
  hub?.dispose();
  hub = undefined;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("ROLEBOX_LOG")) delete process.env[key];
  }
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (value !== undefined) process.env[key] = value;
  }
  rmSync(rootDir, { recursive: true, force: true });
});

function rec(time: number, channel: string, message: string): LogRecord {
  return {
    time,
    level: "info",
    channel,
    message,
    fields: {},
    scope: {},
    process: { pid: 4242, role: "host" },
  };
}

function writeRecords(records: readonly LogRecord[]): void {
  const sink = createFileSink({ dir: logDir });
  for (const record of records) sink(record);
  sink.close();
}

async function mountSidebar(): Promise<void> {
  hub = createTuiPanelHub();
  const renderSidebar = state.createSidebarRenderer(workspaceDir, hub);
  const ctx = { theme: { current: c } };
  setup = await testRender(
    () => renderSidebar(ctx as never, { session_id: "ses_sidebar_logs" }) as never,
    { width: SIDEBAR_WIDTH, height: 32 },
  );
  await setup.renderOnce();
}

async function capture(): Promise<{ frame: string; flat: string }> {
  if (setup === undefined) throw new Error("renderer not mounted");
  await setup.renderOnce();
  const frame = setup.captureCharFrame();
  const flat = frame
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");
  return { frame, flat };
}

describe("sidebar Logs controls", () => {
  it("keeps the tab-line level suffix in sync with the Logs header after level actions", async () => {
    writeRecords([rec(1_000, "alpha", "hello")]);
    await mountSidebar();
    hub?.toggleLogs();

    let view = await capture();
    expect(view.flat).toMatch(/view activity \u00b7 logs\s+live\s+info/);
    expect(view.flat).toContain("level info");

    hub?.levelLogs(1);
    view = await capture();
    expect(view.flat).toContain("level warn");
    expect(view.flat).toMatch(/view activity \u00b7 logs\s+live\s+warn/);
    expect(view.flat).not.toMatch(/view activity \u00b7 logs\s+live\s+info/);

    hub?.levelLogs(1);
    view = await capture();
    expect(view.flat).toContain("level error");
    expect(view.flat).toMatch(/view activity \u00b7 logs\s+live\s+error/);
  });

  it("cycles the channel filter through every channel observed in the view, then back to all", async () => {
    writeRecords([
      rec(1_000, "alpha", "from alpha"),
      rec(2_000, "beta", "from beta"),
      rec(3_000, "gamma", "from gamma"),
    ]);
    await mountSidebar();
    hub?.toggleLogs();

    let view = await capture();
    expect(view.flat).toContain("chan all");
    expect(view.flat).toContain("3/3 records");

    hub?.channelLogs();
    hub?.refresh();
    view = await capture();
    expect(view.flat).toContain("chan alpha +2");
    expect(view.flat).toContain("1/1 records");

    hub?.channelLogs();
    hub?.refresh();
    view = await capture();
    expect(view.flat).toContain("chan beta +2");
    expect(view.flat).toContain("1/1 records");

    hub?.channelLogs();
    hub?.refresh();
    view = await capture();
    expect(view.flat).toContain("chan gamma +2");
    expect(view.flat).toContain("1/1 records");

    hub?.channelLogs();
    hub?.refresh();
    view = await capture();
    expect(view.flat).toContain("chan all");
    expect(view.flat).toContain("3/3 records");
  });
});
