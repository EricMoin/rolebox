import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findCommand,
  prewarmCommandsForPlatform,
} from "../../src/notifications/platform.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

describe("notification platform prewarm commands", () => {
  it("probes only commands supported by each platform", () => {
    expect(prewarmCommandsForPlatform("darwin")).toEqual([
      "terminal-notifier",
      "osascript",
      "afplay",
    ]);
    expect(prewarmCommandsForPlatform("linux")).toEqual([
      "notify-send",
      "paplay",
      "aplay",
    ]);
    expect(prewarmCommandsForPlatform("win32")).toEqual(["powershell"]);
    expect(prewarmCommandsForPlatform("unknown")).toEqual([]);
  });
});

describe("notification platform missing-command logging", () => {
  let logState: { env: Record<string, string | undefined>; dir: string };
  let memory: MemorySink;

  beforeEach(() => {
    logState = beginLogTest();
    memory = createMemorySink({ capacity: 64 });
    configureLogging({ sinks: [memory], level: "debug" });
  });

  afterEach(() => {
    endLogTest(logState);
  });

  it("logs a normally missing command at debug instead of warning", async () => {
    await expect(
      findCommand("__rolebox_missing_notification_command__"),
    ).resolves.toBeNull();
    const records = memory
      .records()
      .filter((record) => record.channel === "notification-platform");
    expect(records.length).toBeGreaterThan(0);
    expect(records.some((record) => record.level === "warn" || record.level === "error")).toBe(false);
    const missing = records.find((record) => record.message.includes("command not found"));
    expect(missing?.level).toBe("debug");
  });
});
