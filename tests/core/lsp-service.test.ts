import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LspService } from "../../src/core/services/lsp-service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { __resetForTest } from "../../src/logger.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

// ── helpers ────────────────────────────────────────────────────────

function makeContext(overrides?: Partial<PluginContext>): PluginContext {
  return {
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core: undefined as any,
    bus: undefined as any,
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

// ── tests ──────────────────────────────────────────────────────────

describe("LspService", () => {
  beforeEach(() => {
    __resetForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetForTest();
  });

  describe("init", () => {
    it("creates LspClientManager and LspDocumentManager accessible via getters", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      const clientMgr = svc.getLspClientManager();
      expect(clientMgr).toBeDefined();
      expect(clientMgr.constructor.name).toBe("LspClientManager");

      const docMgr = svc.getLspDocumentManager();
      expect(docMgr).toBeDefined();
      expect(docMgr.constructor.name).toBe("LspDocumentManager");
    });

    it("re-init shuts down the previous generation before replacing managers", async () => {
      const svc = new LspService();
      await svc.init(makeContext());
      const oldClient = svc.getLspClientManager();
      const oldDocs = svc.getLspDocumentManager();
      const shutdownAll = vi.spyOn(oldClient, "shutdownAll").mockResolvedValue(undefined);
      const closeAll = vi.spyOn(oldDocs, "closeAll").mockImplementation(() => {});

      await svc.init(makeContext());

      expect(closeAll).toHaveBeenCalledWith(oldClient);
      expect(shutdownAll).toHaveBeenCalledTimes(1);
      expect(svc.getLspClientManager()).not.toBe(oldClient);
      expect(svc.getLspDocumentManager()).not.toBe(oldDocs);
    });
  });

  describe("health()", () => {
    it("returns degraded before init when the client manager is missing", () => {
      const svc = new LspService();
      expect(svc.health()).toEqual({ status: "degraded", detail: "LSP client manager not initialized" });
    });

    it("returns healthy with detail when no LSP servers configured", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      const h = svc.health();
      expect(h.status).toBe("healthy");
      expect(h.detail).toBe("no LSP servers configured");
    });

    it("returns unhealthy when all servers failed", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      // Inject failed servers into the client manager
      const mgr = svc.getLspClientManager();
      mgr.servers.set("typescript", {
        languageId: "typescript",
        status: "failed",
        process: null,
        capabilities: {},
        startedAt: new Date(),
        pendingRequests: new Map(),
        diagnosticCache: new Map(),
        restartCount: 0,
      });
      mgr.servers.set("python", {
        languageId: "python",
        status: "failed",
        process: null,
        capabilities: {},
        startedAt: new Date(),
        pendingRequests: new Map(),
        diagnosticCache: new Map(),
        restartCount: 0,
      });

      const h = svc.health();
      expect(h.status).toBe("unhealthy");
      expect(h.detail).toBe("all 2 LSP servers failed");
    });

    it("returns degraded when some servers are dead", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getLspClientManager();
      mgr.servers.set("typescript", {
        languageId: "typescript",
        status: "running",
        process: null,
        capabilities: {},
        startedAt: new Date(),
        pendingRequests: new Map(),
        diagnosticCache: new Map(),
        restartCount: 0,
      });
      mgr.servers.set("python", {
        languageId: "python",
        status: "dead",
        process: null,
        capabilities: {},
        startedAt: new Date(),
        pendingRequests: new Map(),
        diagnosticCache: new Map(),
        restartCount: 0,
      });

      const h = svc.health();
      expect(h.status).toBe("degraded");
      expect(h.detail).toBe("1/2 LSP servers dead");
    });

    it("returns healthy when all servers are running", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getLspClientManager();
      mgr.servers.set("typescript", {
        languageId: "typescript",
        status: "running",
        process: null,
        capabilities: {},
        startedAt: new Date(),
        pendingRequests: new Map(),
        diagnosticCache: new Map(),
        restartCount: 0,
      });

      const h = svc.health();
      expect(h.status).toBe("healthy");
    });
  });

  describe("getTools()", () => {
    it("returns a non-empty tools map after init", async () => {
      const svc = new LspService();
      const ctx = makeContext();
      await svc.init(ctx);

      const tools = svc.getTools();
      expect(tools).toBeDefined();
      expect(typeof tools).toBe("object");
      expect(Object.keys(tools).length).toBeGreaterThan(0);

      // Spot-check a few known LSP tool names
      expect(tools.lsp_diagnostics).toBeDefined();
      expect(tools.lsp_hover).toBeDefined();
      expect(tools.lsp_goto_definition).toBeDefined();
      expect(tools.lsp_completion).toBeDefined();
    });
  });

  describe("dispose", () => {
    it("closes open documents and shuts down configured LSP clients", async () => {
      const svc = new LspService();
      await svc.init(makeContext());
      const clientManager = svc.getLspClientManager();
      const documentManager = svc.getLspDocumentManager();
      const shutdownAll = vi.spyOn(clientManager, "shutdownAll").mockResolvedValue(undefined);
      const closeAll = vi.spyOn(documentManager, "closeAll").mockImplementation(() => {});

      await expect(svc.dispose()).resolves.toBeUndefined();

      expect(closeAll).toHaveBeenCalledWith(clientManager);
      expect(shutdownAll).toHaveBeenCalledTimes(1);
    });

    it("clears managers and keeps shutdown failures non-fatal", async () => {
      const logState = beginLogTest();
      try {
        const svc = new LspService();
        await svc.init(makeContext());
        const clientManager = svc.getLspClientManager();
        const documentManager = svc.getLspDocumentManager();
        vi.spyOn(documentManager, "closeAll").mockImplementation(() => {
          throw new Error("close failed");
        });
        vi.spyOn(clientManager, "shutdownAll").mockRejectedValue(new Error("shutdown failed"));

        await expect(svc.dispose()).resolves.toBeUndefined();

        expect(svc.health()).toEqual({
          status: "degraded",
          detail: "LSP client manager not initialized",
        });
        expect(() => svc.getLspClientManager()).toThrow("not initialized");
        expect(() => svc.getLspDocumentManager()).toThrow("not initialized");
      } finally {
        endLogTest(logState);
      }
    });
  });
});
