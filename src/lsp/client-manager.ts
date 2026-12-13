import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileUri, normalizeDocumentUri } from "./uri.ts";
import { EventEmitter } from "node:events";
import { createSubLogger, formatError } from "../logger.ts";
import { autoDetectServers, getServerConfig, getLanguageIdFromExtension } from "./servers.ts";
import type { Diagnostic, InitializeParams, InitializeResult, LspCapabilities, LspServerState } from "./types.ts";
import { LspRequestTimeoutError } from "./errors.ts";
import { writeMessage, processBuffer, dispatchMessage, resolveLanguageIdFromParams } from "./rpc-handler.ts";

const log = createSubLogger("lsp:client");
const REQUEST_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const MAX_RESTART_ATTEMPTS = 3;
const DIAGNOSTIC_RETRY_MS = 30_000;

/**
 * Environment names passed through to language-server subprocesses.
 *
 * Language servers are third-party executables auto-detected from PATH, so the
 * host environment is not inherited wholesale (API keys, provider tokens and CI
 * credentials must not leak). Only runtime basics (PATH/HOME/locale/temp and
 * Windows equivalents) plus documented, non-secret language-toolchain variables
 * are forwarded.
 */
export const LSP_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP",
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_NUMERIC", "LC_TIME", "LC_COLLATE", "LC_MONETARY", "TZ",
  "SystemRoot", "SystemDrive", "windir", "COMSPEC", "PATHEXT",
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "JAVA_HOME", "JDK_HOME",
  "GOROOT", "GOPATH", "GOMODCACHE", "GOCACHE", "GOFLAGS", "GOTOOLCHAIN",
  "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "RUSTFLAGS",
  "VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_ROOT", "PYTHONPATH",
  "NODE_PATH", "NODE_ENV",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
];

/** Build the allowlisted environment for a language-server child process. */
export function buildLspEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of LSP_ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

let clientVersion: string | undefined;
/** Package version advertised to language servers (read once). */
function lspClientVersion(): string {
  if (clientVersion === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version?: unknown };
      clientVersion = typeof pkg.version === "string" ? pkg.version : "0.0.0";
    } catch {
      clientVersion = "0.0.0";
    }
  }
  return clientVersion;
}

class DiagnosticsTimeoutError extends Error {}

interface ServerBuffer {
  buffer: Buffer;
  state: LspServerState;
  /** Growable backing store; avoids copying the whole partial frame per chunk. */
  storage?: Buffer;
  used?: number;
}

function appendServerChunk(sb: ServerBuffer, chunk: Buffer): void {
  let storage = sb.storage;
  if (!storage) {
    storage = Buffer.allocUnsafe(Math.max(chunk.length, 1024));
    sb.storage = storage;
    sb.used = 0;
  }
  let used = sb.used ?? 0;
  const needed = used + chunk.length;
  if (needed > storage.length) {
    let capacity = storage.length;
    while (capacity < needed) capacity *= 2;
    const next = Buffer.allocUnsafe(capacity);
    sb.buffer.copy(next, 0);
    storage = next;
    sb.storage = storage;
  }
  chunk.copy(storage, used);
  used += chunk.length;
  sb.used = used;
  sb.buffer = storage.subarray(0, used);
}

function compactServerBuffer(sb: ServerBuffer): void {
  const remaining = sb.buffer.length;
  if (remaining === 0) {
    sb.storage = undefined;
    sb.used = 0;
    return;
  }
  const storage = sb.storage;
  if (!storage) return;
  const offset = sb.buffer.byteOffset - storage.byteOffset;
  if (offset > 0) {
    storage.copyWithin(0, offset, offset + remaining);
    sb.buffer = storage.subarray(0, remaining);
  }
  sb.used = remaining;
}

export class LspClientManager {
  readonly directory: string;
  readonly servers: Map<string, LspServerState> = new Map();
  readonly detectedLanguages: string[];
  messageIdCounter = 0;

  private readonly buffers: Map<string, ServerBuffer> = new Map();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, number>();
  private readonly terminating = new WeakMap<object, Promise<void>>();
  private readonly diagnosticMisses = new Map<string, { state: LspServerState; version?: number; until: number }>();
  private readonly diagnosticChanges = new EventEmitter().setMaxListeners(0);

  constructor(directory: string) {
    this.directory = directory;
    this.detectedLanguages = autoDetectServers(directory);
  }

  // -----------------------------------------------------------------------
  // Server lifecycle
  // -----------------------------------------------------------------------

  startServer(languageId: string): Promise<void> {
    if (this.stopping.has(languageId)) return Promise.reject(new Error(`Server ${languageId} is shutting down`));
    const pending = this.starting.get(languageId);
    if (pending) return pending;
    const existing = this.servers.get(languageId);
    if (existing?.status === "running") return Promise.resolve();
    if ((this.failures.get(languageId) ?? existing?.restartCount ?? 0) >= MAX_RESTART_ATTEMPTS) {
      return Promise.reject(new Error(`Server ${languageId} exceeded max restart attempts (${MAX_RESTART_ATTEMPTS})`));
    }
    const start = this.initializeServer(languageId);
    this.starting.set(languageId, start);
    const clear = () => { if (this.starting.get(languageId) === start) this.starting.delete(languageId); };
    void start.then(clear, clear);
    return start;
  }

  private async initializeServer(languageId: string): Promise<void> {
    const existing = this.servers.get(languageId);

    const config = getServerConfig(languageId);
    if (!config) {
      throw new Error(`No LSP server configuration found for language "${languageId}"`);
    }

    const child = spawn(config.command, config.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.directory,
      env: buildLspEnvironment(),
    });

    const state: LspServerState = {
      languageId,
      process: child,
      capabilities: null,
      status: "starting",
      startedAt: new Date(),
      pendingRequests: new Map(),
      diagnosticCache: new Map(),
      documentVersions: new Map(),
      closedDocuments: new Set(),
      restartCount: this.failures.get(languageId) ?? existing?.restartCount ?? 0,
    };

    this.servers.set(languageId, state);
    this.buffers.set(languageId, { buffer: Buffer.alloc(0), state });

    child.stdout?.on("data", (chunk: Buffer) => {
      const sb = this.buffers.get(languageId);
      if (!sb || sb.state !== state) return;
      appendServerChunk(sb, chunk);
      try {
        processBuffer(this.buffers, languageId, (lid, s, msg) => {
          dispatchMessage(lid, s, msg);
          if (msg && typeof msg === "object" && (msg as { method?: unknown }).method === "textDocument/publishDiagnostics") {
            this.diagnosticChanges.emit(lid);
          }
        });
      } finally {
        compactServerBuffer(sb);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) log.warn(`[${languageId}][stderr] ${text}`);
    });

    const stdin = child.stdin as unknown as {
      on?: (event: "error", listener: (error: Error) => void) => unknown;
    } | null | undefined;
    if (stdin && typeof stdin.on === "function") {
      stdin.on("error", (error: Error) => {
        log.error(`Server ${languageId} stdin error: ${formatError(error).message}`);
        if (this.servers.get(languageId) !== state) return;
        for (const [, entry] of state.pendingRequests) {
          clearTimeout(entry.timeout);
          entry.reject(new Error(`Server ${languageId} stdin failed: ${formatError(error).message}`));
        }
        state.pendingRequests.clear();
        if (state.status !== "stopping") state.status = "failed";
        this.diagnosticChanges.emit(languageId);
      });
    }

    child.on("exit", (code: number | null, signal: string | null) => {
      log.warn(`Server ${languageId} exited (code=${code}, signal=${signal})`);
      const s = this.servers.get(languageId);
      if (s === state) {
        s.status = "dead";
        for (const [, entry] of s.pendingRequests) {
          clearTimeout(entry.timeout);
          entry.reject(new Error(`Server ${languageId} exited unexpectedly (code=${code}, signal=${signal})`));
        }
        s.pendingRequests.clear();
        this.buffers.delete(languageId);
        this.diagnosticChanges.emit(languageId);
      }
    });

    child.on("error", (err: Error) => {
      log.error(`Failed to spawn server ${languageId}: ${formatError(err).message}`);
      const s = this.servers.get(languageId);
      if (s === state) {
        if (s.status !== "stopping") s.status = "failed";
        for (const [, entry] of s.pendingRequests) {
          clearTimeout(entry.timeout);
          entry.reject(err);
        }
        s.pendingRequests.clear();
        this.buffers.delete(languageId);
        this.diagnosticChanges.emit(languageId);
      }
    });

    try {
      const params: InitializeParams = {
        processId: process.pid,
        rootUri: fileUri(this.directory),
        capabilities: this._buildClientCapabilities(),
        clientInfo: { name: "rolebox", version: lspClientVersion() },
      };
      const result = await this.request<InitializeResult | null>("initialize", params, languageId);

      if (this.servers.get(languageId) !== state || state.status !== "starting" || this.stopping.has(languageId)) {
        await this.terminate(child);
        throw new Error(`Server ${languageId} was stopped during initialization`);
      }
      const capabilities = result && typeof result === "object" ? result.capabilities : undefined;
      state.capabilities = capabilities && typeof capabilities === "object" ? capabilities : null;
      state.status = "running";
      this.notify("initialized", {}, languageId);
      state.restartCount = 0;
      this.failures.delete(languageId);
      log.info(`Server ${languageId} initialized`);
    } catch (err) {
      if (this.servers.get(languageId) === state && state.status !== "stopping" && !this.stopping.has(languageId)) {
        state.status = "failed";
        state.restartCount = (this.failures.get(languageId) ?? 0) + 1;
        this.failures.set(languageId, state.restartCount);
      }
      try { await this.terminate(child); }
      finally { this.forgetServer(languageId, state); }
      log.error(`Initialize handshake failed for ${languageId}: ${formatError(err).message}`);
      throw err;
    }

    log.info(`Server ${languageId} is now running`);
  }

  async restartServer(languageId: string): Promise<void> {
    await this.shutdown(languageId);
    this.failures.delete(languageId);
    await this.startServer(languageId);
  }

  // -----------------------------------------------------------------------
  // JSON-RPC request / notify
  // -----------------------------------------------------------------------

  async request<T>(method: string, params: object, languageId?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!languageId) {
      languageId = resolveLanguageIdFromParams(params);
    }
    if (!languageId) {
      throw new Error("Cannot determine languageId for request. Provide languageId or include textDocument.uri in params.");
    }
    if (method !== "shutdown" && this.stopping.has(languageId)) {
      throw new Error(`Server ${languageId} is shutting down`);
    }

    let state = this.servers.get(languageId);
    if ((!state || state.status !== "running") && method !== "shutdown" && method !== "initialize") {
      if (state && (state.restartCount ?? 0) >= MAX_RESTART_ATTEMPTS) {
        throw new Error(`Server ${languageId} exceeded max restart attempts (${MAX_RESTART_ATTEMPTS})`);
      }
      await this.startServer(languageId);
      state = this.servers.get(languageId)!;
    }

    if (!state) throw new Error(`Server ${languageId} not found`);
    if (state.status !== "running" && state.status !== "starting" && !(method === "shutdown" && state.status === "stopping")) {
      throw new Error(`Server ${languageId} status is "${state.status}"`);
    }
    if (!state.process) throw new Error(`Server ${languageId} has no process`);

    const id = ++this.messageIdCounter;
    const message = { jsonrpc: "2.0", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        state!.pendingRequests.delete(id);
        reject(new LspRequestTimeoutError(method, timeoutMs));
      }, timeoutMs);

      state!.pendingRequests.set(id, {
        resolve: (value: unknown) => resolve(value as T),
        reject,
        timeout,
      });

      try {
        writeMessage(state!.process!, message);
      } catch (err) {
        clearTimeout(timeout);
        state!.pendingRequests.delete(id);
        reject(new Error(`Failed to write message: ${formatError(err).message}`));
      }
    });
  }

  notify(method: string, params: object, languageId?: string): void {
    if (!languageId) {
      languageId = resolveLanguageIdFromParams(params);
    }
    if (!languageId) {
      log.warn("Cannot determine languageId for notification; skipping.");
      return;
    }

    const state = this.servers.get(languageId);
    if (!state || state.status !== "running" || !state.process) {
      log.warn(`Cannot notify "${method}" — server ${languageId} not running`);
      return;
    }

    try {
      writeMessage(state.process, { jsonrpc: "2.0", method, params });
    } catch (err) {
      log.warn(`Cannot notify "${method}" — server ${languageId} write failed: ${formatError(err).message}`);
    }
  }

  // -----------------------------------------------------------------------
  // Diagnostics
  // -----------------------------------------------------------------------

  getDiagnostics(uri: string): Diagnostic[] {
    uri = normalizeDocumentUri(uri);
    for (const state of this.servers.values()) {
      const diags = state.diagnosticCache.get(uri);
      if (diags) return diags;
    }
    return [];
  }

  getAllDiagnostics(): Map<string, Diagnostic[]> {
    const merged = new Map<string, Diagnostic[]>();
    for (const state of this.servers.values()) {
      for (const [uri, diags] of state.diagnosticCache) {
        if (!merged.has(uri)) merged.set(uri, diags);
      }
    }
    return merged;
  }

  private pruneDiagnosticMisses(now: number): void {
    for (const [key, miss] of this.diagnosticMisses) {
      if (miss.until <= now) this.diagnosticMisses.delete(key);
    }
  }

  async readDiagnostics(uri: string, languageId: string, timeoutMs = 5000): Promise<Diagnostic[] | undefined> {
    uri = normalizeDocumentUri(uri);
    this.pruneDiagnosticMisses(Date.now());
    const state = this.servers.get(languageId);
    if (!state || state.status !== "running") throw new Error(`Server ${languageId} is not running`);
    const cached = state.diagnosticCache.get(uri);
    if (cached !== undefined) return cached;
    const key = `${languageId}\0${uri}`;
    const version = state.documentVersions?.get(uri);
    const miss = this.diagnosticMisses.get(key);
    if (miss?.state === state && miss.version === version && miss.until > Date.now()) return undefined;
    const deadline = Date.now() + timeoutMs;
    if (state.capabilities?.diagnosticProvider) {
      try {
        const report = await this.request<{ kind: string; items?: Diagnostic[] }>(
          "textDocument/diagnostic", { textDocument: { uri } }, languageId, timeoutMs,
        );
        if (this.servers.get(languageId) === state && !state.closedDocuments?.has(uri) &&
          state.documentVersions?.get(uri) === version && report?.kind === "full" && Array.isArray(report.items)) {
          state.diagnosticCache.set(uri, report.items);
          this.diagnosticMisses.delete(key);
          return report.items;
        }
      } catch (error) {
        if (this.servers.get(languageId) !== state || state.status !== "running") throw error;
      }
    }
    try {
      const diagnostics = await this.waitForDiagnostics(uri, languageId, Math.max(0, deadline - Date.now()));
      this.diagnosticMisses.delete(key);
      return diagnostics;
    } catch (error) {
      if (!(error instanceof DiagnosticsTimeoutError)) throw error;
      this.diagnosticMisses.set(key, { state, version, until: Date.now() + DIAGNOSTIC_RETRY_MS });
      return undefined;
    }
  }

  forgetDocument(uri: string): void {
    uri = normalizeDocumentUri(uri);
    for (const [languageId, state] of this.servers) {
      state.diagnosticCache.delete(uri);
      state.documentVersions?.delete(uri);
      state.closedDocuments?.add(uri);
      this.diagnosticMisses.delete(`${languageId}\0${uri}`);
      // Wake waiters so closing a document finishes their diagnostics wait
      // immediately instead of leaving them until the timeout.
      this.diagnosticChanges.emit(languageId);
    }
  }

  async waitForDiagnostics(uri: string, languageId: string, timeoutMs = 5000): Promise<Diagnostic[]> {
    uri = normalizeDocumentUri(uri);
    const state = this.servers.get(languageId);
    if (!state || state.status !== "running") throw new Error(`Server ${languageId} is not running`);
    const cached = state.diagnosticCache.get(uri);
    if (cached !== undefined) return cached;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, diagnostics: Diagnostic[] = []) => {
        clearTimeout(timeout);
        this.diagnosticChanges.off(languageId, update);
        if (error) reject(error);
        else resolve(diagnostics);
      };
      const update = () => {
        if (this.servers.get(languageId) !== state || state.status !== "running") {
          finish(new Error(`Server ${languageId} stopped before publishing diagnostics`));
        } else if (state.diagnosticCache.has(uri)) {
          finish(undefined, state.diagnosticCache.get(uri));
        } else if (state.closedDocuments?.has(uri)) {
          finish(new Error(`Document ${uri} was closed while waiting for diagnostics from ${languageId}`));
        }
      };
      const timeout = setTimeout(() => finish(new DiagnosticsTimeoutError(`Timed out waiting for diagnostics from ${languageId}`)), timeoutMs);
      this.diagnosticChanges.on(languageId, update);
      update();
    });
  }

  // -----------------------------------------------------------------------
  // Shutdown
  // -----------------------------------------------------------------------

  shutdown(languageId: string): Promise<void> {
    const pending = this.stopping.get(languageId);
    if (pending) return pending;
    const state = this.servers.get(languageId);
    if (!state) return Promise.resolve();
    const stop = this.stopServer(languageId, state);
    this.stopping.set(languageId, stop);
    const clear = () => { if (this.stopping.get(languageId) === stop) this.stopping.delete(languageId); };
    void stop.then(clear, clear);
    return stop;
  }

  private async stopServer(languageId: string, state: LspServerState): Promise<void> {
    const running = state.status === "running";
    state.status = "stopping";
    for (const [, entry] of state.pendingRequests) {
      clearTimeout(entry.timeout);
      entry.reject(new Error("Server is shutting down"));
    }
    state.pendingRequests.clear();

    this.diagnosticChanges.emit(languageId);
    try {
      if (running) {
        try {
          await this.request("shutdown", {}, languageId, SHUTDOWN_TIMEOUT_MS);
        } catch (err) {
          log.warn(`Shutdown error for ${languageId}: ${formatError(err).message}`);
        }
        if (state.process && state.process.exitCode === null && state.process.signalCode === null) {
          writeMessage(state.process, { jsonrpc: "2.0", method: "exit", params: {} });
        }
      }
    } finally {
      try { await this.terminate(state.process); }
      finally {
        this.forgetServer(languageId, state);
        await this.starting.get(languageId)?.catch(() => {});
      }
    }
  }

  private terminate(child: ChildProcess | null | undefined): Promise<void> {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const pending = this.terminating.get(child);
    if (pending) return pending;
    const termination = new Promise<void>((resolve, reject) => {
      let settled = false;
      let killGrace: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(force);
        if (killGrace !== undefined) clearTimeout(killGrace);
        child.off("exit", exited);
        child.off("error", failed);
        if (error) reject(error);
        else resolve();
      };
      const asError = (error: unknown): Error => error instanceof Error ? error : new Error(String(error));
      const exited = () => finish();
      const failed = (error: Error) => finish(asError(error));
      const force = setTimeout(() => {
        try { child.kill("SIGKILL"); }
        catch (error) { finish(asError(error)); return; }
        // Give a real process a moment to emit exit, but bound shutdown even
        // when a broken/killed child never emits exit/error.
        if (!settled) killGrace = setTimeout(() => finish(), 250);
      }, 2000);
      child.once("exit", exited);
      child.once("error", failed);
      try { child.kill("SIGTERM"); }
      catch (error) { finish(asError(error)); }
    });
    this.terminating.set(child, termination);
    const clear = () => { if (this.terminating.get(child) === termination) this.terminating.delete(child); };
    void termination.then(clear, clear);
    return termination;
  }
  private forgetServer(languageId: string, state: LspServerState): void {
    if (this.servers.get(languageId) === state) this.servers.delete(languageId);
    if (this.buffers.get(languageId)?.state === state) this.buffers.delete(languageId);
    state.diagnosticCache.clear();
    state.documentVersions?.clear();
    state.closedDocuments?.clear();
    for (const [key, miss] of this.diagnosticMisses) if (miss.state === state) this.diagnosticMisses.delete(key);
    this.diagnosticChanges.emit(languageId);
  }

  async shutdownAll(): Promise<void> {
    const ids = Array.from(this.servers.keys());
    await Promise.all(ids.map((id) => this.shutdown(id)));
  }

  // -----------------------------------------------------------------------
  // Introspection
  // -----------------------------------------------------------------------

  getRunningServers(): { languageId: string; pid: number; status: LspServerState["status"]; capabilities: LspCapabilities | null; startedAt: Date }[] {
    return Array.from(this.servers.entries()).map(([languageId, state]) => ({
      languageId,
      pid: state.process?.pid ?? -1,
      status: state.status,
      capabilities: state.capabilities,
      startedAt: state.startedAt,
    }));
  }

  getServerCapabilities(languageId: string): LspCapabilities | null {
    const state = this.servers.get(languageId);
    return state?.capabilities ?? null;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  private _buildClientCapabilities(): Record<string, unknown> {
    return {
      textDocument: {
        synchronization: { dynamicRegistration: false, willSave: false, willSaveWaitUntil: false, didSave: true },
        publishDiagnostics: { relatedInformation: true, versionSupport: true },
        diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
        hover: { dynamicRegistration: false, contentFormat: ["plaintext", "markdown"] },
        completion: { dynamicRegistration: false, completionItem: { snippetSupport: true } },
        signatureHelp: { dynamicRegistration: false },
        definition: { dynamicRegistration: false },
        references: { dynamicRegistration: false },
        documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
        codeAction: {
          dynamicRegistration: false, isPreferredSupport: true,
          codeActionLiteralSupport: {
            codeActionKind: {
              valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports"],
            },
          },
        },
        formatting: { dynamicRegistration: false },
        rangeFormatting: { dynamicRegistration: false },
        rename: { dynamicRegistration: false, prepareSupport: true },
        documentHighlight: { dynamicRegistration: false },
        documentLink: { dynamicRegistration: false },
        colorProvider: { dynamicRegistration: false },
        foldingRange: { dynamicRegistration: false, lineFoldingOnly: true },
        selectionRange: { dynamicRegistration: false },
        inlayHint: { dynamicRegistration: false },
        codeLens: { dynamicRegistration: false },
        semanticTokens: {
          dynamicRegistration: false,
          requests: { range: true, full: { delta: true } },
          formats: ["relative"],
          multilineTokenSupport: false, overlappingTokenSupport: false,
          serverCancelSupport: true, augmentsSyntaxTokens: true,
        },
        callHierarchy: { dynamicRegistration: false },
        typeHierarchy: { dynamicRegistration: false },
      },
      workspace: {
        symbol: { dynamicRegistration: false },
        executeCommand: { dynamicRegistration: false },
        didChangeWatchedFiles: { dynamicRegistration: false, relativePatternSupport: true },
      },
      window: { workDoneProgress: true },
      general: { positionEncodings: ["utf-16"] },
    };
  }
}
