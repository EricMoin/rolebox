import { describe, it, expect, vi } from "vitest";
import {
  writeMessage,
  processBuffer,
  dispatchMessage,
  resolveLanguageIdFromParams,
} from "../../src/lsp/rpc-handler.ts";
import type { LspServerState, Diagnostic } from "../../src/lsp/types.ts";
import { LspResponseError } from "../../src/lsp/errors.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeServerState(overrides: Partial<LspServerState> = {}): LspServerState {
  return {
    languageId: "typescript",
    process: null,
    capabilities: null,
    status: "running",
    startedAt: new Date(),
    pendingRequests: new Map(),
    diagnosticCache: new Map(),
    restartCount: 0,
    ...overrides,
  };
}

/**
 * processBuffer() invokes its dispatch callback with the languageId, the server
 * state and the parsed message. Declare the double with that signature so
 * `mock.calls[0]` is a real tuple, not `[]`.
 */
function makeDispatchMock() {
  return vi.fn<(languageId: string, state: LspServerState, msg: unknown) => void>(
    () => {},
  );
}

// ---------------------------------------------------------------------------
// writeMessage
// ---------------------------------------------------------------------------

describe("writeMessage", () => {
  it("writes Content-Length header + JSON body to stdin", () => {
    let written = "";
    const fakeProcess = {
      stdin: {
        write: (data: string) => {
          written += data;
        },
      },
    };

    writeMessage(fakeProcess, { jsonrpc: "2.0", method: "test" });

    expect(written).toContain("Content-Length:");
    expect(written).toContain("\r\n\r\n");
    expect(written).toContain('"jsonrpc":"2.0"');
    expect(written).toContain('"method":"test"');
    expect(written).toMatch(/Content-Length:\s*\d+/);
  });

  it("sends valid JSON that can be parsed back", () => {
    let written = "";
    const fakeProcess = {
      stdin: {
        write: (data: string) => {
          written += data;
        },
      },
    };

    const msg = { jsonrpc: "2.0", id: 42, method: "test", params: { foo: "bar" } };
    writeMessage(fakeProcess, msg);

    const parts = written.split("\r\n\r\n");
    expect(parts.length).toBe(2);
    const parsed = JSON.parse(parts[1]!);
    expect(parsed).toEqual(msg);
  });

  it("refuses to write when stdin is unavailable or closed", () => {
    expect(() => writeMessage({ stdin: null }, { jsonrpc: "2.0", method: "x" }))
      .toThrow("stdin is unavailable");
    expect(() => writeMessage({ stdin: { write: () => {}, destroyed: true } }, { jsonrpc: "2.0", method: "x" }))
      .toThrow("stdin is closed");
    expect(() => writeMessage({ stdin: { write: () => {}, writableEnded: true } }, { jsonrpc: "2.0", method: "x" }))
      .toThrow("stdin is closed");
  });

  it("computes Content-Length based on Buffer.byteLength", () => {
    let written = "";
    const fakeProcess = {
      stdin: {
        write: (data: string) => {
          written += data;
        },
      },
    };

    const msg = { jsonrpc: "2.0", method: "notify" };
    writeMessage(fakeProcess, msg);

    const match = written.match(/Content-Length:\s*(\d+)/);
    expect(match).not.toBeNull();
    const declaredLength = parseInt(match![1]!, 10);
    const headerEnd = written.indexOf("\r\n\r\n") + 4;
    const actualBody = written.slice(headerEnd);
    expect(declaredLength).toBe(Buffer.byteLength(actualBody, "utf-8"));
  });
});

// ---------------------------------------------------------------------------
// processBuffer
// ---------------------------------------------------------------------------

describe("processBuffer", () => {
  it("does nothing when buffer map has no entry for the language", () => {
    const buffers = new Map();
    const dispatchMock = makeDispatchMock();
    processBuffer(buffers, "nonexistent", dispatchMock);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("parses a single complete message and calls dispatchMessageFn", () => {
    const state = makeServerState();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
    const header = `Content-Length: ${Buffer.byteLength(body, "utf-8")}\r\n\r\n`;
    const raw = Buffer.from(header + body);

    const buffers = new Map();
    buffers.set("typescript", { buffer: raw, state });

    const dispatchMock = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatchMock);

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0]![0]).toBe("typescript");
    expect(dispatchMock.mock.calls[0]![1]).toBe(state);
    expect(dispatchMock.mock.calls[0]![2]).toEqual({ jsonrpc: "2.0", id: 1, result: "ok" });
  });

  it("parses multiple complete messages in one buffer", () => {
    const state = makeServerState();
    const body1 = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "a" });
    const body2 = JSON.stringify({ jsonrpc: "2.0", method: "test" });
    const raw =
      `Content-Length: ${Buffer.byteLength(body1, "utf-8")}\r\n\r\n${body1}` +
      `Content-Length: ${Buffer.byteLength(body2, "utf-8")}\r\n\r\n${body2}`;

    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(raw), state });

    const dispatchMock = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatchMock);

    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(dispatchMock.mock.calls[0]![2]).toEqual({ jsonrpc: "2.0", id: 1, result: "a" });
    expect(dispatchMock.mock.calls[1]![2]).toEqual({ jsonrpc: "2.0", method: "test" });
  });

  it("does not dispatch when buffer is incomplete", () => {
    const state = makeServerState();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
    const header = `Content-Length: ${Buffer.byteLength(body, "utf-8")}\r\n\r\n`;
    // Only write the header, not the full body
    const raw = header.slice(0, -5);

    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(raw), state });

    const dispatchMock = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatchMock);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("discards an oversized header block without a valid delimiter", () => {
    const state = makeServerState();
    const junk = Buffer.alloc(1024 * 1024 + 1, 0x41); // 'A' * 1MB + 1

    const buffers = new Map();
    buffers.set("typescript", { buffer: junk, state });

    // After trimming, buffer should be empty (0 length)
    processBuffer(buffers, "typescript", makeDispatchMock());
    expect(buffers.get("typescript")!.buffer.length).toBe(0);
  });

  it.each([
    ["lowercase header", (body: string) => `content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`],
    ["extra header and reordered fields", (body: string) => `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nCONTENT-LENGTH :  ${Buffer.byteLength(body)}\r\n\r\n${body}`],
    ["zero-padded length", (body: string) => `Content-Length: 0${Buffer.byteLength(body)}\r\n\r\n${body}`],
  ])("accepts a %s", (_label, build) => {
    const state = makeServerState();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(build(body)), state });
    const dispatch = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![2]).toEqual({ jsonrpc: "2.0", id: 1, result: "ok" });
  });

  it("isolates a malformed notification and still dispatches the next frame", () => {
    const state = makeServerState();
    const resolve = vi.fn();
    const reject = vi.fn();
    const timeout = setTimeout(() => {}, 10_000);
    state.pendingRequests.set(7, { resolve, reject, timeout });
    const bad = JSON.stringify({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///test.ts", diagnostics: [null] },
    });
    const good = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } });
    const raw = `Content-Length: ${Buffer.byteLength(bad)}\r\n\r\n${bad}` +
      `Content-Length: ${Buffer.byteLength(good)}\r\n\r\n${good}`;
    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(raw), state });
    expect(() => processBuffer(buffers, "typescript", (languageId, serverState, msg) =>
      dispatchMessage(languageId, serverState, msg))).not.toThrow();
    expect(resolve).toHaveBeenCalledWith({ ok: true });
    expect(state.diagnosticCache.get("file:///test.ts")).toEqual([]);
    clearTimeout(timeout);
  });

  it("drops a frame with invalid JSON and still parses the next frame", () => {
    const state = makeServerState();
    const invalid = "{not json";
    const valid = JSON.stringify({ jsonrpc: "2.0", method: "next" });
    const raw = `Content-Length: ${Buffer.byteLength(invalid)}\r\n\r\n${invalid}` +
      `Content-Length: ${Buffer.byteLength(valid)}\r\n\r\n${valid}`;
    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(raw), state });
    const dispatch = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![2]).toEqual({ jsonrpc: "2.0", method: "next" });
  });

  it("refuses an oversized declared Content-Length without buffering it", () => {
    const state = makeServerState();
    const raw = "Content-Length: 999999999999\r\n\r\npartial";
    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(raw), state });
    const dispatch = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatch);
    expect(dispatch).not.toHaveBeenCalled();
    expect(buffers.get("typescript")!.buffer.length).toBe(0);
  });

  it.each(["Content-Length: nope", "Content-Length: -1", "X-Length: 3"])("discards a malformed header block: %s", header => {
    const state = makeServerState();
    const buffers = new Map();
    buffers.set("typescript", { buffer: Buffer.from(`${header}\r\n\r\nabc`), state });
    const dispatch = makeDispatchMock();
    processBuffer(buffers, "typescript", dispatch);
    expect(dispatch).not.toHaveBeenCalled();
    expect(buffers.get("typescript")!.buffer.length).toBe(0);
  });

  it("returns early when there is no header match (small buffer, no trim)", () => {
    const state = makeServerState();
    const raw = Buffer.from("no-header-here");

    const buffers = new Map();
    buffers.set("typescript", { buffer: raw, state });

    processBuffer(buffers, "typescript", makeDispatchMock());
    // Buffer should be preserved since it's under 1MB
    expect(buffers.get("typescript")!.buffer.length).toBe("no-header-here".length);
  });
});

// ---------------------------------------------------------------------------
// dispatchMessage
// ---------------------------------------------------------------------------

describe("dispatchMessage", () => {
  it.each([undefined, {}, "invalid"])("rejects non-array configuration items: %j", items => {
    const write = vi.fn();
    const state = makeServerState({ process: { stdin: { write } } as unknown as LspServerState["process"] });
    expect(() => dispatchMessage("typescript", state, { id: 3, method: "workspace/configuration", params: { items } })).not.toThrow();
    const response = JSON.parse(String(write.mock.calls[0]![0]).split("\r\n\r\n")[1]!);
    expect(response).toMatchObject({ id: 3, error: { code: -32602 } });
  });

  it("does not acknowledge unimplemented dynamic capability registration", () => {
    const write = vi.fn();
    dispatchMessage("typescript", makeServerState({ process: { stdin: { write } } as unknown as LspServerState["process"] }), {
      id: 4, method: "client/registerCapability", params: { registrations: [] },
    });
    expect(JSON.parse(String(write.mock.calls[0]![0]).split("\r\n\r\n")[1]!)).toMatchObject({ error: { code: -32601 } });
  });
  it("answers server configuration requests without consuming a client request with the same id", () => {
    const write = vi.fn();
    const resolve = vi.fn();
    const state = makeServerState({ process: { stdin: { write } } as unknown as LspServerState["process"] });
    const timeout = setTimeout(() => {}, 10000);
    state.pendingRequests.set(1, { resolve, reject: vi.fn(), timeout });
    try {
      dispatchMessage("typescript", state, { id: 1, method: "workspace/configuration", params: { items: [{ section: "one" }, { section: "two" }] } });
      const response = JSON.parse(String(write.mock.calls[0]![0]).split("\r\n\r\n")[1]!);
      expect(response).toEqual({ jsonrpc: "2.0", id: 1, result: [null, null] });
      expect(resolve).not.toHaveBeenCalled();
      expect(state.pendingRequests.has(1)).toBe(true);
    } finally { clearTimeout(timeout); }
  });

  it("answers unsupported server requests with a method error", () => {
    const write = vi.fn();
    const state = makeServerState({ process: { stdin: { write } } as unknown as LspServerState["process"] });
    dispatchMessage("typescript", state, { id: "server-request", method: "unknown/request" });
    const response = JSON.parse(String(write.mock.calls[0]![0]).split("\r\n\r\n")[1]!);
    expect(response).toMatchObject({ id: "server-request", error: { code: -32601 } });
  });

  it("ignores diagnostics for an older document version", () => {
    const state = makeServerState({ documentVersions: new Map([["file:///test.ts", 2]]) });
    dispatchMessage("typescript", state, { method: "textDocument/publishDiagnostics",
      params: { uri: "file:///test.ts", version: 1, diagnostics: [] } });
    expect(state.diagnosticCache.has("file:///test.ts")).toBe(false);
  });
  it("does not resurrect diagnostics after the document was closed", () => {
    const state = makeServerState({ closedDocuments: new Set(["file:///closed.ts"]) });
    dispatchMessage("typescript", state, { method: "textDocument/publishDiagnostics",
      params: { uri: "file:///closed.ts", diagnostics: [] } });
    expect(state.diagnosticCache.size).toBe(0);
  });
  it("resolves pending request on successful response", () => {
    const resolve = vi.fn(() => {});
    const reject = vi.fn<(error: Error) => void>(() => {});
    const timeout = setTimeout(() => {}, 10000);
    const state = makeServerState();
    state.pendingRequests.set(1, { resolve, reject, timeout });

    dispatchMessage("typescript", state, { jsonrpc: "2.0", id: 1, result: "hello" });

    expect(resolve).toHaveBeenCalledWith("hello");
    expect(reject).not.toHaveBeenCalled();
    expect(state.pendingRequests.has(1)).toBe(false);
    clearTimeout(timeout);
  });

  it("rejects pending request on error response", () => {
    const resolve = vi.fn(() => {});
    const reject = vi.fn<(error: Error) => void>(() => {});
    const timeout = setTimeout(() => {}, 10000);
    const state = makeServerState();
    state.pendingRequests.set(1, { resolve, reject, timeout });

    dispatchMessage("typescript", state, {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "Method not found" },
    });

    const errArg = reject.mock.calls[0]![0];
    expect(errArg.message).toContain("Method not found");
    expect(errArg).toBeInstanceOf(LspResponseError);
    expect((errArg as LspResponseError).code).toBe(-32601);
    expect(resolve).not.toHaveBeenCalled();
    expect(state.pendingRequests.has(1)).toBe(false);
    clearTimeout(timeout);
  });

  it("preserves JSON-RPC error code and data on the rejected error", () => {
    const reject = vi.fn<(error: Error) => void>(() => {});
    const timeout = setTimeout(() => {}, 10_000);
    const state = makeServerState();
    state.pendingRequests.set(2, { resolve: vi.fn(), reject, timeout });

    dispatchMessage("typescript", state, {
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32001, message: "Overloaded", data: { retryAfter: 5 } },
    });

    const error = reject.mock.calls[0]![0] as LspResponseError;
    expect(error).toBeInstanceOf(LspResponseError);
    expect(error.code).toBe(-32001);
    expect(error.data).toEqual({ retryAfter: 5 });
    expect(error.message).toContain("Overloaded");
    clearTimeout(timeout);
  });

  it("drops malformed diagnostic entries while keeping valid ones", () => {
    const state = makeServerState();
    const valid: Diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      severity: 2,
      message: "careful",
      source: "ts",
    };
    dispatchMessage("typescript", state, {
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: "file:///test.ts",
        diagnostics: [
          null,
          42,
          { message: "missing range" },
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
          {
            range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } },
            message: "negative line",
          },
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 9,
            message: "bad severity",
          },
          valid,
        ],
      },
    });
    expect(state.diagnosticCache.get("file:///test.ts")).toEqual([valid]);
  });

  it("handles textDocument/publishDiagnostics notification", () => {
    const state = makeServerState();
    const diags: Diagnostic[] = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "err" },
    ];

    dispatchMessage("typescript", state, {
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///test.ts", diagnostics: diags },
    });

    expect(state.diagnosticCache.get("file:///test.ts")).toEqual(diags);
  });

  it("ignores publishDiagnostics without uri", () => {
    const state = makeServerState();

    dispatchMessage("typescript", state, {
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { diagnostics: [] },
    });

    expect(state.diagnosticCache.size).toBe(0);
  });

  it("ignores unknown notifications and unknown response ids without writing or mutating state", () => {
    const write = vi.fn();
    const resolve = vi.fn();
    const timeout = setTimeout(() => {}, 10_000);
    const state = makeServerState({
      process: { stdin: { write } } as unknown as LspServerState["process"],
      pendingRequests: new Map([[1, { resolve, reject: vi.fn(), timeout }]]),
    });
    try {
      dispatchMessage("typescript", state, {
        jsonrpc: "2.0",
        method: "unknown/notification",
        params: {},
      });
      dispatchMessage("typescript", state, {
        jsonrpc: "2.0",
        id: 999,
        result: "orphan",
      });
      expect(write).not.toHaveBeenCalled();
      expect(state.pendingRequests.has(1)).toBe(true);
      expect(resolve).not.toHaveBeenCalled();
      expect(state.diagnosticCache.size).toBe(0);
    } finally {
      clearTimeout(timeout);
    }
  });
});

// ---------------------------------------------------------------------------
// resolveLanguageIdFromParams
// ---------------------------------------------------------------------------

describe("resolveLanguageIdFromParams", () => {
  it.each([
    ["relative/file.ts", "typescript"],
    ["C:\\project\\file.ts", "typescript"],
    ["/project/file.ts", "typescript"],
    ["file:///test.py", "python"],
  ])("resolves %s to %s", (uri, expected) => {
    expect(resolveLanguageIdFromParams({ textDocument: { uri } })).toBe(expected);
  });

  it("routes hierarchy requests using the item's URI", () => {
    expect(resolveLanguageIdFromParams({ item: { uri: "file:///project/file.ts" } })).toBe("typescript");
  });

  it.each(["not a URI", "http://[invalid", "file:///bad%encoding"])(
    "returns undefined for an invalid URI without throwing: %s",
    (uri) => {
      expect(resolveLanguageIdFromParams({ textDocument: { uri } })).toBeUndefined();
    },
  );

  it.each(["file:///test.xyz", "file:///file.unknown"])(
    "returns undefined for an unknown extension: %s",
    (uri) => {
      expect(resolveLanguageIdFromParams({ textDocument: { uri } })).toBeUndefined();
    },
  );

  it.each([null, undefined, "string"])(
    "returns undefined when params is not an object: %j",
    (params) => {
      expect(resolveLanguageIdFromParams(params as unknown as object)).toBeUndefined();
    },
  );

  it.each([
    ["missing textDocument.uri", { textDocument: {} }],
    ["missing textDocument", {}],
  ])("returns undefined when %s", (_label, params) => {
    expect(resolveLanguageIdFromParams(params)).toBeUndefined();
  });
});
