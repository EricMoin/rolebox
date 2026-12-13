import { describe, it, expect, beforeEach, vi } from "vitest";
import { LspClientManager } from "../../src/lsp/client-manager.ts";
import { isServerAvailable } from "../../src/lsp/servers.ts";
import { dispatchMessage } from "../../src/lsp/rpc-handler.ts";
import type { Diagnostic, LspServerState } from "../../src/lsp/types.ts";

// ---------------------------------------------------------------------------
// constructor
// ---------------------------------------------------------------------------

describe("constructor", () => {
  it("initializes directory, empty servers, message counter and detected languages", () => {
    const mgr = new LspClientManager(process.cwd());
    expect(mgr.directory).toBe(process.cwd());
    expect(mgr.servers.size).toBe(0);
    expect(mgr.messageIdCounter).toBe(0);
    expect(Array.isArray(mgr.detectedLanguages)).toBe(true);
    expect(mgr.detectedLanguages.every((languageId) => typeof languageId === "string")).toBe(true);
  });

  it.skipIf(!isServerAvailable("typescript"))("detects typescript in the rolebox project directory", () => {
    const mgr = new LspClientManager(process.cwd());
    expect(mgr.detectedLanguages).toContain("typescript");
  });
});

// ---------------------------------------------------------------------------
// getDiagnostics / getAllDiagnostics
// ---------------------------------------------------------------------------

describe("getDiagnostics / getAllDiagnostics", () => {
  let mgr: LspClientManager;

  beforeEach(() => {
    mgr = new LspClientManager("/tmp");
  });

  it("getDiagnostics returns empty array when no diagnostics exist", () => {
    const result = mgr.getDiagnostics("file:///test.ts");
    expect(result).toEqual([]);
  });

  it("getDiagnostics returns cached diagnostics", () => {
    const diags: Diagnostic[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: "error" },
    ];
    // Manually seed the diagnostic cache using internal state
    const state = {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "running" as const,
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map<string, Diagnostic[]>().set("file:///test.ts", diags),
      restartCount: 0,
    };
    mgr.servers.set("typescript", state);

    expect(mgr.getDiagnostics("file:///test.ts")).toEqual(diags);
  });

  it("getDiagnostics searches all servers", () => {
    const diags: Diagnostic[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 2, message: "warn" },
    ];
    const state1 = {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "running" as const,
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    };
    const state2 = {
      languageId: "python",
      process: null,
      capabilities: null,
      status: "running" as const,
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map<string, Diagnostic[]>().set("file:///test.py", diags),
      restartCount: 0,
    };
    mgr.servers.set("typescript", state1);
    mgr.servers.set("python", state2);

    expect(mgr.getDiagnostics("file:///test.py")).toEqual(diags);
  });

  it("getAllDiagnostics returns merged map", () => {
    const diags1: Diagnostic[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "e1" },
    ];
    const diags2: Diagnostic[] = [
      { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }, severity: 2, message: "w1" },
    ];
    const state = {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "running" as const,
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map<string, Diagnostic[]>()
        .set("file:///a.ts", diags1)
        .set("file:///b.ts", diags2),
      restartCount: 0,
    };
    mgr.servers.set("typescript", state);

    const merged = mgr.getAllDiagnostics();
    expect(merged.get("file:///a.ts")).toEqual(diags1);
    expect(merged.get("file:///b.ts")).toEqual(diags2);
    expect(merged.size).toBe(2);
  });

  it("getAllDiagnostics returns empty map when no servers", () => {
    const merged = mgr.getAllDiagnostics();
    expect(merged.size).toBe(0);
  });
});

describe("waitForDiagnostics", () => {
  it("distinguishes a published empty result from an unpublished result", async () => {
    const mgr = new LspClientManager("/tmp");
    mgr.servers.set("typescript", {
      languageId: "typescript", process: null, capabilities: {}, status: "running", startedAt: new Date(),
      pendingRequests: new Map(), diagnosticCache: new Map([["file:///clean.ts", []]]), restartCount: 0,
    });
    await expect(mgr.waitForDiagnostics("file:///clean.ts", "typescript")).resolves.toEqual([]);
    await expect(mgr.waitForDiagnostics("file:///unpublished.ts", "typescript", 10)).rejects.toThrow("Timed out waiting for diagnostics");
  });

  it("rejects a diagnostics wait when its server shuts down", async () => {
    const mgr = new LspClientManager("/tmp");
    mgr.servers.set("typescript", {
      languageId: "typescript", process: null, capabilities: {}, status: "dead", startedAt: new Date(),
      pendingRequests: new Map(), diagnosticCache: new Map(), restartCount: 0,
    });
    const state = mgr.servers.get("typescript")!;
    state.status = "running";
    const waiting = expect(mgr.waitForDiagnostics("file:///pending.ts", "typescript")).rejects.toThrow("stopped before publishing diagnostics");
    state.status = "dead";
    await mgr.shutdown("typescript");
    await waiting;
  });
});

// ---------------------------------------------------------------------------
// getRunningServers / getServerCapabilities
// ---------------------------------------------------------------------------

describe("getRunningServers / getServerCapabilities", () => {
  let mgr: LspClientManager;

  beforeEach(() => {
    mgr = new LspClientManager("/tmp");
  });

  it("getRunningServers returns empty when no servers", () => {
    expect(mgr.getRunningServers()).toEqual([]);
  });

  it("getRunningServers returns server info with pid -1 when process is null", () => {
    const startedAt = new Date("2025-01-01");
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: { hoverProvider: true },
      status: "running",
      startedAt,
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    const servers = mgr.getRunningServers();
    expect(servers).toHaveLength(1);
    expect(servers[0]!.languageId).toBe("typescript");
    expect(servers[0]!.pid).toBe(-1);
    expect(servers[0]!.status).toBe("running");
    expect(servers[0]!.capabilities).toEqual({ hoverProvider: true });
    expect(servers[0]!.startedAt).toBe(startedAt);
  });

  it("getRunningServers includes pid from process", () => {
    const fakeProc = { pid: 42 } as any;
    mgr.servers.set("go", {
      languageId: "go",
      process: fakeProc,
      capabilities: null,
      status: "running",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    const servers = mgr.getRunningServers();
    expect(servers[0]!.pid).toBe(42);
  });

  it("getServerCapabilities returns null for unknown server", () => {
    expect(mgr.getServerCapabilities("unknown")).toBeNull();
  });

  it("getServerCapabilities returns capabilities for known server", () => {
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: { completionProvider: {} },
      status: "running",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    expect(mgr.getServerCapabilities("typescript")).toEqual({ completionProvider: {} });
  });

  it("getServerCapabilities returns null when capabilities is null", () => {
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "starting",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    expect(mgr.getServerCapabilities("typescript")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// shutdown / shutdownAll (without real child process)
// ---------------------------------------------------------------------------

describe("shutdown", () => {
  let mgr: LspClientManager;

  beforeEach(() => {
    mgr = new LspClientManager("/tmp");
  });

  it("is a no-op for a missing server", async () => {
    // Should not throw
    await mgr.shutdown("nonexistent");
    expect(mgr.servers.size).toBe(0);
  });

  it("cancels pending requests on shutdown", async () => {
    const timeout = setTimeout(() => {}, 10000);
    const reject = vi.fn<(error: Error) => void>(() => {});
    const resolve = vi.fn(() => {});
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "dead",
      startedAt: new Date(),
      pendingRequests: new Map().set(1, { resolve, reject, timeout }),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    await mgr.shutdown("typescript");
    const errArg = reject.mock.calls[0]![0];
    expect(errArg.message).toContain("shutting down");
    clearTimeout(timeout);
  });

  it("removes server entry after shutdown", async () => {
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "dead",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    await mgr.shutdown("typescript");
    expect(mgr.servers.has("typescript")).toBe(false);
  });

  it("calls shutdownAll and removes all servers", async () => {
    mgr.servers.set("ts", {
      languageId: "ts",
      process: null,
      capabilities: null,
      status: "dead",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });
    mgr.servers.set("py", {
      languageId: "py",
      process: null,
      capabilities: null,
      status: "dead",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    });

    await mgr.shutdownAll();
    expect(mgr.servers.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// request (with mocked server state)
// ---------------------------------------------------------------------------

describe("request", () => {
  let mgr: LspClientManager;

  beforeEach(() => {
    mgr = new LspClientManager("/tmp");
  });

  it("throws when languageId cannot be resolved from params", async () => {
    await expect(mgr.request("someMethod", {})).rejects.toThrow(
      "Cannot determine languageId for request",
    );
  });

  it("throws when auto-start fails for unknown language", async () => {
    await expect(mgr.request("someMethod", {}, "$$$nonexistent$$$")).rejects.toThrow(
      "No LSP server configuration found for language",
    );
  });





  it("throws when server is dead with exhausted restart attempts", async () => {
    mgr.servers.set("typescript", {
      languageId: "typescript",
      process: null,
      capabilities: null,
      status: "dead",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 3,
    });

    await expect(mgr.request("someMethod", {}, "typescript")).rejects.toThrow(
      "exceeded max restart attempts",
    );
  });
});

// ---------------------------------------------------------------------------
// notify (without real child process)
// ---------------------------------------------------------------------------

describe("notify", () => {
  let mgr: LspClientManager;

  beforeEach(() => {
    mgr = new LspClientManager("/tmp");
  });

  it("skips unresolved language and non-running servers without writing", () => {
    mgr.notify("textDocument/didOpen", {});
    expect(mgr.servers.size).toBe(0);

    const write = vi.fn();
    const state: LspServerState = {
      languageId: "typescript",
      process: { stdin: { write } } as unknown as LspServerState["process"],
      capabilities: null,
      status: "starting",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    };
    mgr.servers.set("typescript", state);

    mgr.notify("textDocument/didOpen", {}, "typescript");
    expect(write).not.toHaveBeenCalled();
    expect(mgr.servers.get("typescript")?.status).toBe("starting");
  });
});

// ---------------------------------------------------------------------------
// messageIdCounter
// ---------------------------------------------------------------------------

describe("messageIdCounter", () => {
  function readWrittenId(frame: string): number {
    const body = JSON.parse(frame.split("\r\n\r\n")[1]!) as { id: number };
    return body.id;
  }

  it("increments on each request call and writes the id into the frame", async () => {
    const mgr = new LspClientManager("/tmp");
    const frames: string[] = [];
    const state: LspServerState = {
      languageId: "typescript",
      process: {
        stdin: { write: (frame: string) => { frames.push(frame); } },
      } as unknown as LspServerState["process"],
      capabilities: null,
      status: "running",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      restartCount: 0,
    };
    mgr.servers.set("typescript", state);

    const first = mgr.request<string>("test/first", {}, "typescript");
    expect(mgr.messageIdCounter).toBe(1);
    const firstId = readWrittenId(frames[0]!);
    expect(firstId).toBe(1);
    dispatchMessage("typescript", state, { jsonrpc: "2.0", id: firstId, result: "first-ok" });
    await expect(first).resolves.toBe("first-ok");

    const second = mgr.request<string>("test/second", {}, "typescript");
    expect(mgr.messageIdCounter).toBe(2);
    const secondId = readWrittenId(frames[1]!);
    expect(secondId).toBe(2);
    expect(secondId).toBe(firstId + 1);
    dispatchMessage("typescript", state, { jsonrpc: "2.0", id: secondId, result: "second-ok" });
    await expect(second).resolves.toBe("second-ok");
  });
});
