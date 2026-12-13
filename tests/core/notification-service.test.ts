import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NotificationService } from "../../src/core/services/notification-service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { __resetForTest } from "../../src/logger.ts";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";

// ── helpers ────────────────────────────────────────────────────────

function makeContext(overrides?: Partial<PluginContext>): PluginContext {
  return {
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core: undefined as any,
    bus: new EventBus(),
    ...overrides,
    // `session` and `capabilities` are required on PluginContext
    // (src/core/context.ts:14,40) — an undeclared host resolves to the minimal
    // capability set before the context is built, never to undefined. They are
    // restated after the Partial<PluginContext> spread, which would otherwise
    // redeclare them as possibly undefined.
    session: overrides?.session ?? makeSessionClient(),
    capabilities: overrides?.capabilities ?? opencodeCapabilities(),
  };
}

const services: NotificationService[] = [];

function makeService(): NotificationService {
  const service = new NotificationService();
  services.push(service);
  return service;
}

// ── tests ──────────────────────────────────────────────────────────

describe("NotificationService", () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    __resetForTest();
    originalEnv = { ...process.env };
  });

  afterEach(async () => {
    for (const service of services.splice(0)) await service.dispose();
    // Restore original env vars
    for (const key of Object.keys(originalEnv)) {
      if (process.env[key] !== originalEnv[key]) {
        if (originalEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalEnv[key];
        }
      }
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    vi.restoreAllMocks();
    __resetForTest();
  });

  /** Helper to get the resolved global config from manager */
function getGlobalConfig(mgr: any) {
  return mgr.getConfigForSession("test-session");
}

describe("ROLEBOX_NOTIFICATIONS_ENABLED", () => {
    it("sets config.enabled=false when env var is false", async () => {
      process.env.ROLEBOX_NOTIFICATIONS_ENABLED = "false";
      delete process.env.ROLEBOX_NOTIFICATIONS_CONFIG;

      const svc = makeService();
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getNotificationManager();
      expect(mgr).toBeDefined();
      const config = getGlobalConfig(mgr);
      expect(config.enabled).toBe(false);
    });

    it("sets config.enabled=false when env var is 0", async () => {
      process.env.ROLEBOX_NOTIFICATIONS_ENABLED = "0";
      delete process.env.ROLEBOX_NOTIFICATIONS_CONFIG;

      const svc = makeService();
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getNotificationManager();
      const config = getGlobalConfig(mgr);
      expect(config.enabled).toBe(false);
    });

    it("leaves enabled=true when env var is not set", async () => {
      delete process.env.ROLEBOX_NOTIFICATIONS_ENABLED;
      delete process.env.ROLEBOX_NOTIFICATIONS_CONFIG;

      const svc = makeService();
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getNotificationManager();
      const config = getGlobalConfig(mgr);
      expect(config.enabled).toBe(true);
    });
  });

  describe("ROLEBOX_NOTIFICATIONS_CONFIG (valid YAML)", () => {
    it("parses and resolves config from a valid YAML file", async () => {
      const tmpFile = join(tmpdir(), `notif-test-${Math.random().toString(36).slice(2)}.yaml`);
      try {
        writeFileSync(
          tmpFile,
          "enabled: true\nmainSessionOnly: false\nidleDelayMs: 5000\n",
          "utf-8",
        );
        process.env.ROLEBOX_NOTIFICATIONS_CONFIG = tmpFile;
        delete process.env.ROLEBOX_NOTIFICATIONS_ENABLED;

        const svc = makeService();
        const ctx = makeContext();
        await svc.init(ctx);

        const mgr = svc.getNotificationManager();
        expect(mgr).toBeDefined();
        const config = getGlobalConfig(mgr);
        expect(config.enabled).toBe(true);
        expect(config.mainSessionOnly).toBe(false);
        expect(config.idleDelayMs).toBe(5000);
      } finally {
        try { unlinkSync(tmpFile); } catch { /* ignore */ }
      }
    });

    it("resolves env vars inside YAML config values", async () => {
      process.env.TEST_NOTIF_URL = "https://hooks.example.com/notify";
      const tmpFile = join(tmpdir(), `notif-test-${Math.random().toString(36).slice(2)}.yaml`);
      try {
        writeFileSync(
          tmpFile,
          [
            "enabled: true",
            "channels:",
            "  - kind: webhook",
            "    enabled: true",
            "    url: \"{env:TEST_NOTIF_URL}\"",
            "",
          ].join("\n"),
          "utf-8",
        );
        process.env.ROLEBOX_NOTIFICATIONS_CONFIG = tmpFile;
        delete process.env.ROLEBOX_NOTIFICATIONS_ENABLED;

        const svc = makeService();
        const ctx = makeContext();
        await svc.init(ctx);

        const mgr = svc.getNotificationManager();
        expect(mgr).toBeDefined();
        const config = getGlobalConfig(mgr);
        expect(config.channels).toHaveLength(1);
        expect(config.channels[0]).toMatchObject({
          kind: "webhook",
          enabled: true,
          url: "https://hooks.example.com/notify",
        });
      } finally {
        try { unlinkSync(tmpFile); } catch { /* ignore */ }
        delete process.env.TEST_NOTIF_URL;
      }
    });
  });

  describe("ROLEBOX_NOTIFICATIONS_CONFIG (missing file)", () => {
    it("gracefully falls back when config file does not exist", async () => {
      process.env.ROLEBOX_NOTIFICATIONS_CONFIG = join(tmpdir(), "nonexistent-notif-config.yaml");
      delete process.env.ROLEBOX_NOTIFICATIONS_ENABLED;

      const svc = makeService();
      const ctx = makeContext();

      // Should not throw despite missing file
      await expect(svc.init(ctx)).resolves.toBeUndefined();

      const mgr = svc.getNotificationManager();
      expect(mgr).toBeDefined();
      // Should use default config
      const config = getGlobalConfig(mgr);
      expect(config.enabled).toBe(true);
    });
  });

  describe("dispose", () => {
    it("unsubscribes all event bus listeners", async () => {
      const svc = makeService();
      const bus = new EventBus();
      const ctx = makeContext({ bus });

      // Spy on bus.on to collect unsub functions
      const unsubSpy = vi.fn(() => {});
      const originalOn = bus.on.bind(bus);
      bus.on = vi.fn((event: string, handler: any) => {
        const unsub = originalOn(event, handler);
        return () => {
          unsubSpy();
          unsub();
        };
      }) as typeof bus.on;

      await svc.init(ctx);

      // Count how many subscriptions were made
      const subCount = (bus.on as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls.length;
      expect(subCount).toBeGreaterThan(0);

      // Clear the spy count from init
      unsubSpy.mockClear();

      // Dispose should call each unsub
      await svc.dispose();

      // Each subscription's unsub function should have been called
      expect(unsubSpy).toHaveBeenCalledTimes(subCount);
    });

    it("is idempotent — a second dispose unsubscribes nothing twice", async () => {
      const svc = makeService();
      const bus = new EventBus();
      const ctx = makeContext({ bus });
      const unsubSpy = vi.fn(() => {});
      const originalOn = bus.on.bind(bus);
      bus.on = vi.fn((event: string, handler: any) => {
        const unsub = originalOn(event, handler);
        return () => {
          unsubSpy();
          unsub();
        };
      }) as typeof bus.on;

      await svc.init(ctx);
      const subCount = (bus.on as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls.length;
      await svc.dispose();
      expect(unsubSpy).toHaveBeenCalledTimes(subCount);

      await expect(svc.dispose()).resolves.toBeUndefined();
      expect(unsubSpy).toHaveBeenCalledTimes(subCount);
      expect(svc.health()).toEqual({ status: "degraded", detail: "bus subscriptions not established" });
    });

    it("leaves an uninitialized service unhealthy when disposed", async () => {
      const svc = makeService();
      await expect(svc.dispose()).resolves.toBeUndefined();
      expect(svc.getNotificationManager()).toBeUndefined();
      expect(svc.health()).toEqual({ status: "unhealthy", detail: "NotificationManager not initialized" });
    });
  });

  describe("health", () => {
    it("reports unhealthy before init", () => {
      const svc = makeService();

      expect(svc.health()).toEqual({ status: "unhealthy", detail: "NotificationManager not initialized" });
    });

    it("reports healthy after init once the bus subscriptions exist", async () => {
      const svc = makeService();
      await svc.init(makeContext());

      expect(svc.health()).toEqual({ status: "healthy" });
    });

    it("reports degraded after dispose drops the bus subscriptions", async () => {
      const svc = makeService();
      await svc.init(makeContext());
      await svc.dispose();

      expect(svc.health()).toEqual({ status: "degraded", detail: "bus subscriptions not established" });
    });
  });

  describe("re-init", () => {
    it("disposes the previous manager and unsubscribes its handlers before initializing", async () => {
      const svc = makeService();
      const bus = new EventBus();
      const ctx = makeContext({ bus });
      await svc.init(ctx);
      const oldManager = svc.getNotificationManager()!;
      const oldHandle = vi.spyOn(oldManager, "handleChatMessage");
      const oldDispose = vi.spyOn(oldManager, "dispose");

      await svc.init(ctx);

      expect(oldDispose).toHaveBeenCalledTimes(1);
      expect(svc.getNotificationManager()).toBeDefined();
      expect(svc.getNotificationManager()).not.toBe(oldManager);
      await bus.emit("hook:chat.message", { sessionID: "session-1" });
      expect(oldHandle).not.toHaveBeenCalled();
      expect(svc.health()).toEqual({ status: "healthy" });
    });
  });
});
