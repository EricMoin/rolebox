/**
 * Codex MCP server — a hand-rolled JSON-RPC 2.0 stdio transport for rolebox's
 * canonical tools.
 *
 * Codex spawns the process behind this server (src/entries/codex.ts) and
 * speaks newline-delimited JSON-RPC on its stdin/stdout. This module owns the
 * read loop, the method dispatch (initialize, ping, tools/list, tools/call),
 * and the response/error mapping; it NEVER writes anything but protocol
 * messages to the configured output stream, never calls process.exit, and
 * never lets a tool failure escape to the protocol layer.
 *
 * Framing: output carries one JSON object per line, newline-terminated. The
 * loop tolerates chunk boundaries (a line split across two data events is
 * reassembled, and Buffer chunks are decoded with a streaming UTF-8 decoder so
 * a multi-byte character split across two chunks survives), CRLF line endings,
 * and blank lines (skipped as framing noise, not a parse error). A trailing
 * line that was never newline-terminated is NOT treated as a message: it was
 * never a complete frame, and a trailing incomplete UTF-8 sequence inside it
 * stays undecoded for the same reason.
 *
 * Ordering: ordinary REQUESTS are handled one at a time, awaited sequentially.
 * A slow tool call therefore delays the next request, but responses stay in
 * request order and the canonical tools' shared state (terminals, hashline
 * edits, memory writes) never runs two calls concurrently by accident. A
 * graph_wait starts after earlier requests, but does not delay later requests:
 * graph_control must remain usable while the graph is being awaited.
 * NOTIFICATIONS are the deliberate exception: a message without an id is
 * handled immediately on arrival and never queues behind the in-flight
 * request, so notifications/cancelled can abort the call it names while that
 * call is still running. The server owns one AbortController per in-flight
 * request id and hands its signal to the tool context. A cancelled call is not
 * special on the wire: it still gets a normal response carrying whatever the
 * tool body returns or throws.
 *
 * @module
 */

import {
  JsonRpcErrorCode,
  negotiateProtocolVersion,
  parseMessageLine,
} from "./mcp-protocol.ts";
import type { JsonRpcId, ParseResult } from "./mcp-protocol.ts";
import { CodexMcpInputLoop } from "./server-input.ts";
import { CodexMcpOutputChannel } from "./server-output.ts";
import { CodexMcpToolFactory } from "./tool-factory.ts";
import type { McpToolCallResult, McpToolDescriptor } from "./tool-factory.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../types.ts";
import { formatError } from "../../../../logger.ts";
import { disposeTerminalSessions } from "../../../../terminal/session-registry.ts";

/** Default serverInfo.name reported in the initialize result. */
export const DEFAULT_MCP_SERVER_NAME = "rolebox";

/** Everything the server needs to boot. */
export interface CodexMcpServerOptions {
  /** The canonical tools to expose — the same record buildCanonicalTools returns. */
  tools: Record<string, CanonicalToolDef>;
  /** serverInfo.version reported in the initialize result. */
  serverVersion: string;
  /** serverInfo.name; defaults to DEFAULT_MCP_SERVER_NAME. */
  serverName?: string;
  /** Optional instructions string included in the initialize result. */
  instructions?: string;
  /** Request Codex's opaque per-call sandbox state for delegated execution. */
  sandboxState?: boolean;
  onClose?: () => void | Promise<void>;

  /** Maximum bytes in one newline-framed input line (default 16 MiB). */
  maxMessageBytes?: number;
  /** Protocol input stream; defaults to process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Protocol output stream; defaults to process.stdout. */
  output?: NodeJS.WritableStream;
  /** Diagnostics sink; defaults to stderr ("[rolebox-mcp] ..."). */
  onError?: (message: string) => void;
  /**
   * Build the canonical tool context for one call. Called once per
   * tools/call, before the tool runs; if it throws, the call is answered with
   * an isError tool result rather than crashing the loop. The second argument
   * is the signal of the AbortController the server owns for this request id —
   * notifications/cancelled aborts it (an existing one-parameter factory stays
   * valid, it just cannot observe cancellation).
   */
  contextFactory?: (
    info: { name: string; args: Record<string, unknown>; meta?: Record<string, unknown> },
    signal: AbortSignal,
  ) => CanonicalToolContext | Promise<CanonicalToolContext>;
}

/** Plain-object guard used for params and arguments. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Fallback context when no contextFactory was supplied. */
function createDefaultContext(signal: AbortSignal): CanonicalToolContext {
  const directory = process.cwd();
  return {
    sessionID: "",
    messageID: "",
    agent: "",
    directory,
    worktree: directory,
    abort: signal,
    metadata() {
      // No per-call metadata seam on stdio MCP — documented no-op.
    },
    async ask() {
      // stdio MCP has no permission callback — documented no-op.
    },
  };
}

/**
 * The stdio MCP server. Construct with createCodexMcpServer, then either
 * await serve() (reads the input stream until end/close) or call
 * await handleLine(line) directly for tests and embedded use.
 */
export class CodexMcpServer {
  #sandboxState: boolean;
  #onClose: (() => void | Promise<void>) | undefined;
  #closed = false;
  #input: NodeJS.ReadableStream;
  #output: NodeJS.WritableStream;
  #onError: (message: string) => void;
  #factory: CodexMcpToolFactory;
  #descriptors: McpToolDescriptor[];
  #serverName: string;
  #serverVersion: string;
  #instructions: string | undefined;
  #contextFactory: CodexMcpServerOptions["contextFactory"];
  #clientInfo: Record<string, unknown> | undefined;
  /** AbortController of each request currently inside a tool call, by id. */
  #inflight = new Map<JsonRpcId, AbortController>();
  #waitControllers = new Set<AbortController>();
  #waitRequests = new Set<Promise<void>>();
  #inputEnded = false;
  #maxMessageBytes: number;
  #outputChannel: CodexMcpOutputChannel;
  /** Ordinary requests remain ordered; graph waits do not extend this chain. */
  #chain: Promise<void> = Promise.resolve();
  #servePromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;
  /** The active serve() input loop; closed by close(). */
  #inputLoop?: CodexMcpInputLoop;

  constructor(opts: CodexMcpServerOptions) {
    this.#sandboxState = opts.sandboxState === true;
    this.#onClose = opts.onClose;
    this.#input = opts.input ?? process.stdin;
    this.#output = opts.output ?? process.stdout;
    const requestedLimit = opts.maxMessageBytes;
    this.#maxMessageBytes = typeof requestedLimit === "number" && Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.floor(requestedLimit) : DEFAULT_MAX_MESSAGE_BYTES;
    this.#onError =
      opts.onError ??
      ((message: string): void => {
        process.stderr.write("[rolebox-mcp] " + message + "\n");
      });

    this.#outputChannel = new CodexMcpOutputChannel(
      this.#output,
      this.#maxMessageBytes,
      message => this.#report(message),
    );

    // Compile once: the factory records the definitions for call() and returns
    // the descriptors in the same pass.
    this.#factory = new CodexMcpToolFactory();
    this.#descriptors = Object.values(this.#factory.compileAll(opts.tools));
    this.#serverName = opts.serverName ?? DEFAULT_MCP_SERVER_NAME;
    this.#serverVersion = opts.serverVersion;
    this.#instructions = opts.instructions;
    this.#contextFactory = opts.contextFactory;
  }

  /**
   * The params.clientInfo object from the initialize handshake, when the client
   * sent one. Exposed so a context factory can derive a session id from the
   * handshake (the stdio transport carries no Mcp-Session-Id header).
   */
  get clientInfo(): Record<string, unknown> | undefined {
    return this.#clientInfo;
  }

  /**
   * Handle one newline-framed line. Blank lines are ignored; a notification is
   * never answered and is handled out of band (see the module docstring on
   * ordering); every error path is converted into a protocol response (or an
   * isError tool result) — this method never rejects.
   */
  async handleLine(line: string): Promise<void> {
    if (this.#closed) return;
    if (line.trim().length === 0) return;
    await this.#handleParsedMessage(parseMessageLine(line));
  }

  async #handleParsedMessage(parsed: ParseResult): Promise<void> {
    if (!parsed.ok) {
      this.#writeError(null, parsed.error.code, parsed.error.message);
      return;
    }
    const message = parsed.value;
    if (message.kind === "notification") {
      this.#handleNotification(message.method, message.params);
      return;
    }
    await this.#handleRequest(message.id, message.method, message.params);
  }

  /**
   * Run the newline-framed read loop until the input ends or closes, then
   * drain queued handlers so every response is written before resolving.
   * Never throws and never calls process.exit. Calling it twice returns the
   * same promise.
   */
  async serve(): Promise<void> {
    if (!this.#servePromise) this.#servePromise = this.#run().finally(() => this.close());
    return this.#servePromise;
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    for (const controller of this.#inflight.values()) controller.abort(new Error("MCP server closed"));
    this.#inputLoop?.stop();
    this.#outputChannel.detach();
    this.#closePromise = (async () => {
      try {
        await disposeTerminalSessions();
      } catch (error) {
        this.#report("terminal session dispose failed: " + formatError(error).message);
      }
      try {
        await this.#onClose?.();
      } catch (error) {
        this.#report("close handler failed: " + formatError(error).message);
      }
    })();
    return this.#closePromise;
  }

  async #run(): Promise<void> {
    const loop = new CodexMcpInputLoop({
      input: this.#input,
      maxMessageBytes: this.#maxMessageBytes,
      isClosed: () => this.#closed,
      onLine: line => this.#enqueue(line),
      onLineLimit: limit => {
        this.#report(`input line exceeded the ${limit}-byte limit`);
        this.#writeError(null, JsonRpcErrorCode.InvalidRequest, `Input line exceeds the ${limit}-byte MCP limit`);
      },
      onInputError: message => this.#report(message),
      onFinish: () => {
        this.#inputEnded = true;
        for (const controller of this.#waitControllers) controller.abort(new Error("MCP input closed"));
      },
    });
    this.#inputLoop = loop;
    try {
      await loop.run();
      await this.#chain;
      await Promise.all(this.#waitRequests);
      await this.#outputChannel.waitIdle();
    } finally {
      if (this.#inputLoop === loop) this.#inputLoop = undefined;
      loop.detach();
    }
    // Any bytes left in the buffer had no newline terminator: they were never
    // a complete frame, so they are intentionally dropped.
  }

  #enqueue(line: string): void {
    if (this.#closed) return;
    if (line.trim().length === 0) return;
    const parsed = parseMessageLine(line);
    if (parsed.ok && parsed.value.kind === "notification") {
      // Out of band: a notification must never wait behind the in-flight
      // request, or a cancel could only be seen after the call it cancels had
      // finished (see the module docstring on ordering).
      try {
        this.#handleNotification(parsed.value.method, parsed.value.params);
      } catch (err) {
        this.#report("unhandled notification error: " + formatError(err).message);
      }
      return;
    }

    if (parsed.ok && parsed.value.kind === "request" && parsed.value.method === "tools/call" &&
      asRecord(parsed.value.params)?.name === "graph_wait" &&
      this.#descriptors.some(tool => tool.name === "graph_wait")) {
      const waiting = this.#chain.then(() => this.#handleParsedMessage(parsed)).catch((err: unknown) => {
        this.#report("unhandled graph wait error: " + formatError(err).message);
      });
      this.#waitRequests.add(waiting);
      void waiting.then(() => { this.#waitRequests.delete(waiting); });
      return;
    }

    this.#chain = this.#chain
      .then(() => this.#handleParsedMessage(parsed))
      .catch((err: unknown) => {
        this.#report("unhandled message error: " + formatError(err).message);
      });
  }

  async #handleRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      switch (method) {
        case "initialize": {
          const record = asRecord(params) ?? {};
          const clientInfo = asRecord(record.clientInfo);
          if (clientInfo) this.#clientInfo = clientInfo;

          const result: Record<string, unknown> = {
            protocolVersion: negotiateProtocolVersion(record.protocolVersion),
            capabilities: {
              tools: { listChanged: false },
              ...(this.#sandboxState ? { experimental: { "codex/sandbox-state": {} } } : {}),
            },
            serverInfo: { name: this.#serverName, version: this.#serverVersion },
          };
          if (this.#instructions) result.instructions = this.#instructions;
          this.#writeResult(id, result);
          return;
        }
        case "ping":
          this.#writeResult(id, {});
          return;
        case "tools/list":
          // The rolebox tool set is always one page, so pagination is not
          // implemented: a cursor param is tolerated and ignored (an empty
          // cursor is the only one a spec-compliant client sends for a
          // one-page list) and no nextCursor is returned.
          this.#writeResult(id, { tools: this.#descriptors });
          return;
        case "tools/call":
          await this.#handleToolCall(id, params);
          return;
        default:
          this.#writeError(
            id,
            JsonRpcErrorCode.MethodNotFound,
            "Method not found: " + method,
          );
      }
    } catch (err) {
      const message = formatError(err);
      this.#report('internal error handling "' + method + '": ' + message.message);
      this.#writeError(id, JsonRpcErrorCode.InternalError, message.message);
    }
  }

  async #handleToolCall(id: JsonRpcId, params: unknown): Promise<void> {
    const record = asRecord(params);
    const name = record?.name;
    if (typeof name !== "string" || name.length === 0) {
      this.#writeError(
        id,
        JsonRpcErrorCode.InvalidParams,
        'Invalid params: "name" must be a non-empty string',
      );
      return;
    }

    // An unknown tool name, a non-object arguments value, and every zod
    // validation failure all become an isError tool RESULT (the model
    // self-corrects); only a malformed tools/call envelope is a protocol error.
    const args = record?.arguments === undefined ? {} : record.arguments;

    // One controller per in-flight request: #handleNotification looks the id
    // up here and aborts the signal the tool context carries.
    const controller = new AbortController();
    this.#inflight.set(id, controller);
    if (name === "graph_wait") {
      this.#waitControllers.add(controller);
      if (this.#closed || this.#inputEnded) controller.abort(new Error("MCP connection closed"));
    }
    try {
      let context: CanonicalToolContext;
      if (this.#contextFactory) {
        try {
          context = await this.#contextFactory(
            { name, args: asRecord(args) ?? {}, ...(asRecord(record?._meta) ? { meta: asRecord(record?._meta) } : {}) },
            controller.signal,
          );
        } catch (err) {
          const message = formatError(err).message;
          this.#report('context factory failed for tool "' + name + '": ' + message);
          this.#writeResult(id, {
            content: [{ type: "text", text: 'tool "' + name + '" could not run: ' + message }],
            isError: true,
          });
          return;
        }
      } else {
        context = createDefaultContext(controller.signal);
      }

      const result: McpToolCallResult = await this.#factory.call(name, args, context);
      this.#writeResult(id, result);
    } finally {
      this.#inflight.delete(id);
      this.#waitControllers.delete(controller);
    }
  }

  /**
   * Handle a notification immediately — never queued behind a request (see the
   * module docstring on ordering). notifications/cancelled aborts the request
   * it names while that request is still running; every other notification,
   * including notifications/initialized, is a documented no-op.
   */
  #handleNotification(method: string, params: unknown): void {
    if (method !== "notifications/cancelled") return;

    const record = asRecord(params);
    const requestId = record?.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") return;

    const controller = this.#inflight.get(requestId);
    if (!controller) return;

    const requestedReason = record?.reason;
    controller.abort(
      new Error(
        typeof requestedReason === "string" && requestedReason.length > 0
          ? requestedReason
          : "cancelled by client",
      ),
    );
  }

  #writeResult(id: JsonRpcId, result: unknown): void {
    this.#outputChannel.writeResult(id, result);
  }

  #writeError(id: JsonRpcId | null, code: number, message: string): void {
    this.#outputChannel.writeError(id, code, message);
  }

  #report(message: string): void {
    try {
      this.#onError(message);
    } catch {
      // The diagnostics sink must never break the protocol loop.
    }
  }
}

/** Create a CodexMcpServer from explicit options. */
export function createCodexMcpServer(opts: CodexMcpServerOptions): CodexMcpServer {
  return new CodexMcpServer(opts);
}
