/**
 * Linux Xvfb virtual display session planning, -displayfd readiness, safe
 * child process error handling (no unhandled error crashes), platform guards,
 * and session-scoped computer_status reporting.
 */

import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComputerTools } from "../../src/computer/tools.ts";
import { ComputerVirtualSessionManager } from "../../src/computer/virtual/manager.ts";
import { XvfbSession } from "../../src/computer/virtual/xvfb-session.ts";
import { setPlatformForTest } from "../../src/platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../../src/platform/types.ts";

const tempDirs: string[] = [];
const managers: ComputerVirtualSessionManager[] = [];

function makeWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-xvfb-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeContext(worktree: string, sessionID = "session-xvfb"): CanonicalToolContext {
  return {
    sessionID,
    messageID: "message-xvfb",
    agent: "agent-xvfb",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function structured(result: ToolResult): Exclude<ToolResult, string> {
  if (typeof result === "string") throw new Error(`expected structured result, got: ${result}`);
  return result;
}

afterEach(() => {
  while (managers.length > 0) managers.pop()!.stopAll();
  setPlatformForTest(undefined);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("computer_virtual Xvfb session planning, lifecycle and status", () => {
  it("refuses kind=xvfb on non-Linux hosts and recommends kind=vnc", async () => {
    setPlatformForTest("darwin");
    const tools = createComputerTools();
    const res = structured(await tools.computer_virtual!.execute(
      { action: "start", kind: "xvfb" },
      makeContext(makeWorktree()),
    ));
    expect(res.output).toContain("Error:");
    expect(res.output).toContain('kind="vnc"');
  });

  it("builds a clean -displayfd dry-run start plan for Xvfb on Linux without starting a process", async () => {
    setPlatformForTest("linux");
    const tools = createComputerTools();
    const res = structured(await tools.computer_virtual!.execute(
      { action: "start", kind: "xvfb", width: 1440, height: 900, depth: 24, wm: false, dry_run: true },
      makeContext(makeWorktree()),
    ));
    expect(JSON.parse(res.output)).toMatchObject({
      action: "start",
      kind: "xvfb",
      command: ["Xvfb", "-displayfd", "3", "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
      wm: false,
    });
    expect(res.metadata).toMatchObject({ dry_run: true, driver: "xvfb" });
  });

  it.skipIf(process.platform === "win32")("starts via -displayfd and rejects missing launch executables without crashing the process", async () => {
    const dir = makeWorktree();
    const fakeXvfb = join(dir, "fake-xvfb");
    writeFileSync(
      fakeXvfb,
      `#!/bin/sh\nprintf '142\\n' >&3\nwhile true; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    chmodSync(fakeXvfb, 0o755);

    const session = await XvfbSession.start({
      width: 1024,
      height: 768,
      depth: 24,
      startWm: false,
      xvfbBinary: fakeXvfb,
      timeoutMs: 5000,
    });
    try {
      expect(session.display).toBe(":142");
      expect(session.isOpen).toBe(true);
      const env = session.env({ WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", PATH: "/usr/bin:/bin" });
      expect(env.DISPLAY).toBe(":142");
      expect(env.XDG_SESSION_TYPE).toBe("x11");
      expect(env.WAYLAND_DISPLAY).toBeUndefined();

      // Launching a nonexistent binary MUST reject cleanly rather than throwing an unhandled 'error' event!
      await expect(session.launch("rolebox-nonexistent-binary-987654", [], dir)).rejects.toThrow("Could not launch");
    } finally {
      session.close();
    }
  });

  it("omits fabricated default_delivery in dry_run status and scopes virtual active_count per session", async () => {
    setPlatformForTest("darwin");
    const manager = new ComputerVirtualSessionManager();
    managers.push(manager);
    const tools = createComputerTools({ virtualSessions: manager });
    const status = structured(await tools.computer_status!.execute({ dry_run: true }, makeContext(makeWorktree())));
    const report = JSON.parse(status.output);
    expect(report).not.toHaveProperty("default_delivery");
    expect(report.background_delivery.click.supported).toBe(true);
    expect(report.background_delivery.drag.supported).toBe(false);
    expect(report.virtual_sessions.active_count).toBe(0);
    expect(report.virtual_sessions.backends.vnc).toEqual({ supported_platform: true, available: true });
    expect(report.virtual_sessions.backends.xvfb.supported_platform).toBe(false);
  });
});
