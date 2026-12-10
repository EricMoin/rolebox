import { NOTIFICATION_CHANNEL_KINDS } from "../types.ts";
import type { NotificationMessage, PlatformInfo } from "../types.ts";
import type { NotificationChannel } from "../channels.ts";
import { detectPlatform, resolveToastSender, commandExists } from "../platform.ts";
import {
  buildAppleScriptNotification,
  buildWindowsToastScript,
  buildNotifySendCommand,
  truncate,
} from "../formatting.ts";
import { createSubLogger } from "../../logger.ts";
import { processFailureFields } from "../log-safety.ts";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

const execFileAsync = promisify(execFile);
const logger = createSubLogger("notification");

export class SystemToastChannel implements NotificationChannel {
  readonly kind = NOTIFICATION_CHANNEL_KINDS.SystemToast;
  private platform: PlatformInfo;
  private primary: string | null;
  private fallback: string | null;

  constructor(
    platform: PlatformInfo,
    primary: string | null,
    fallback: string | null,
  ) {
    this.platform = platform;
    this.primary = primary;
    this.fallback = fallback;
  }

  async send(message: NotificationMessage): Promise<void> {
    const title = truncate(message.title, 256);
    const body = truncate(message.body, 4000);
    const failures: string[] = [];
    const failure = (sender: string, error: unknown): string => {
      const fields = processFailureFields(error);
      const reason = fields.code !== undefined
        ? String(fields.code)
        : fields.signal !== undefined ? `signal ${String(fields.signal)}`
        : fields.errorName !== undefined ? String(fields.errorName) : "failed";
      return `${sender}: ${reason}`;
    };

    if (this.platform.os === "darwin") {
      if (
        this.primary === "terminal-notifier" ||
        this.fallback === "terminal-notifier"
      ) {
        try {
          await execFileAsync("terminal-notifier", ["-title", title, "-message", body]);
          return;
        } catch (error) {
          failures.push(failure("terminal-notifier", error));
        }
      }
      if (
        this.primary === "osascript" ||
        this.fallback === "osascript"
      ) {
        try {
          const script = buildAppleScriptNotification(title, body);
          await execFileAsync("osascript", ["-e", script]);
          return;
        } catch (error) {
          failures.push(failure("osascript", error));
        }
      }
    } else if (this.platform.os === "linux") {
      try {
        await execFileAsync("notify-send", buildNotifySendCommand(title, body));
        return;
      } catch (error) {
        failures.push(failure("notify-send", error));
      }
    } else if (this.platform.os === "win32") {
      try {
        const script = buildWindowsToastScript(title, body);
        await execFileAsync("powershell", [
          "-NoProfile", "-NonInteractive", "-Command", script,
        ]);
        return;
      } catch (error) {
        failures.push(failure("powershell", error));
      }
    }

    logger.warn("all system toast attempts failed", {
      platform: this.platform.os,
      attempts: failures.length > 0 ? failures.join(", ") : "no supported sender available",
    });
  }
  async dispose(): Promise<void> {}
}
