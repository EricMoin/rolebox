/**
 * Platform notice and persistent indicator driver for computer-use awareness.
 *
 * The driver only ever emits static, user-facing text and a minimal desktop
 * indicator; it never receives screen content, input text or session IDs.
 * Command and script builders are pure functions so tests can inspect what
 * would run without opening real toasts or GUI helpers. Production spawning
 * uses detached, unref'd children plus a heartbeat file for macOS and Windows
 * so a crashed host leaves no long-lived indicator process behind.
 */

import { execFile, spawn as spawnProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPlatform } from "../platform/system/index.ts";
import { createSubLogger } from "../logger.ts";
import { createChannel } from "../notifications/channels.ts";
import { escapePowerShellSingleQuotedText } from "../notifications/formatting.ts";
import { NOTIFICATION_CHANNEL_KINDS, NOTIFICATION_EVENT_TYPES } from "../notifications/types.ts";

const logger = createSubLogger("computer-notice");

export const CUA_NOTICE_TOAST_TITLE = "rolebox CUA";
export const CUA_NOTICE_START_BODY = "rolebox is controlling the desktop";
export const CUA_NOTICE_END_BODY = "Desktop control ended";
export const CUA_INDICATOR_TITLE = "● CUA";
export const CUA_INDICATOR_TOOLTIP = "rolebox is controlling the desktop";
export const CUA_INDICATOR_TOOLTIP_MAX_LENGTH = 63;
export const CUA_HEARTBEAT_INTERVAL_MS = 1000;
export const CUA_HEARTBEAT_STALE_MS = 10_000;
export const CUA_INDICATOR_POLL_MS = 500;

export interface CuaNoticeHandle {
  stop(): void | Promise<void>;
}

export interface CuaNoticeDriver {
  toast(title: string, body: string): void | Promise<void>;
  showIndicator(): CuaNoticeHandle | Promise<CuaNoticeHandle>;
}

export interface CuaIndicatorCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface CuaIndicatorScriptOptions {
  readonly staleMs?: number;
  readonly pollMs?: number;
}

export interface CuaIndicatorChild {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref(): void;
}

export type SpawnCuaIndicatorProcess = (
  command: string,
  args: readonly string[],
  options: { readonly stdio: "ignore"; readonly windowsHide: boolean },
) => CuaIndicatorChild;

export type ExecCuaIndicatorProcess = (
  command: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string }>;

export interface PlatformCuaNoticeDriverOptions {
  readonly platform?: string | (() => string);
  readonly spawn?: SpawnCuaIndicatorProcess;
  readonly exec?: ExecCuaIndicatorProcess;
  readonly toastSender?: (title: string, body: string) => void | Promise<void>;
  readonly tempDir?: () => string;
  readonly heartbeatIntervalMs?: number;
  readonly staleMs?: number;
  readonly pollMs?: number;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Pure JXA builder for the macOS menu bar indicator. */
export function buildDarwinIndicatorScript(
  heartbeatPath: string,
  options: CuaIndicatorScriptOptions = {},
): string {
  const staleMs = positiveMs(options.staleMs, CUA_HEARTBEAT_STALE_MS);
  const pollMs = positiveMs(options.pollMs, CUA_INDICATOR_POLL_MS);
  return [
    "ObjC.import('AppKit');",
    "ObjC.import('Foundation');",
    "var app = $.NSApplication.sharedApplication;",
    "app.setActivationPolicy(1);",
    "var statusBar = $.NSStatusBar.systemStatusBar;",
    "var item = statusBar.statusItemWithLength(-1);",
    `item.button.setTitle(${JSON.stringify(CUA_INDICATOR_TITLE)});`,
    `item.button.setToolTip(${JSON.stringify(CUA_INDICATOR_TOOLTIP)});`,
    `var heartbeat = ${JSON.stringify(heartbeatPath)};`,
    `var staleMs = ${staleMs};`,
    `var pollSeconds = ${pollMs / 1000};`,
    "var finished = false;",
    "function finish() {",
    "  if (finished) return;",
    "  finished = true;",
    "  try { statusBar.removeStatusItem(item); } catch (err) {}",
    "  try { $.NSFileManager.defaultManager.removeItemAtPathError(heartbeat, null); } catch (err) {}",
    "}",
    "function componentIsNil(value) {",
    "  return value === null || value === undefined || (typeof value.isNil === 'function' && value.isNil());",
    "}",
    "while (!finished) {",
    "  try {",
    "    var files = $.NSFileManager.defaultManager;",
    "    var attrs = files.attributesOfItemAtPathError(heartbeat, null);",
    "    if (componentIsNil(attrs)) { finish(); break; }",
    "    var modified = attrs.objectForKey($.NSFileModificationDate);",
    "    if (componentIsNil(modified)) { finish(); break; }",
    "    var ageMs = Date.now() - (Number(modified.timeIntervalSince1970) * 1000);",
    "    if (!(ageMs <= staleMs)) { finish(); break; }",
    "  } catch (err) { finish(); break; }",
    "  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(pollSeconds));",
    "}",
  ].join("\n");
}

export function buildDarwinIndicatorCommand(
  heartbeatPath: string,
  options: CuaIndicatorScriptOptions = {},
): CuaIndicatorCommand {
  return {
    command: "/usr/bin/osascript",
    args: ["-l", "JavaScript", "-e", buildDarwinIndicatorScript(heartbeatPath, options)],
  };
}

/** Pure PowerShell builder for the Windows tray-icon indicator. */
export function buildWindowsIndicatorScript(
  heartbeatPath: string,
  options: CuaIndicatorScriptOptions = {},
): string {
  const staleMs = positiveMs(options.staleMs, CUA_HEARTBEAT_STALE_MS);
  const pollMs = positiveMs(options.pollMs, CUA_INDICATOR_POLL_MS);
  const escapedPath = escapePowerShellSingleQuotedText(heartbeatPath);
  const escapedTooltip = escapePowerShellSingleQuotedText(
    CUA_INDICATOR_TOOLTIP.slice(0, CUA_INDICATOR_TOOLTIP_MAX_LENGTH),
  );
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$script:roleboxHeartbeat = '${escapedPath}'`,
    `$script:roleboxStaleMs = ${staleMs}`,
    `$script:roleboxTooltip = '${escapedTooltip}'`,
    "$script:roleboxIcon = New-Object System.Windows.Forms.NotifyIcon",
    "$script:roleboxIcon.Icon = [System.Drawing.SystemIcons]::Application",
    "$script:roleboxIcon.Text = $script:roleboxTooltip",
    "$script:roleboxIcon.Visible = $true",
    "$script:roleboxTimer = New-Object System.Windows.Forms.Timer",
    `$script:roleboxTimer.Interval = ${pollMs}`,
    "$script:roleboxTimer.Add_Tick({",
    "  try {",
    "    if (-not (Test-Path -LiteralPath $script:roleboxHeartbeat)) { throw 'missing heartbeat' }",
    "    $stamp = [System.IO.File]::GetLastWriteTimeUtc($script:roleboxHeartbeat)",
    "    $age = ([DateTime]::UtcNow - $stamp).TotalMilliseconds",
    "    if ($age -gt $script:roleboxStaleMs) { throw 'stale heartbeat' }",
    "  } catch {",
    "    try { $script:roleboxTimer.Stop() } catch {}",
    "    try { $script:roleboxIcon.Visible = $false } catch {}",
    "    try { [System.Windows.Forms.Application]::Exit() } catch {}",
    "  }",
    "})",
    "$script:roleboxTimer.Start()",
    "try {",
    "  [System.Windows.Forms.Application]::Run()",
    "} finally {",
    "  try { $script:roleboxTimer.Stop() } catch {}",
    "  try { $script:roleboxTimer.Dispose() } catch {}",
    "  try { $script:roleboxIcon.Visible = $false } catch {}",
    "  try { $script:roleboxIcon.Dispose() } catch {}",
    "  Remove-Item -LiteralPath $script:roleboxHeartbeat -Force -ErrorAction SilentlyContinue",
    "}",
  ].join("\n");
}

export function buildWindowsIndicatorCommand(
  heartbeatPath: string,
  options: CuaIndicatorScriptOptions = {},
): CuaIndicatorCommand {
  const script = buildWindowsIndicatorScript(heartbeatPath, options);
  return {
    command: "powershell",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
  };
}

export function buildLinuxIndicatorStartCommand(
  title: string = CUA_INDICATOR_TITLE,
  body: string = CUA_INDICATOR_TOOLTIP,
): CuaIndicatorCommand {
  return {
    command: "notify-send",
    args: ["--urgency=normal", "--expire-time=0", "--print-id", title, body],
  };
}

export function buildLinuxIndicatorCloseCommands(notificationId: string): readonly CuaIndicatorCommand[] {
  return [
    {
      command: "gdbus",
      args: [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.Notifications",
        "--object-path",
        "/org/freedesktop/Notifications",
        "--method",
        "org.freedesktop.Notifications.CloseNotification",
        notificationId,
      ],
    },
    {
      command: "busctl",
      args: [
        "--user",
        "call",
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
        "CloseNotification",
        "u",
        notificationId,
      ],
    },
  ];
}

const defaultExec: ExecCuaIndicatorProcess = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { encoding: "utf8", windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: typeof stdout === "string" ? stdout : String(stdout) });
    });
  });

const defaultSpawn: SpawnCuaIndicatorProcess = (command, args, options) => {
  const child = spawnProcess(command, [...args], options);
  return {
    on: (event, listener) => child.on(event, listener as (...args: any[]) => void),
    kill: (signal) => child.kill(signal),
    unref: () => { child.unref(); },
  };
};

export class PlatformCuaNoticeDriver implements CuaNoticeDriver {
  private readonly spawnProcess: SpawnCuaIndicatorProcess;
  private readonly execProcess: ExecCuaIndicatorProcess;

  constructor(private readonly options: PlatformCuaNoticeDriverOptions = {}) {
    this.spawnProcess = options.spawn ?? defaultSpawn;
    this.execProcess = options.exec ?? defaultExec;
  }

  private platform(): string {
    const configured = this.options.platform;
    if (typeof configured === "function") return configured();
    if (typeof configured === "string") return configured;
    return currentPlatform();
  }

  async toast(title: string, body: string): Promise<void> {
    if (this.options.toastSender !== undefined) {
      await this.options.toastSender(title, body);
      return;
    }
    const channel = await createChannel({
      kind: NOTIFICATION_CHANNEL_KINDS.SystemToast,
      enabled: true,
    });
    if (channel === null) return;
    try {
      await channel.send({
        title,
        body,
        sessionId: "",
        eventType: NOTIFICATION_EVENT_TYPES.Custom,
        timestamp: new Date().toISOString(),
      });
    } finally {
      try {
        await channel.dispose();
      } catch (error) {
        logger.warn("computer-use toast channel disposal failed", error);
      }
    }
  }

  showIndicator(): CuaNoticeHandle | Promise<CuaNoticeHandle> {
    const platform = this.platform();
    if (platform === "darwin") return this.showProcessIndicator("darwin");
    if (platform === "win32") return this.showProcessIndicator("win32");
    if (platform === "linux") return this.showLinuxIndicator();
    return { stop() {} };
  }

  private createHeartbeatFile(): string {
    const directory = this.options.tempDir?.() ?? tmpdir();
    const path = join(directory, `rolebox-cua-${process.pid}-${randomBytes(8).toString("hex")}.heartbeat`);
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // File mode is advisory on platforms or filesystems without POSIX permissions.
    }
    return path;
  }

  private showProcessIndicator(kind: "darwin" | "win32"): CuaNoticeHandle {
    const heartbeatPath = this.createHeartbeatFile();
    const heartbeatIntervalMs = positiveMs(this.options.heartbeatIntervalMs, CUA_HEARTBEAT_INTERVAL_MS);
    const scriptOptions: CuaIndicatorScriptOptions = {
      ...(this.options.staleMs === undefined ? {} : { staleMs: this.options.staleMs }),
      ...(this.options.pollMs === undefined ? {} : { pollMs: this.options.pollMs }),
    };
    const command = kind === "darwin"
      ? buildDarwinIndicatorCommand(heartbeatPath, scriptOptions)
      : buildWindowsIndicatorCommand(heartbeatPath, scriptOptions);

    let timer: ReturnType<typeof setInterval> | undefined;
    let child: CuaIndicatorChild | undefined;
    let stopped = false;
    const cleanup = (): void => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      try {
        child?.kill();
      } catch (error) {
        logger.warn("computer-use indicator process could not be stopped", error);
      }
      try {
        rmSync(heartbeatPath, { force: true });
      } catch (error) {
        logger.warn("computer-use indicator heartbeat could not be removed", error);
      }
    };

    try {
      timer = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(heartbeatPath, now, now);
        } catch (error) {
          logger.warn("computer-use indicator heartbeat could not be refreshed", error);
        }
      }, heartbeatIntervalMs);
      timer.unref?.();
      child = this.spawnProcess(command.command, command.args, { stdio: "ignore", windowsHide: true });
      try {
        child.unref();
      } catch (error) {
        logger.warn("computer-use indicator process could not be detached", error);
      }
      child.on("error", (error) => {
        logger.warn("computer-use indicator process failed", error);
        cleanup();
      });
      child.on("exit", () => {
        if (!stopped) logger.warn("computer-use indicator process exited unexpectedly");
        cleanup();
      });
    } catch (error) {
      cleanup();
      throw error;
    }
    return { stop: cleanup };
  }

  private async showLinuxIndicator(): Promise<CuaNoticeHandle> {
    const start = buildLinuxIndicatorStartCommand();
    const result = await this.execProcess(start.command, start.args);
    const id = result.stdout.trim();
    if (!/^\d+$/.test(id)) {
      logger.warn("notify-send did not return a notification id; persistent indicator cannot be closed");
      return { stop() {} };
    }
    let stopped = false;
    return {
      stop: async () => {
        if (stopped) return;
        stopped = true;
        let closed = false;
        for (const close of buildLinuxIndicatorCloseCommands(id)) {
          try {
            await this.execProcess(close.command, close.args);
            closed = true;
            break;
          } catch {
            // Try the next closer; missing or failed close tools are ignored.
          }
        }
        if (!closed) logger.debug("computer-use Linux indicator close tools were unavailable");
      },
    };
  }
}

export function createPlatformCuaNoticeDriver(
  options: PlatformCuaNoticeDriverOptions = {},
): PlatformCuaNoticeDriver {
  return new PlatformCuaNoticeDriver(options);
}
