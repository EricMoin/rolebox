import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { LspCapabilities, LspServerState } from "../../src/lsp/types.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async () => ({ ...await vi.importActual<typeof import("node:child_process")>("node:child_process"), spawn }));
import { LspClientManager, buildLspEnvironment } from "../../src/lsp/client-manager.ts";

function child(options: { initialize?: "fail" | "hang"; ignoreTerm?: boolean; hangRequests?: boolean } = {}) {
  const process = Object.assign(new EventEmitter(), {
    pid: 12345, exitCode: null as number | null, signalCode: null as string | null,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { write: vi.fn<(text: string) => void>() }),
    kill: vi.fn<(signal?: string) => boolean>(),
  });
  function response(id: number, result: unknown, error?: object) {
    queueMicrotask(() => {
      const body = JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) });
      process.stdout.emit("data", Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
    });
  }
  process.stdin.write.mockImplementation(text => {
    const message = JSON.parse(text.split("\r\n\r\n")[1]!) as { id?: number; method: string };
    if (message.id === undefined) return;
    if (message.method === "initialize") {
      if (options.initialize === "hang") return;
      if (options.initialize === "fail") response(message.id, null, { code: -32000, message: "Initialization failed" });
      else response(message.id, { capabilities: { hoverProvider: true } });
    } else if (message.method === "shutdown" || !options.hangRequests) response(message.id, null);
  });
  process.kill.mockImplementation((signal = "SIGTERM") => {
    if (options.ignoreTerm && signal === "SIGTERM") return true;
    process.signalCode = signal;
    process.emit("exit", null, signal);
    return true;
  });
  return process;
}

beforeEach(() => { vi.useFakeTimers(); spawn.mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("LSP process lifecycle failures", () => {
  it("clears a spawn error and ignores the failed child's late output after recovery", async () => {
    const failed = child({ initialize: "hang" });
    failed.pid = 0;
    spawn.mockImplementationOnce(() => {
      queueMicrotask(() => failed.emit("error", new Error("ENOENT")));
      return failed;
    });
    const manager = new LspClientManager("/tmp");
    await expect(manager.startServer("typescript")).rejects.toThrow("ENOENT");
    expect(manager.servers.size).toBe(0);
    spawn.mockReturnValue(child());
    await manager.startServer("typescript");
    const body = JSON.stringify({ method: "textDocument/publishDiagnostics", params: { uri: "file:///late.ts", diagnostics: [] } });
    failed.stdout.emit("data", Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
    expect(manager.getAllDiagnostics().size).toBe(0);
    expect(manager.servers.get("typescript")!.restartCount).toBe(0);
    await manager.shutdownAll();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for SIGKILL when initialize fails and SIGTERM is ignored", async () => {
    const process = child({ initialize: "fail", ignoreTerm: true });
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    const failed = expect(manager.startServer("typescript")).rejects.toThrow("Initialization failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    expect(manager.servers.size).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    await failed;
    expect(process.kill).toHaveBeenCalledWith("SIGKILL");
    expect(manager.servers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("terminates and clears a server whose initialize request times out", async () => {
    const process = child({ initialize: "hang", ignoreTerm: true });
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    const failed = expect(manager.startServer("typescript")).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(30000);
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(2000);
    await failed;
    expect(process.kill).toHaveBeenCalledWith("SIGKILL");
    expect(manager.getRunningServers()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears bookkeeping and termination listeners when kill throws", async () => {
    const process = child();
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const failure = new Error("Cannot signal process");
    process.kill.mockImplementation(() => { throw failure; });
    await expect(manager.shutdown("typescript")).rejects.toBe(failure);
    expect(manager.servers.size).toBe(0);
    expect(process.listenerCount("exit")).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not accumulate crashes across successful initializations", async () => {
    spawn.mockImplementation(() => child());
    const manager = new LspClientManager("/tmp");
    for (let index = 0; index < 5; index++) {
      await manager.startServer("typescript");
      const state = manager.servers.get("typescript")!;
      expect(state.restartCount).toBe(0);
      const childProcess = state.process;
      if (childProcess === null) throw new Error("expected a spawned process");
      (childProcess as unknown as { exitCode: number | null }).exitCode = 1;
      childProcess.emit("exit", 1, null);
    }
    expect(spawn).toHaveBeenCalledTimes(5);
    await manager.shutdownAll();
  });

  it("rejects pending requests and marks the server failed when stdin errors", async () => {
    spawn.mockReturnValue(child({ hangRequests: true }));
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const spawned = spawn.mock.results[0]!.value;
    const pending = expect(manager.request("test/hang", {}, "typescript")).rejects.toThrow("stdin failed");
    spawned.stdin.emit("error", new Error("EPIPE"));
    await pending;
    expect(manager.servers.get("typescript")?.status).toBe("failed");
    expect(vi.getTimerCount()).toBe(0);
    await manager.shutdownAll();
  });

  it("advertises the package version in initialize clientInfo", async () => {
    spawn.mockImplementation(() => child());
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version: string }).version;
    const spawned = spawn.mock.results[0]!.value;
    const writes = spawned.stdin.write.mock.calls.map((call: [string]) => call[0]);
    const initialize = writes.map((text: string) => JSON.parse(text.split("\r\n\r\n")[1]!))
      .find((message: { method?: string }) => message.method === "initialize");
    expect(initialize.params.clientInfo).toEqual({ name: "rolebox", version: packageVersion });
    await manager.shutdownAll();
  });

  it("advertises client capabilities in initialize", async () => {
    spawn.mockImplementation(() => child());
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const spawned = spawn.mock.results[0]!.value;
    const writes = spawned.stdin.write.mock.calls.map((call: [string]) => call[0]);
    const initialize = writes.map((text: string) => JSON.parse(text.split("\r\n\r\n")[1]!))
      .find((message: { method?: string }) => message.method === "initialize");
    expect(initialize.params.capabilities.textDocument.synchronization.dynamicRegistration).toBe(false);
    expect(initialize.params.capabilities.textDocument.diagnostic.dynamicRegistration).toBe(false);
    expect(initialize.params.capabilities.textDocument.rename.prepareSupport).toBe(true);
    expect(initialize.params.capabilities.textDocument.codeAction.isPreferredSupport).toBe(true);
    expect(initialize.params.capabilities.workspace.symbol.dynamicRegistration).toBe(false);
    expect(initialize.params.capabilities.general.positionEncodings).toEqual(["utf-16"]);
    await manager.shutdownAll();
  });

  it("assembles a fragmented response across many stdout chunks", async () => {
    const process = child({ hangRequests: true });
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const pending = manager.request<{ text: string }>("fragmented", {}, "typescript");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { text: "x".repeat(200_000) } });
    const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    for (let offset = 0; offset < frame.length; offset += 997) {
      process.stdout.emit("data", frame.subarray(offset, Math.min(frame.length, offset + 997)));
    }
    await expect(pending).resolves.toEqual({ text: "x".repeat(200_000) });
    await manager.shutdownAll();
  });

  it("settles bounded termination after SIGKILL even without an exit event", async () => {
    const process = child({ ignoreTerm: true });
    process.kill.mockImplementation(() => true); // no exit/error events ever
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const shutdown = manager.shutdown("typescript");
    await vi.advanceTimersByTimeAsync(0);
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(2000);
    expect(process.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(250);
    await expect(shutdown).resolves.toBeUndefined();
    expect(manager.servers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limits consecutive startup failures and permits an explicit restart", async () => {
    spawn.mockImplementation(() => child({ initialize: "fail" }));
    const manager = new LspClientManager("/tmp");
    for (let index = 0; index < 3; index++) await expect(manager.startServer("typescript")).rejects.toThrow("Initialization failed");
    await expect(manager.startServer("typescript")).rejects.toThrow("exceeded max restart attempts");
    expect(spawn).toHaveBeenCalledTimes(3);
    spawn.mockImplementation(() => child());
    await manager.restartServer("typescript");
    expect(manager.servers.get("typescript")!.restartCount).toBe(0);
    await manager.shutdownAll();
  });

  it("joins shutdown during initialization and prevents a replacement spawn until cleanup completes", async () => {
    const process = child({ initialize: "hang", ignoreTerm: true });
    spawn.mockReturnValue(process);
    const manager = new LspClientManager("/tmp");
    const start = expect(manager.startServer("typescript")).rejects.toThrow("shutting down");
    const stop = manager.shutdown("typescript");
    expect(manager.shutdown("typescript")).toBe(stop);
    await expect(manager.startServer("typescript")).rejects.toThrow("shutting down");
    await vi.advanceTimersByTimeAsync(2000);
    await stop;
    await start;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(manager.servers.size).toBe(0);
    expect(JSON.stringify(process.stdin.write.mock.calls)).not.toContain('"initialized"');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels in-flight requests and refuses new requests during shutdown", async () => {
    spawn.mockReturnValue(child({ hangRequests: true, ignoreTerm: true }));
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    const request = expect(manager.request("test/hang", {}, "typescript")).rejects.toThrow("shutting down");
    const stop = manager.shutdown("typescript");
    await expect(manager.request("test/new", {}, "typescript")).rejects.toThrow("shutting down");
    await vi.advanceTimersByTimeAsync(2000);
    await request;
    await stop;
    expect(manager.servers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("diagnostic availability", () => {
  function fixture(capabilities: LspCapabilities = {}) {
    const manager = new LspClientManager("/tmp");
    const state: LspServerState = { languageId: "typescript", process: null, capabilities, status: "running",
      startedAt: new Date(), pendingRequests: new Map(), diagnosticCache: new Map(), documentVersions: new Map([["file:///file.ts", 1]]), restartCount: 0 };
    manager.servers.set("typescript", state);
    return { manager, state, uri: "file:///file.ts" };
  }

  it("returns unavailable and suppresses repeated waits for the same version", async () => {
    const { manager, state, uri } = fixture();
    const wait = vi.spyOn(manager, "waitForDiagnostics");
    const first = manager.readDiagnostics(uri, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(first).resolves.toBeUndefined();
    await expect(manager.readDiagnostics(uri, "typescript", 10)).resolves.toBeUndefined();
    expect(wait).toHaveBeenCalledTimes(1);
    state.diagnosticCache.set(uri, []);
    await expect(manager.readDiagnostics(uri, "typescript")).resolves.toEqual([]);
  });

  it("retries after the document version changes or the cooldown expires", async () => {
    const { manager, state, uri } = fixture();
    const wait = vi.spyOn(manager, "waitForDiagnostics");
    let pending = manager.readDiagnostics(uri, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10); await pending;
    state.documentVersions!.set(uri, 2);
    pending = manager.readDiagnostics(uri, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10); await pending;
    await vi.advanceTimersByTimeAsync(30000);
    pending = manager.readDiagnostics(uri, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10); await pending;
    expect(wait).toHaveBeenCalledTimes(3);
  });

  it("uses pull diagnostics when advertised and retains an explicitly empty result", async () => {
    const { manager, uri } = fixture({ diagnosticProvider: {} });
    const request = vi.spyOn(manager, "request").mockResolvedValue({ kind: "full", items: [] });
    await expect(manager.readDiagnostics(uri, "typescript")).resolves.toEqual([]);
    expect(request).toHaveBeenCalledWith("textDocument/diagnostic", { textDocument: { uri } }, "typescript", 5000);
    await expect(manager.readDiagnostics(uri, "typescript")).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("drops closed documents from aggregate diagnostics and ignores late publications", async () => {
    const { manager, state, uri } = fixture();
    state.closedDocuments = new Set();
    state.diagnosticCache.set(uri, []);
    manager.forgetDocument(uri);
    expect(manager.getAllDiagnostics().size).toBe(0);
    expect(state.documentVersions!.has(uri)).toBe(false);
    expect(state.closedDocuments.has(uri)).toBe(true);
  });

  it("wakes a diagnostics waiter when the document is forgotten", async () => {
    const { manager, state, uri } = fixture();
    state.closedDocuments = new Set();
    const waiting = expect(manager.waitForDiagnostics(uri, "typescript", 5000))
      .rejects.toThrow("closed while waiting for diagnostics");
    manager.forgetDocument(uri);
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prunes expired diagnostic misses when new waits start", async () => {
    const { manager, uri } = fixture();
    const misses = (manager as unknown as { diagnosticMisses: Map<string, unknown> }).diagnosticMisses;
    const other = "file:///other.ts";
    let pending = manager.readDiagnostics(uri, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toBeUndefined();
    expect(misses.size).toBe(1);

    await vi.advanceTimersByTimeAsync(30_001);
    pending = manager.readDiagnostics(other, "typescript", 10);
    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toBeUndefined();
    expect(misses.size).toBe(1);
    expect([...misses.keys()][0]).toContain(other);
  });
});


describe("LSP subprocess environment", () => {
  it("forwards only the allowlisted environment and drops secret sentinels", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sentinel-openai-secret");
    vi.stubEnv("GITHUB_TOKEN", "sentinel-github-token");
    vi.stubEnv("LANG", "C");
    spawn.mockImplementation(() => child());
    const manager = new LspClientManager("/tmp");
    await manager.startServer("typescript");
    try {
      expect(spawn).toHaveBeenCalledTimes(1);
      const options = spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv };
      const env = options.env!;
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(Object.values(env)).not.toContain("sentinel-openai-secret");
      expect(Object.values(env)).not.toContain("sentinel-github-token");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.LANG).toBe("C");
      if (process.env.HOME !== undefined) expect(env.HOME).toBe(process.env.HOME);
    } finally {
      await manager.shutdownAll();
    }
  });

  it("keeps documented toolchain variables but never arbitrary secrets", () => {
    const env = buildLspEnvironment({
      PATH: "/bin",
      HOME: "/home/user",
      LANG: "en_US.UTF-8",
      JAVA_HOME: "/opt/jdk",
      OPENAI_API_KEY: "secret",
      NPM_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/user", LANG: "en_US.UTF-8", JAVA_HOME: "/opt/jdk" });
  });
});
