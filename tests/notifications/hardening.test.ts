import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationManager } from "../../src/notifications/manager.ts";
import { NotificationThrottle } from "../../src/notifications/throttle.ts";
import { QuietHours } from "../../src/notifications/quiet-hours.ts";
import { DEFAULT_NOTIFICATION_CONFIG } from "../../src/notifications/config.ts";
import { NOTIFICATION_CHANNEL_KINDS, NOTIFICATION_EVENT_TYPES } from "../../src/notifications/types.ts";
import type { NotificationChannel } from "../../src/notifications/channels.ts";
import { registerChannelFactory } from "../../src/notifications/channels.ts";
import { WebhookChannel } from "../../src/notifications/channels/webhook.ts";
import { CustomCommandChannel } from "../../src/notifications/channels/custom-command.ts";
import { SystemToastChannel } from "../../src/notifications/channels/system-toast.ts";
import type { NotificationChannelConfig, NotificationConfig } from "../../src/notifications/types.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

function client() {
  return {
    get: async () => ({ title: "Session" }),
    messages: async () => [],
  } as never;
}

function config(overrides: Partial<NotificationConfig> = {}): NotificationConfig {
  return {
    ...DEFAULT_NOTIFICATION_CONFIG,
    enabled: true,
    idleDelayMs: 1_000,
    channels: [],
    quietHours: { enabled: false, ranges: [] },
    throttle: { windowMs: 60_000, maxPerWindow: 10 },
    events: undefined,
    ...overrides,
  };
}

function channel(kind: string): NotificationChannel & { send: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> } {
  return {
    kind,
    send: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  } as never;
}

function customChannelConfig(kind: string): NotificationChannelConfig {
  return { kind, enabled: true } as NotificationChannelConfig;
}

describe("notification channel cache and lifecycle", () => {
  it("keeps event-level channel overrides distinct in the cache", async () => {
    const idleChannel = channel("idle-kind");
    const errorChannel = channel("error-kind");
    const disposers = [
      registerChannelFactory("idle-kind", async () => idleChannel),
      registerChannelFactory("error-kind", async () => errorChannel),
    ];
    const mgr = new NotificationManager({
      globalConfig: config({
        events: {
          idle: { enabled: true, channels: [customChannelConfig("idle-kind")] },
          error: { enabled: true, channels: [customChannelConfig("error-kind")] },
        },
      }),
      roleConfigs: new Map(),
      client: client(),
      dir: "/tmp/rolebox-notify-hardening",
    });
    try {
      await mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      await mgr.notify({ sessionID: "s2", eventType: NOTIFICATION_EVENT_TYPES.Error });
      expect(idleChannel.send).toHaveBeenCalledTimes(1);
      expect(errorChannel.send).toHaveBeenCalledTimes(1);
    } finally {
      await mgr.dispose();
      for (const dispose of disposers.reverse()) dispose();
    }
  });

  it("disposes cached channels and clears old scheduler timers on reload", async () => {
    const disposed = channel("reload-kind");
    const unregister = registerChannelFactory("reload-kind", async () => disposed);
    vi.useFakeTimers();
    const mgr = new NotificationManager({
      globalConfig: config({
        idleDelayMs: 20,
        channels: [customChannelConfig("reload-kind")],
      }),
      roleConfigs: new Map(),
      client: client(),
      dir: "/tmp/rolebox-notify-hardening",
    });
    const notify = vi.spyOn(mgr, "notify");
    try {
      await mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      mgr.scheduleIdle("s1");
      await mgr.reloadConfig(config({ idleDelayMs: 10_000 }), new Map());
      expect(disposed.dispose).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60);
      expect(notify).toHaveBeenCalledTimes(1); // only the explicit notify above
      await mgr.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await mgr.dispose();
      unregister();
      vi.useRealTimers();
    }
  });

  it("disposes a channel that resolves after the cleanup bound", async () => {
    const created = channel("late-kind");
    let resolveCreation: ((value: NotificationChannel) => void) | undefined;
    const factory = vi.fn(() => new Promise<NotificationChannel>((resolve) => {
      resolveCreation = resolve;
    }));
    const unregister = registerChannelFactory("late-kind", factory);
    vi.useFakeTimers();
    try {
      const mgr = new NotificationManager({
        globalConfig: config({ channels: [customChannelConfig("late-kind")] }),
        roleConfigs: new Map(),
        client: client(),
        dir: "/tmp/rolebox-notify-hardening",
      });
      const notify = mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      notify.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(factory).toHaveBeenCalledTimes(1);
      const disposing = mgr.dispose();
      await vi.advanceTimersByTimeAsync(2_500);
      await disposing;
      resolveCreation!(created);
      await notify;
      await vi.advanceTimersByTimeAsync(0);
      expect(created.dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      unregister();
    }
  });

  it("bounds cleanup when channel creation never settles", async () => {
    const never = new Promise<NotificationChannel>(() => {});
    const factory = vi.fn(() => never);
    const unregister = registerChannelFactory("never-kind", factory);
    vi.useFakeTimers();
    try {
      const mgr = new NotificationManager({
        globalConfig: config({ channels: [customChannelConfig("never-kind")] }),
        roleConfigs: new Map(),
        client: client(),
        dir: "/tmp/rolebox-notify-hardening",
      });
      const notify = mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      notify.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(factory).toHaveBeenCalledTimes(1);
      const disposing = mgr.dispose();
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(disposing).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      unregister();
    }
  });

  it("awaits pending channel creation during dispose", async () => {
    const created = channel("dispose-slow-kind");
    let resolveCreation: ((value: NotificationChannel) => void) | undefined;
    const factory = vi.fn(() => new Promise<NotificationChannel>((resolve) => {
      resolveCreation = resolve;
    }));
    const unregister = registerChannelFactory("dispose-slow-kind", factory);
    const mgr = new NotificationManager({
      globalConfig: config({ channels: [customChannelConfig("dispose-slow-kind")] }),
      roleConfigs: new Map(),
      client: client(),
      dir: "/tmp/rolebox-notify-hardening",
    });
    try {
      const notify = mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      await expect.poll(() => factory.mock.calls.length).toBe(1);
      const disposing = mgr.dispose();
      resolveCreation!(created);
      await Promise.all([notify, disposing]);
      expect(created.dispose).toHaveBeenCalledTimes(1);
    } finally {
      await mgr.dispose();
      unregister();
    }
  });

  it("awaits and disposes a channel whose creation was still pending", async () => {
    const created = channel("slow-kind");
    let resolveCreation: ((value: NotificationChannel) => void) | undefined;
    const factory = vi.fn(() => new Promise<NotificationChannel>((resolve) => {
      resolveCreation = resolve;
    }));
    const unregister = registerChannelFactory("slow-kind", factory);
    const mgr = new NotificationManager({
      globalConfig: config({ channels: [customChannelConfig("slow-kind")] }),
      roleConfigs: new Map(),
      client: client(),
      dir: "/tmp/rolebox-notify-hardening",
    });
    try {
      const notify = mgr.notify({ sessionID: "s1", eventType: NOTIFICATION_EVENT_TYPES.Idle });
      await expect.poll(() => factory.mock.calls.length).toBe(1);
      const reload = mgr.reloadConfig(config(), new Map());
      resolveCreation!(created);
      await Promise.all([notify, reload]);
      expect(created.dispose).toHaveBeenCalledTimes(1);
    } finally {
      await mgr.dispose();
      unregister();
    }
  });
});

describe("notification throttle event windows", () => {
  it("does not truncate a longer per-event window with the top-level prune", () => {
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      const throttle = new NotificationThrottle({
        windowMs: 1_000,
        maxPerWindow: 10,
        perEventType: {
          [NOTIFICATION_EVENT_TYPES.Error]: { windowMs: 10_000, maxPerWindow: 1 },
        },
      });
      try {
        expect(throttle.allow("s", NOTIFICATION_EVENT_TYPES.Error)).toBe(true);
        now.mockReturnValue(1_001_500);
        expect(throttle.allow("s", NOTIFICATION_EVENT_TYPES.Error)).toBe(false);
        now.mockReturnValue(1_011_500);
        expect(throttle.allow("s", NOTIFICATION_EVENT_TYPES.Error)).toBe(true);
      } finally {
        throttle.dispose();
      }
    } finally {
      now.mockRestore();
    }
  });
});

describe("quiet hours timezone/day semantics", () => {
  it("applies crossover day filters to the day the quiet period starts", () => {
    const qh = new QuietHours({
      enabled: true,
      timezone: "UTC",
      ranges: [{ start: "22:00", end: "07:00", days: ["Mon"] }],
    });
    // 2025-01-06 is Monday; Tuesday 02:00 belongs to Monday's range.
    expect(qh.isQuiet(new Date("2025-01-07T02:00:00Z"))).toBe(true);
    expect(qh.isQuiet(new Date("2025-01-07T08:00:00Z"))).toBe(false);
    expect(qh.isQuiet(new Date("2025-01-08T02:00:00Z"))).toBe(false);
    expect(qh.isQuiet(new Date("2025-01-06T23:00:00Z"))).toBe(true);
  });

  it("returns the timezone-aware end of the active crossover period", () => {
    const qh = new QuietHours({
      enabled: true,
      timezone: "UTC",
      ranges: [{ start: "22:00", end: "07:00", days: ["Mon"] }],
    });
    const end = qh.nextActiveTime(new Date("2025-01-07T02:00:00Z"));
    expect(end?.toISOString()).toBe("2025-01-07T07:00:00.000Z");

    const evening = qh.nextActiveTime(new Date("2025-01-06T23:00:00Z"));
    expect(evening?.toISOString()).toBe("2025-01-07T07:00:00.000Z");
  });

  it("builds end dates in the configured timezone, not process local time", () => {
    const qh = new QuietHours({
      enabled: true,
      timezone: "Asia/Shanghai",
      ranges: [{ start: "09:00", end: "17:00" }],
    });
    const end = qh.nextActiveTime(new Date("2025-01-07T02:00:00Z")); // 10:00 +08
    expect(end?.toISOString()).toBe("2025-01-07T09:00:00.000Z"); // 17:00 +08
  });
});

describe("notification channel privacy", () => {
  let state: ReturnType<typeof beginLogTest>;
  let memory: MemorySink;
  beforeEach(() => {
    state = beginLogTest();
    memory = createMemorySink({ capacity: 64 });
    configureLogging({ sinks: [memory], level: "debug" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    endLogTest(state);
  });

  it("redacts webhook URL credentials and query tokens from logs", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const channel = new WebhookChannel("https://user:password@example.com/hook?token=secret-token#frag", undefined, 1_000);
    await channel.send({
      title: "T", body: "B", sessionId: "s", eventType: "idle", timestamp: new Date().toISOString(),
    });
    const logged = JSON.stringify(memory.records());
    expect(logged).not.toContain("password");
    expect(logged).not.toContain("secret-token");
    expect(logged).toContain("https://example.com/hook");
    expect(memory.records().some((record) => record.message.includes("non-ok"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("logs only the executable for a failing custom command", async () => {
    const channel = new CustomCommandChannel("exit 7 secret-token-arg", false, undefined);
    await channel.send({
      title: "T", body: "B", sessionId: "s", eventType: "idle", timestamp: new Date().toISOString(),
    });
    const logged = JSON.stringify(memory.records());
    expect(logged).not.toContain("secret-token-arg");
    expect(logged).toContain("custom command failed");
  });

  it.skipIf(process.platform === "win32")("does not crash when a stdin consumer exits before reading", async () => {
    const created = await import("../../src/notifications/channels.ts").then(api => api.createChannel({
      kind: NOTIFICATION_CHANNEL_KINDS.CustomCommand,
      enabled: true,
      command: "exit 0",
      passAsStdin: true,
    }));
    expect(created).not.toBeNull();
    await expect(created!.send({
      title: "T", body: "x".repeat(200_000), sessionId: "s", eventType: "idle", timestamp: new Date().toISOString(),
    })).resolves.toBeUndefined();
    await created!.dispose();
  });

  it.skipIf(process.platform === "win32")("reports a system-toast failure reason", async () => {
    const channel = new SystemToastChannel({ os: "win32" }, null, null);
    await channel.send({
      title: "T", body: "B", sessionId: "s", eventType: "idle", timestamp: new Date().toISOString(),
    });
    const record = memory.records().find((item) => item.message === "all system toast attempts failed");
    expect(record).toBeDefined();
    expect(String(record?.fields?.attempts)).toContain("powershell:");
  });
});
