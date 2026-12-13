import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SessionService } from "../../src/core/services/session-service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { __resetForTest } from "../../src/logger.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";

// ── helpers ────────────────────────────────────────────────────────

/**
 * Build a minimal PluginContext with a session ISessionClient stub.
 * No real SDK client or external dependencies are involved.
 */
function makeMinimalContext(): PluginContext {
  const sessionStub = {
    list: vi.fn(() => Promise.resolve([])),
    get: vi.fn(() => Promise.resolve(null)),
    messages: vi.fn(() => Promise.resolve([])),
    children: vi.fn(() => Promise.resolve([])),
    todo: vi.fn(() => Promise.resolve([])),
    diff: vi.fn(() => Promise.resolve([])),
    fork: vi.fn(() => Promise.resolve(null)),
    status: vi.fn(() => Promise.resolve(null)),
    prompt: vi.fn(() => Promise.resolve(null)),
    promptSync: vi.fn(() => Promise.resolve(null)),
    create: vi.fn(() => Promise.resolve(null)),
    abort: vi.fn(() => Promise.resolve(false)),
  };
  return {
    session: sessionStub as any,
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core: undefined as any,
    bus: undefined as any,
    // PluginContext.capabilities is required and always present on a real
    // context (src/core/context.ts:35-40); an undeclared host resolves to
    // the minimal set before the context is built, never to undefined.
    capabilities: opencodeCapabilities(),
  };
}

// ── tests ──────────────────────────────────────────────────────────

describe("SessionService", () => {
  beforeEach(() => {
    __resetForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetForTest();
  });

  describe("init", () => {
    it("initializes sessionClient accessible via getSessionClient", async () => {
      const svc = new SessionService();
      const ctx = makeMinimalContext();
      await svc.init(ctx);

      const sc = svc.getSessionClient();
      expect(sc).toBeDefined();
      // Returns the ISessionClient from ctx.session
      expect(sc).toBe(ctx.session);
    });
  });

  describe("getSessionClient", () => {
    it("returns the same instance across multiple calls", async () => {
      const svc = new SessionService();
      const ctx = makeMinimalContext();
      await svc.init(ctx);

      const a = svc.getSessionClient();
      const b = svc.getSessionClient();
      expect(a).toBe(b);
    });

    it("returns undefined before init", () => {
      const svc = new SessionService();
      const sc = svc.getSessionClient();
      expect(sc).toBeUndefined();
    });
  });

  describe("getTools", () => {
    it("returns all 6 canonical tool keys after init", async () => {
      const svc = new SessionService();
      const ctx = makeMinimalContext();
      await svc.init(ctx);

      const tools = svc.getTools();
      expect(Object.keys(tools).sort()).toEqual([
        "session_diff",
        "session_fork",
        "session_info",
        "session_list",
        "session_read",
        "session_search",
      ]);
      for (const tool of Object.values(tools)) {
        expect(tool).toBeDefined();
        expect(typeof tool.execute).toBe("function");
      }
    });
  });

  describe("dispose", () => {
    it("is idempotent and leaves the wired session and health intact", async () => {
      const svc = new SessionService();
      const ctx = makeMinimalContext();
      await svc.init(ctx);

      await expect(svc.dispose()).resolves.toBeUndefined();
      await expect(svc.dispose()).resolves.toBeUndefined();
      await expect(svc.dispose()).resolves.toBeUndefined();

      expect(svc.getSessionClient()).toBe(ctx.session);
      expect(svc.health()).toEqual({ status: "healthy" });
    });
  });

  describe("health", () => {
    it("reports unhealthy before init", () => {
      const svc = new SessionService();

      expect(svc.health()).toEqual({ status: "unhealthy", detail: "ISessionClient not initialized" });
    });

    it("reports healthy after init wired ctx.session", async () => {
      const svc = new SessionService();
      await svc.init(makeMinimalContext());

      expect(svc.health()).toEqual({ status: "healthy" });
    });
  });

  describe("static properties", () => {
    it("has name 'session-service' and no dependencies", () => {
      const svc = new SessionService();
      expect(svc.name).toBe("session-service");
      expect(svc.dependencies).toEqual([]);
    });
  });
});
