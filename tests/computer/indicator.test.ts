import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDarwinIndicatorCommand,
  buildDarwinIndicatorScript,
  buildLinuxIndicatorCloseCommands,
  buildLinuxIndicatorStartCommand,
  buildWindowsIndicatorCommand,
  buildWindowsIndicatorScript,
  CUA_INDICATOR_POLL_MS,
  CUA_INDICATOR_TITLE,
  CUA_INDICATOR_TOOLTIP,
  CUA_INDICATOR_TOOLTIP_MAX_LENGTH,
  CUA_NOTICE_END_BODY,
  CUA_NOTICE_START_BODY,
  CUA_NOTICE_TOAST_TITLE,
  PlatformCuaNoticeDriver,
  type CuaIndicatorChild,
  type CuaNoticeHandle,
  type SpawnCuaIndicatorProcess,
} from "../../src/computer/indicator.ts";

const directories: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "rolebox-indicator-test-"));
  directories.push(directory);
  return directory;
}

function fakeChild() {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    listeners.set(event, listener);
    return child;
  });
  const kill = vi.fn(() => true);
  const unref = vi.fn();
  const child = { on, kill, unref } as unknown as CuaIndicatorChild;
  return { child, listeners, on, kill, unref };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("computer-use notice and indicator constants", () => {
  it("uses static text only and keeps the tray tooltip within the Windows limit", () => {
    expect(CUA_NOTICE_TOAST_TITLE).toBe("rolebox CUA");
    expect(CUA_NOTICE_START_BODY).toBe("rolebox is controlling the desktop");
    expect(CUA_NOTICE_END_BODY).toBe("Desktop control ended");
    expect(CUA_INDICATOR_TITLE).toBe("● CUA");
    expect(CUA_INDICATOR_TOOLTIP).toBe("rolebox is controlling the desktop");
    expect(CUA_INDICATOR_TOOLTIP.length).toBeLessThanOrEqual(CUA_INDICATOR_TOOLTIP_MAX_LENGTH);
    for (const text of [CUA_NOTICE_TOAST_TITLE, CUA_NOTICE_START_BODY, CUA_NOTICE_END_BODY, CUA_INDICATOR_TITLE, CUA_INDICATOR_TOOLTIP]) {
      expect(text).not.toMatch(/[\r\n]/);
    }
  });
});

describe("pure indicator command and script builders", () => {
  it("builds a macOS JXA NSStatusBar heartbeat script and osascript command", () => {
    const heartbeat = join("/tmp", 'rolebox "quote"\\line\nheartbeat');
    const script = buildDarwinIndicatorScript(heartbeat, { staleMs: 1234, pollMs: 250 });
    expect(script).toContain("ObjC.import('AppKit')");
    expect(script).toContain("NSStatusBar.systemStatusBar");
    expect(script).toContain("statusItemWithLength");
    expect(script).toContain("NSRunLoop.currentRunLoop.runUntilDate");
    expect(script).toContain("removeStatusItem");
    expect(script).toContain("NSFileModificationDate");
    expect(script).toContain(`var heartbeat = ${JSON.stringify(heartbeat)};`);
    expect(script).toContain("var staleMs = 1234;");
    expect(script).toContain("var pollSeconds = 0.25;");
    expect(script).toContain(JSON.stringify(CUA_INDICATOR_TITLE));
    expect(script).toContain(JSON.stringify(CUA_INDICATOR_TOOLTIP));

    const command = buildDarwinIndicatorCommand(heartbeat, { staleMs: 1234, pollMs: 250 });
    expect(command.command).toBe("/usr/bin/osascript");
    expect(command.args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(command.args[3]).toBe(script);
  });

  it("builds an encoded PowerShell NotifyIcon script and command for Windows", () => {
    const heartbeat = "C:\\Users\\'quoted'\\rolebox.heartbeat";
    const script = buildWindowsIndicatorScript(heartbeat, { staleMs: 4321, pollMs: 750 });
    expect(script).toContain("System.Windows.Forms.NotifyIcon");
    expect(script).toContain("$script:roleboxIcon.Icon = [System.Drawing.SystemIcons]::Application");
    expect(script).toContain("$script:roleboxIcon.Visible = $true");
    expect(script).toContain(`$script:roleboxTooltip = '${CUA_INDICATOR_TOOLTIP}'`);
    expect(script).toContain("System.Windows.Forms.Timer");
    expect(script).toContain("System.Windows.Forms.Application]::Run()");
    expect(script).toContain("System.Windows.Forms.Application]::Exit()");
    expect(script).toContain("$script:roleboxHeartbeat = 'C:\\Users\\''quoted''\\rolebox.heartbeat'");
    expect(script).toContain("$script:roleboxStaleMs = 4321");
    expect(script).toContain("$script:roleboxTimer.Interval = 750");

    const command = buildWindowsIndicatorCommand(heartbeat, { staleMs: 4321, pollMs: 750 });
    expect(command.command).toBe("powershell");
    expect(command.args.slice(0, 6)).toEqual([
      "-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand",
    ]);
    const encoded = command.args[6]!;
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(script);
  });

  it("builds the Linux notify-send start and gdbus/busctl close commands", () => {
    const start = buildLinuxIndicatorStartCommand();
    expect(start).toEqual({
      command: "notify-send",
      args: ["--urgency=normal", "--expire-time=0", "--print-id", CUA_INDICATOR_TITLE, CUA_INDICATOR_TOOLTIP],
    });
    const close = buildLinuxIndicatorCloseCommands("42");
    expect(close).toEqual([
      {
        command: "gdbus",
        args: [
          "call", "--session", "--dest", "org.freedesktop.Notifications",
          "--object-path", "/org/freedesktop/Notifications",
          "--method", "org.freedesktop.Notifications.CloseNotification", "42",
        ],
      },
      {
        command: "busctl",
        args: [
          "--user", "call", "org.freedesktop.Notifications", "/org/freedesktop/Notifications",
          "org.freedesktop.Notifications", "CloseNotification", "u", "42",
        ],
      },
    ]);
  });
});

describe("PlatformCuaNoticeDriver", () => {
  it("spawns a detached macOS indicator with an owner-only heartbeat and cleans up on stop", () => {
    const directory = makeTempDir();
    const fake = fakeChild();
    const spawn = vi.fn<SpawnCuaIndicatorProcess>(() => fake.child);
    const driver = new PlatformCuaNoticeDriver({
      platform: "darwin",
      spawn,
      tempDir: () => directory,
      heartbeatIntervalMs: 100_000,
      staleMs: 1234,
      pollMs: 250,
    });

    const handle = driver.showIndicator() as CuaNoticeHandle;
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe("/usr/bin/osascript");
    expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(args[3]).toContain("NSStatusBar.systemStatusBar");
    expect(args[3]).toContain("var staleMs = 1234;");
    expect(args[3]).toContain("var pollSeconds = 0.25;");
    expect(options).toEqual({ stdio: "ignore", windowsHide: true });
    expect(fake.unref).toHaveBeenCalledTimes(1);
    expect(fake.listeners.has("error")).toBe(true);

    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^rolebox-cua-\d+-[0-9a-f]+\.heartbeat$/);
    if (process.platform !== "win32") {
      expect(statSync(join(directory, files[0]!)).mode & 0o777).toBe(0o600);
    }

    handle.stop();
    handle.stop();
    expect(fake.kill).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("removes the heartbeat when a spawned indicator errors or exits", () => {
    const directory = makeTempDir();
    const fake = fakeChild();
    const driver = new PlatformCuaNoticeDriver({
      platform: "darwin",
      spawn: () => fake.child,
      tempDir: () => directory,
      heartbeatIntervalMs: 100_000,
    });
    driver.showIndicator();
    expect(readdirSync(directory)).toHaveLength(1);
    fake.listeners.get("error")!(new Error("spawn ENOENT"));
    expect(readdirSync(directory)).toEqual([]);
    expect(fake.kill).toHaveBeenCalledTimes(1);

    const second = fakeChild();
    const secondDriver = new PlatformCuaNoticeDriver({
      platform: "darwin",
      spawn: () => second.child,
      tempDir: () => directory,
      heartbeatIntervalMs: 100_000,
    });
    secondDriver.showIndicator();
    expect(readdirSync(directory)).toHaveLength(1);
    second.listeners.get("exit")!(0, null);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("spawns the Windows tray indicator with hidden window options and cleans it up", () => {
    const directory = makeTempDir();
    const fake = fakeChild();
    const spawn = vi.fn<SpawnCuaIndicatorProcess>(() => fake.child);
    const driver = new PlatformCuaNoticeDriver({
      platform: "win32",
      spawn,
      tempDir: () => directory,
      heartbeatIntervalMs: 100_000,
    });
    const handle = driver.showIndicator() as CuaNoticeHandle;
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe("powershell");
    expect(args.slice(0, 6)).toEqual([
      "-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand",
    ]);
    expect(Buffer.from(args[6]!, "base64").toString("utf16le")).toContain("NotifyIcon");
    expect(options).toEqual({ stdio: "ignore", windowsHide: true });
    expect(fake.unref).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toHaveLength(1);
    handle.stop();
    expect(fake.kill).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("starts and closes a Linux notification, falling back from gdbus to busctl", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const exec = vi.fn(async (command: string, args: readonly string[]) => {
      calls.push({ command, args });
      if (command === "notify-send") return { stdout: "7\n" };
      if (command === "gdbus") throw new Error("gdbus missing");
      if (command === "busctl") return { stdout: "" };
      throw new Error(`unexpected command ${command}`);
    });
    const driver = new PlatformCuaNoticeDriver({ platform: "linux", exec });
    const handle = await (driver.showIndicator() as Promise<CuaNoticeHandle>);
    expect(calls).toEqual([{
      command: "notify-send",
      args: ["--urgency=normal", "--expire-time=0", "--print-id", CUA_INDICATOR_TITLE, CUA_INDICATOR_TOOLTIP],
    }]);
    await handle.stop();
    expect(calls.map(call => call.command)).toEqual(["notify-send", "gdbus", "busctl"]);
    expect(calls[2]!.args).toEqual(buildLinuxIndicatorCloseCommands("7")[1]!.args);
    await handle.stop();
    expect(calls).toHaveLength(3);
  });

  it("ignores Linux close failures and unavailable or malformed notification ids", async () => {
    const exec = vi.fn(async (command: string) => {
      if (command === "notify-send") return { stdout: "9\n" };
      throw new Error("closer unavailable");
    });
    const driver = new PlatformCuaNoticeDriver({ platform: "linux", exec });
    const handle = await (driver.showIndicator() as Promise<CuaNoticeHandle>);
    await expect(handle.stop()).resolves.toBeUndefined();
    expect(exec).toHaveBeenCalledTimes(3);

    const badExec = vi.fn(async () => ({ stdout: "not-a-number\n" }));
    const badDriver = new PlatformCuaNoticeDriver({ platform: "linux", exec: badExec });
    const badHandle = await (badDriver.showIndicator() as Promise<CuaNoticeHandle>);
    expect(() => badHandle.stop()).not.toThrow();
    expect(badExec).toHaveBeenCalledTimes(1);
  });

  it("is a no-op on unsupported platforms and delegates toast text", async () => {
    const spawn = vi.fn<SpawnCuaIndicatorProcess>();
    const exec = vi.fn(async () => ({ stdout: "" }));
    const sent: Array<{ title: string; body: string }> = [];
    const driver = new PlatformCuaNoticeDriver({
      platform: "freebsd",
      spawn,
      exec,
      toastSender: (title, body) => { sent.push({ title, body }); },
    });
    const handle = driver.showIndicator() as CuaNoticeHandle;
    handle.stop();
    expect(spawn).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    await driver.toast(CUA_NOTICE_TOAST_TITLE, CUA_NOTICE_START_BODY);
    expect(sent).toEqual([{ title: CUA_NOTICE_TOAST_TITLE, body: CUA_NOTICE_START_BODY }]);
    expect(CUA_INDICATOR_POLL_MS).toBe(500);
  });
});
