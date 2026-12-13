import { spawnProcess } from "../../../../../scripts/node-process.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { Console } from "node:console";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { createLoadRoleSkillTool } from "../../../../../src/asset/skill-tool.ts";
import { codexCapabilities } from "../../../../../src/platform/capabilities.ts";
import { defineTool } from "../../../../../src/platform/ports/tool-factory.ts";
import { buildCanonicalTools } from "../../../../../src/platform/tool-assembly.ts";
import { COMPUTER_TOOL_NAMES } from "../../../../../src/loader/computer-grants.ts";
import { BROWSE_TOOL_NAMES } from "../../../../../src/loader/browse-grants.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../../../src/platform/types.ts";
import {
  JsonRpcErrorCode,
  JSONRPC_VERSION,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  parseMessageLine,
  serializeMessage,
} from "../../../../../src/platform/adapters/codex/mcp/mcp-protocol.ts";
import {
  CodexMcpServer,
  createCodexMcpServer,
} from "../../../../../src/platform/adapters/codex/mcp/server.ts";
import {
  installProtocolStdoutGuard,
  type ProtocolStdoutGuard,
} from "../../../../../src/platform/adapters/codex/mcp/stdout-guard.ts";
import {
  CodexMcpToolFactory,
  type McpToolCallResult,
} from "../../../../../src/platform/adapters/codex/mcp/tool-factory.ts";
import {
  __resetForTests as resetTerminalSessions,
  listSessions,
  openSession,
} from "../../../../../src/terminal/session-registry.ts";

// Every server in this file runs in-process over PassThrough streams: no
// subprocess, no real stdin/stdout, nothing written outside the harness. The
// entry-point test runs a fresh child process so it observes the module's first
// import independent of Vitest module cache and describe ordering.

type AnyMessage = Record<string, any>;

// ── Tool fixtures ────────────────────────────────────────────────────────────

function makeTools(): Record<string, CanonicalToolDef> {
  return {
    echo: defineTool({
      description: "Echo the provided text back.",
      args: { text: z.string().min(1).describe("Text to echo back") },
      async execute(input) {
        return "echo:" + input.text;
      },
    }),
    counted: defineTool({
      description: "Return a structured result.",
      args: { count: z.number().int().min(1).describe("How many to count") },
      async execute(input) {
        return {
          output: "count=" + input.count,
          metadata: { internal: "never model-visible" },
        };
      },
    }),
    exploding: defineTool({
      description: "Always throws.",
      args: {},
      async execute() {
        throw new Error("kaboom");
      },
    }),
    // `defineTool()`'s input type is `{ description, args, execute }` and does
    // not accept `deprecated`, while the CanonicalToolDef it returns carries the
    // field (src/platform/ports/tool-factory.ts vs src/platform/types.ts).
    // Spread the helper's result and add the canonical field, so the fixture is
    // built through the type the deprecation path actually reads instead of an
    // unsupported literal property.
    legacy: {
      ...defineTool({
        description: "An old tool.",
        args: { text: z.string() },
        async execute(input) {
          return input.text;
        },
      }),
      deprecated: { since: "1.0.0", message: "Use echo instead." },
    },
  };
}

const context: CanonicalToolContext = {
  sessionID: "test-session",
  messageID: "test-message",
  agent: "",
  directory: process.cwd(),
  worktree: process.cwd(),
  abort: new AbortController().signal,
  metadata() {},
  async ask() {},
};

// ── PassThrough harness ──────────────────────────────────────────────────────

interface Harness {
  server: CodexMcpServer;
  input: PassThrough;
  output: PassThrough;
  errors: string[];
  rawText(): string;
  messages(): AnyMessage[];
}

function createHarness(
  tools: Record<string, CanonicalToolDef> = makeTools(),
  options: {
    contextFactory?: (info: {
      name: string;
      args: Record<string, unknown>;
    }) => CanonicalToolContext | Promise<CanonicalToolContext>;
    instructions?: string;
    maxMessageBytes?: number;
  } = {},
): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors: string[] = [];
  let raw = "";

  output.on("data", (chunk: Buffer | string) => {
    raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const server = createCodexMcpServer({
    tools,
    serverVersion: "9.9.9-test",
    serverName: "rolebox-test",
    input,
    output,
    onError: (message) => errors.push(message),
    ...options,
  });

  return {
    server,
    input,
    output,
    errors,
    rawText: () => raw,
    messages: () =>
      raw
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AnyMessage),
  };
}

async function waitForMessages(harness: Harness, count: number): Promise<AnyMessage[]> {
  for (let i = 0; i < 200 && harness.messages().length < count; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return harness.messages();
}

function request(id: number, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method, params });
}

function notify(method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params });
}

// ── The standalone tool assembly without host ports ──────────────────────────────────────────────

const STANDALONE_CODEX_TOOL_NAMES = [
  "asset_inspect",
  "asset_search",
  "asset_validate",
  "hashline_edit",
  "hashline_read",
  "interactive_terminal",
  "load_reference",
  "load_role_skill",
  "memory_list",
  "memory_read",
  "memory_recall",
  "memory_update",
  "memory_write",
  "reference_search",
  "signal",
  "web_fetch",
  "web_read",
  "web_search",
];

function standaloneCodexTools(computerUse = false, browseUse = false): Record<string, CanonicalToolDef> {
  return buildCanonicalTools({
    resolvedRoles: [],
    directory: process.cwd(),
    capabilities: codexCapabilities(),
    extraTools: { load_role_skill: createLoadRoleSkillTool([]) },
    computerUse,
    browseUse,
  });
}

// ── Protocol primitives ──────────────────────────────────────────────────────

describe("mcp-protocol", () => {
  it("declares the supported protocol versions and the latest", () => {
    expect([...MCP_PROTOCOL_VERSIONS]).toEqual([
      "2025-06-18",
      "2025-03-26",
      "2024-11-05",
    ]);
    expect(MCP_LATEST_PROTOCOL_VERSION).toBe("2025-06-18");
  });

  it("echoes a supported protocol version", () => {
    for (const version of MCP_PROTOCOL_VERSIONS) {
      expect(negotiateProtocolVersion(version)).toBe(version);
    }
  });

  it("falls back to the latest version for unsupported or missing input", () => {
    expect(negotiateProtocolVersion("1999-01-01")).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(negotiateProtocolVersion(undefined)).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(negotiateProtocolVersion(null)).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(negotiateProtocolVersion(42)).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(negotiateProtocolVersion({ protocolVersion: "2025-03-26" })).toBe(
      MCP_LATEST_PROTOCOL_VERSION,
    );
  });

  it("serializes one newline-terminated JSON line", () => {
    const line = serializeMessage({ jsonrpc: JSONRPC_VERSION, id: 1, result: {} });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.split("\n").length).toBe(2);
    expect(JSON.parse(line)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("parses a request with a numeric or string id", () => {
    const numeric = parseMessageLine(request(7, "ping"));
    expect(numeric.ok).toBe(true);
    if (!numeric.ok) return;
    expect(numeric.value).toEqual({ kind: "request", id: 7, method: "ping", params: undefined });

    const text = parseMessageLine(
      JSON.stringify({ jsonrpc: "2.0", id: "abc", method: "tools/list", params: {} }),
    );
    expect(text.ok).toBe(true);
    if (!text.ok) return;
    expect(text.value.kind).toBe("request");
    if (text.value.kind !== "request") return;
    expect(text.value.id).toBe("abc");
    expect(text.value.params).toEqual({});
  });

  it("parses a request without an id as a notification and strips CRLF", () => {
    const parsed = parseMessageLine(notify("notifications/initialized") + "\r\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      kind: "notification",
      method: "notifications/initialized",
      params: undefined,
    });
  });

  it("maps unparsable JSON to ParseError", () => {
    const parsed = parseMessageLine('{"jsonrpc":"2.0","id":1,');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.code).toBe(JsonRpcErrorCode.ParseError);
    expect(parsed.error.code).toBe(-32700);
  });

  it("maps non-object, wrong-version, missing-method and bad-id requests to InvalidRequest", () => {
    for (const line of [
      "42",
      "null",
      "[]",
      JSON.stringify({ id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 1 }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "" }),
      JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: true, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" }),
    ]) {
      const parsed = parseMessageLine(line);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.error.code).toBe(JsonRpcErrorCode.InvalidRequest);
    }
  });
});

// ── Tool factory ─────────────────────────────────────────────────────────────

/**
 * The text of a result's first content block. `McpContentBlock` is a
 * discriminated union (text | image), so `.text` is reachable only after the
 * discriminant check: a non-text block fails the test with the block it got
 * instead of silently reading `undefined`.
 */
function firstTextBlock(result: McpToolCallResult): string {
  const block = result.content[0];
  if (block?.type !== "text") {
    throw new Error(`expected a text content block, got ${JSON.stringify(block)}`);
  }
  return block.text;
}

describe("CodexMcpToolFactory", () => {
  it("compile() returns an unnamed descriptor", () => {
    const factory = new CodexMcpToolFactory();
    const descriptor = factory.compile(makeTools().echo) as {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    };
    expect(descriptor.name).toBe("");
    expect(descriptor.inputSchema.type).toBe("object");
  });

  it("compileAll() names descriptors by record key and appends a deprecation notice", () => {
    const factory = new CodexMcpToolFactory();
    const descriptors = factory.compileAll(makeTools());

    expect(Object.keys(descriptors).sort()).toEqual([
      "counted",
      "echo",
      "exploding",
      "legacy",
    ]);
    expect(descriptors.echo.name).toBe("echo");
    expect(descriptors.echo.inputSchema.type).toBe("object");
    expect(descriptors.echo.inputSchema.required).toEqual(["text"]);
    expect(descriptors.legacy.description).toContain("[DEPRECATED]");
    expect(descriptors.legacy.description).toContain("Use echo instead.");
    expect(descriptors.echo.description).not.toContain("[DEPRECATED]");
  });

  it("call() maps a string result to one text block", async () => {
    const factory = new CodexMcpToolFactory(makeTools());
    const result = await factory.call("echo", { text: "hi" }, context);
    expect(result).toEqual({ content: [{ type: "text", text: "echo:hi" }] });
    expect(result.isError).toBeUndefined();
  });

  it("call() maps an object result to its output and drops metadata", async () => {
    const factory = new CodexMcpToolFactory(makeTools());
    const result = await factory.call("counted", { count: 3 }, context);
    expect(result).toEqual({ content: [{ type: "text", text: "count=3" }] });
    expect(JSON.stringify(result)).not.toContain("never model-visible");
  });

  it("call() preserves a canonical failure without exposing its metadata", async () => {
    const factory = new CodexMcpToolFactory({ failure: defineTool({
      description: "Return a structured failure.", args: {},
      async execute() {
        return { output: "Error: ref is stale.", metadata: { error: true, code: "stale_ref" } };
      },
    }) });
    const result = await factory.call("failure", {}, context);
    expect(result).toEqual({ content: [{ type: "text", text: "Error: ref is stale." }], isError: true });
    expect(JSON.stringify(result)).not.toContain("stale_ref");
  });

  it("call() returns an isError correction naming the offending field", async () => {
    const factory = new CodexMcpToolFactory(makeTools());

    const missing = await factory.call("echo", {}, context);
    expect(missing.isError).toBe(true);
    expect(firstTextBlock(missing)).toContain('missing required property "text"');

    const wrongType = await factory.call("echo", { text: 42 }, context);
    expect(wrongType.isError).toBe(true);
    expect(firstTextBlock(wrongType)).toContain('"text" must be a string');
  });

  it("call() picks the article for the expected type in a correction", async () => {
    const tools: Record<string, CanonicalToolDef> = {
      shaped: defineTool({
        description: "Takes an object, an array and an integer.",
        args: {
          options: z.object({}),
          tags: z.array(z.string()),
          count: z.number().int(),
        },
        async execute() {
          return "ok";
        },
      }),
    };
    const factory = new CodexMcpToolFactory(tools);

    const object = await factory.call("shaped", { options: 1, tags: [], count: 1 }, context);
    expect(firstTextBlock(object)).toContain('"options" must be an object');

    const array = await factory.call("shaped", { options: {}, tags: "x", count: 1 }, context);
    expect(firstTextBlock(array)).toContain('"tags" must be an array');

    const integer = await factory.call("shaped", { options: {}, tags: [], count: 1.5 }, context);
    expect(firstTextBlock(integer)).toContain('"count" must be an integer');
  });

  it("call() appends an image block for a data-URI image attachment", async () => {
    const base64 = Buffer.from("fake-png-bytes").toString("base64");
    const tools: Record<string, CanonicalToolDef> = {
      shot: defineTool({
        description: "Returns an image attachment.",
        args: {},
        async execute() {
          return {
            output: "[image: image/png, 14 bytes]",
            metadata: { internal: "never model-visible" },
            attachments: [
              {
                type: "file",
                mime: "image/png",
                url: "data:image/png;base64," + base64,
                filename: "shot.png",
              },
            ],
          };
        },
      }),
    };
    const factory = new CodexMcpToolFactory(tools);

    const result = await factory.call("shot", {}, context);
    expect(result).toEqual({
      content: [
        { type: "text", text: "[image: image/png, 14 bytes]" },
        { type: "image", data: base64, mimeType: "image/png" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("never model-visible");
  });

  it("call() skips non-image and malformed data-URI attachments", async () => {
    const tools: Record<string, CanonicalToolDef> = {
      mixed: defineTool({
        description: "Returns attachments that have no MCP image block.",
        args: {},
        async execute() {
          return {
            output: "[pdf: application/pdf, 4 bytes]",
            attachments: [
              {
                type: "file",
                mime: "application/pdf",
                url: "data:application/pdf;base64,AAAA",
              },
              { type: "file", mime: "image/png", url: "https://example.test/x.png" },
              { type: "file", mime: "image/png", url: "data:image/png,AAAA" },
              { type: "file", mime: "image/png", url: "data:image/png;base64" },
            ],
          };
        },
      }),
    };
    const factory = new CodexMcpToolFactory(tools);

    const result = await factory.call("mixed", {}, context);
    expect(result).toEqual({
      content: [{ type: "text", text: "[pdf: application/pdf, 4 bytes]" }],
    });
  });

  it("call() preserves shared text-first image order together with structured failure state", async () => {
    const png = Buffer.from("fake-png-bytes").toString("base64");
    const tools: Record<string, CanonicalToolDef> = {
      failedShot: defineTool({
        description: "Returns images on a structured failure.",
        args: {},
        async execute() {
          return {
            output: "Error: image capture failed validation.",
            metadata: { error: true, internal: "never model-visible" },
            attachments: [
              { type: "file", mime: "application/pdf", url: "data:application/pdf;base64,AAAA" },
              { type: "file", mime: "image/png", url: `data:image/jpeg;base64,${png}` },
              { type: "file", mime: "image/png", url: "https://example.test/x.png" },
              { type: "file", mime: "image/png", url: "data:image/png;base64,AA A" },
            ],
          };
        },
      }),
    };
    const factory = new CodexMcpToolFactory(tools);

    const result = await factory.call("failedShot", {}, context);
    expect(result).toEqual({
      content: [
        { type: "text", text: "Error: image capture failed validation." },
        { type: "image", data: png, mimeType: "image/jpeg" },
      ],
      isError: true,
    });
    expect(JSON.stringify(result)).not.toContain("never model-visible");
  });

  it("call() returns an isError result for an unknown tool", async () => {
    const factory = new CodexMcpToolFactory(makeTools());
    const result = await factory.call("nope", {}, context);
    expect(result.isError).toBe(true);
    expect(firstTextBlock(result)).toContain("unknown tool");
    expect(firstTextBlock(result)).toContain("nope");
  });

  it("call() converts a thrown tool error into an isError result", async () => {
    const factory = new CodexMcpToolFactory(makeTools());
    const result = await factory.call("exploding", {}, context);
    expect(result.isError).toBe(true);
    expect(firstTextBlock(result)).toContain("kaboom");
  });

  it("compileAll() replaces the registered catalog instead of retaining stale tools", async () => {
    const factory = new CodexMcpToolFactory(makeTools());
    factory.compileAll({ echo: makeTools().echo });
    const result = await factory.call("counted", { count: 1 }, context);
    expect(result.isError).toBe(true);
    expect(firstTextBlock(result)).toContain("unknown tool");
  });

  it("call() rejects null arguments instead of treating them as an empty object", async () => {
    const execute = vi.fn(async () => "ran");
    const factory = new CodexMcpToolFactory({ optional: defineTool({
      description: "All arguments optional.",
      args: { value: z.string().optional() },
      execute,
    }) });
    const result = await factory.call("optional", null, context);
    expect(result.isError).toBe(true);
    expect(firstTextBlock(result)).toContain("must be an object");
    expect(execute).not.toHaveBeenCalled();
  });
});

// ── Server ───────────────────────────────────────────────────────────────────

describe("CodexMcpServer", () => {
  it("echoes a supported protocol version and reports capabilities/serverInfo", async () => {
    const harness = createHarness(makeTools(), { instructions: "Rolebox tools." });
    await harness.server.handleLine(
      request(1, "initialize", {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "codex", version: "1.0.0" },
      }),
    );

    const [message] = await waitForMessages(harness, 1);
    expect(message.jsonrpc).toBe("2.0");
    expect(message.id).toBe(1);
    expect(message.result.protocolVersion).toBe("2025-03-26");
    expect(message.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(message.result.serverInfo).toEqual({ name: "rolebox-test", version: "9.9.9-test" });
    expect(message.result.instructions).toBe("Rolebox tools.");
    expect(harness.server.clientInfo).toEqual({ name: "codex", version: "1.0.0" });
    expect(harness.errors).toEqual([]);
  });

  it("falls back to the latest protocol version when the request is unsupported or absent", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(1, "initialize", { protocolVersion: "1999-01-01" }));
    await harness.server.handleLine(request(2, "initialize"));

    const messages = await waitForMessages(harness, 2);
    expect(messages[0].result.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
    expect(messages[1].result.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
  });

  it("answers no notification, including notifications/initialized", async () => {
    const harness = createHarness();
    await harness.server.handleLine(notify("notifications/initialized"));
    await harness.server.handleLine(notify("notifications/cancelled", { requestId: 1 }));
    await new Promise((resolve) => setImmediate(resolve));

    expect(harness.rawText()).toBe("");
    expect(harness.messages()).toEqual([]);
  });

  it("answers ping with an empty result object", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(11, "ping"));
    const [message] = await waitForMessages(harness, 1);
    expect(message.id).toBe(11);
    expect(message.result).toEqual({});
    expect(message.error).toBeUndefined();
  });

  it("maps an unknown method to -32601 with the request id", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(3, "resources/list"));
    const [message] = await waitForMessages(harness, 1);
    expect(message.id).toBe(3);
    expect(message.error.code).toBe(JsonRpcErrorCode.MethodNotFound);
    expect(message.error.code).toBe(-32601);
    expect(message.error.message).toContain("resources/list");
  });

  it("maps malformed JSON to -32700 with a null id and keeps serving", async () => {
    const harness = createHarness();
    await harness.server.handleLine('{"jsonrpc":"2.0","id":1,');
    const [first] = await waitForMessages(harness, 1);
    expect(first.id).toBeNull();
    expect(first.error.code).toBe(JsonRpcErrorCode.ParseError);
    expect(first.error.code).toBe(-32700);

    await harness.server.handleLine(request(2, "ping"));
    const messages = await waitForMessages(harness, 2);
    expect(messages.length).toBe(2);
    expect(messages[1].id).toBe(2);
    expect(messages[1].result).toEqual({});
  });

  it("maps an invalid request object to -32600 with a null id", async () => {
    const harness = createHarness();
    await harness.server.handleLine('{"jsonrpc":"1.0","id":5,"method":"ping"}');
    const [message] = await waitForMessages(harness, 1);
    expect(message.id).toBeNull();
    expect(message.error.code).toBe(JsonRpcErrorCode.InvalidRequest);
  });

  it("ignores blank lines and accepts CRLF-terminated requests", async () => {
    const harness = createHarness();
    await harness.server.handleLine("");
    await harness.server.handleLine("   ");
    await harness.server.handleLine(request(1, "ping") + "\r\n");

    const messages = await waitForMessages(harness, 1);
    expect(messages.length).toBe(1);
    expect(messages[0].id).toBe(1);
  });

  it("lists every registered tool with an object inputSchema", async () => {
    const tools = standaloneCodexTools();
    const harness = createHarness(tools);
    await harness.server.handleLine(request(1, "tools/list"));

    const [message] = await waitForMessages(harness, 1);
    const listed = message.result.tools as Array<Record<string, any>>;
    expect(listed.map((tool) => tool.name).sort()).toEqual(Object.keys(tools).sort());
    expect(listed.map((tool) => tool.name).sort()).toEqual(STANDALONE_CODEX_TOOL_NAMES);
    expect(message.result.nextCursor).toBeUndefined();

    for (const tool of listed) {
      expect(typeof tool.name).toBe("string");
      expect(typeof tool.description).toBe("string");
      expect((tool.description as string).length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.inputSchema.properties).toBe("object");
    }
  });

  it("advertises a real tool's properties and required list", async () => {
    const harness = createHarness(standaloneCodexTools());
    await harness.server.handleLine(request(1, "tools/list"));
    const [message] = await waitForMessages(harness, 1);
    const listed = message.result.tools as Array<Record<string, any>>;
    const read = listed.find((tool) => tool.name === "hashline_read");

    expect(read).toBeDefined();
    expect(read?.inputSchema.properties.filePath.type).toBe("string");
    expect(read?.inputSchema.required).toContain("filePath");
    expect(read?.inputSchema.properties.offset.type).toBe("integer");
  });

  it("lists the complete computer family only when the canonical gate is enabled", async () => {
    for (const enabled of [false, true]) {
      const harness = createHarness(standaloneCodexTools(enabled));
      await harness.server.handleLine(request(1, "tools/list"));
      const [message] = await waitForMessages(harness, 1);
      const listed = (message.result.tools as Array<Record<string, any>>)
        .filter(tool => tool.name.startsWith("computer_"));
      expect(listed.map(tool => tool.name).sort()).toEqual(enabled ? [...COMPUTER_TOOL_NAMES].sort() : []);
      for (const tool of listed) {
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.description.length).toBeGreaterThan(0);
      }
    }
  });

  it("lists the complete browse family only when the browse gate is enabled", async () => {
    for (const enabled of [false, true]) {
      const harness = createHarness(standaloneCodexTools(false, enabled));
      await harness.server.handleLine(request(1, "tools/list"));
      const [message] = await waitForMessages(harness, 1);
      const listed = (message.result.tools as Array<Record<string, any>>)
        .filter(tool => tool.name.startsWith("browse_"));
      expect(listed.map(tool => tool.name).sort()).toEqual(enabled ? [...BROWSE_TOOL_NAMES].sort() : []);
      for (const tool of listed) {
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.description.length).toBeGreaterThan(0);
      }
      // The two families are independent: no computer_* name leaks in here.
      expect(listed.some(tool => tool.name.startsWith("computer_"))).toBe(false);
    }
  });

  it("keeps standalone assembly minimal when session and graph ports are omitted", () => {
    const names = Object.keys(standaloneCodexTools());
    for (const prefix of ["session_", "dispatch_", "loop_", "task_", "graph_"]) {
      expect(names.filter((name) => name.startsWith(prefix))).toEqual([]);
    }
  });

  it("accepts and ignores a tools/list cursor (single page, no nextCursor)", async () => {
    const harness = createHarness(standaloneCodexTools());
    await harness.server.handleLine(request(1, "tools/list", { cursor: "" }));
    await harness.server.handleLine(request(2, "tools/list", { cursor: "anything" }));

    const messages = await waitForMessages(harness, 2);
    const first = (messages[0].result.tools as Array<Record<string, any>>).map((t) => t.name);
    const second = (messages[1].result.tools as Array<Record<string, any>>).map((t) => t.name);
    expect(first).toEqual(second);
    expect(messages[1].result.nextCursor).toBeUndefined();
  });

  it("returns a string tool result as one text block", async () => {
    const harness = createHarness();
    await harness.server.handleLine(
      request(7, "tools/call", { name: "echo", arguments: { text: "hi" } }),
    );

    const [message] = await waitForMessages(harness, 1);
    expect(message.id).toBe(7);
    expect(message.error).toBeUndefined();
    expect(message.result).toEqual({
      content: [{ type: "text", text: "echo:hi" }],
    });
  });

  it("returns an object tool result as its output text without metadata", async () => {
    const harness = createHarness();
    await harness.server.handleLine(
      request(8, "tools/call", { name: "counted", arguments: { count: 3 } }),
    );

    const [message] = await waitForMessages(harness, 1);
    expect(message.result).toEqual({
      content: [{ type: "text", text: "count=3" }],
    });
    expect(JSON.stringify(message)).not.toContain("never model-visible");
  });

  it("returns an isError result naming the offending field", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(9, "tools/call", { name: "echo", arguments: {} }));

    const [message] = await waitForMessages(harness, 1);
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0].text).toContain('missing required property "text"');
  });

  it("returns an isError result for an unknown tool", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(10, "tools/call", { name: "missing_tool" }));

    const [message] = await waitForMessages(harness, 1);
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0].text).toContain("unknown tool");
  });

  it("returns an isError result for non-object arguments", async () => {
    const harness = createHarness();
    await harness.server.handleLine(
      request(11, "tools/call", { name: "echo", arguments: "not-an-object" }),
    );

    const [message] = await waitForMessages(harness, 1);
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0].text).toContain("invalid arguments");
  });

  it("returns an isError result for null arguments", async () => {
    const harness = createHarness();
    await harness.server.handleLine(
      request(11, "tools/call", { name: "echo", arguments: null }),
    );
    const [message] = await waitForMessages(harness, 1);
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0].text).toContain("must be an object");
  });

  it("returns an isError result when the tool body throws", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(12, "tools/call", { name: "exploding" }));

    const [message] = await waitForMessages(harness, 1);
    expect(message.result.isError).toBe(true);
    expect(message.result.content[0].text).toContain("kaboom");
  });

  it("rejects a tools/call envelope without a tool name as -32602", async () => {
    const harness = createHarness();
    await harness.server.handleLine(request(13, "tools/call", {}));

    const [message] = await waitForMessages(harness, 1);
    expect(message.error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(message.error.code).toBe(-32602);
    expect(message.result).toBeUndefined();
  });

  it("reports a throwing context factory as an isError result and keeps serving", async () => {
    const harness = createHarness(makeTools(), {
      contextFactory: () => {
        throw new Error("no context here");
      },
    });
    await harness.server.handleLine(
      request(1, "tools/call", { name: "echo", arguments: { text: "hi" } }),
    );
    await harness.server.handleLine(request(2, "ping"));

    const messages = await waitForMessages(harness, 2);
    expect(messages[0].result.isError).toBe(true);
    expect(messages[0].result.content[0].text).toContain("no context here");
    expect(messages[1].id).toBe(2);
    expect(messages[1].result).toEqual({});
    expect(harness.errors.some((message) => message.includes("no context here"))).toBe(true);
  });

  it("passes the tool name and arguments to the context factory", async () => {
    const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
    const harness = createHarness(makeTools(), {
      contextFactory: (info) => {
        seen.push(info);
        return context;
      },
    });
    await harness.server.handleLine(
      request(1, "tools/call", { name: "echo", arguments: { text: "hi" } }),
    );

    await waitForMessages(harness, 1);
    expect(seen).toEqual([{ name: "echo", args: { text: "hi" } }]);
  });

  it("allows graph_control to release a graph_wait without changing ordinary request ordering", async () => {
    let release = () => {};
    let started = () => {};
    const waitingStarted = new Promise<void>(resolve => { started = resolve; });
    const tools: Record<string, CanonicalToolDef> = {
      graph_wait: defineTool({ description: "Wait for graph completion.", args: {},
        async execute() {
          started();
          await new Promise<void>(resolve => { release = resolve; });
          return "complete";
        } }),
      graph_control: defineTool({ description: "Complete the fixture graph.", args: {},
        async execute() { release(); return "applied"; } }),
    };
    const harness = createHarness(tools);
    const serving = harness.server.serve();
    try {
      harness.input.write(request(1, "tools/call", { name: "graph_wait" }) + "\n");
      await waitingStarted;
      harness.input.write(request(2, "tools/call", { name: "graph_control" }) + "\n");
      const messages = await waitForMessages(harness, 2);
      expect(messages.find(message => message.id === 2)?.result.content[0].text).toBe("applied");
      expect(messages.find(message => message.id === 1)?.result.content[0].text).toBe("complete");
    } finally { release(); harness.input.end(); await serving; }
  });

  it("starts graph_wait after earlier requests finish", async () => {
    let release = () => {};
    let started = () => {};
    const declarationStarted = new Promise<void>(resolve => { started = resolve; });
    let declared = false;
    let waited = false;
    const tools: Record<string, CanonicalToolDef> = {
      graph_declare: defineTool({ description: "Declare the fixture graph.", args: {},
        async execute() {
          started(); await new Promise<void>(resolve => { release = resolve; });
          declared = true; return "started";
        } }),
      graph_wait: defineTool({ description: "Read the completed fixture graph.", args: {},
        async execute() { waited = true; expect(declared).toBe(true); return "complete"; } }),
    };
    const harness = createHarness(tools);
    const serving = harness.server.serve();
    try {
      harness.input.write(request(1, "tools/call", { name: "graph_declare" }) + "\n");
      harness.input.write(request(2, "tools/call", { name: "graph_wait" }) + "\n");
      await declarationStarted;
      expect(waited).toBe(false);
      release();
      const messages = await waitForMessages(harness, 2);
      expect(messages.find(message => message.id === 2)?.result.content[0].text).toBe("complete");
    } finally { release(); harness.input.end(); await serving; }
  });

  it.each(["end", "cancel", "close"] as const)("releases graph_wait on connection %s", async ending => {
    let started = () => {};
    const waitingStarted = new Promise<void>(resolve => { started = resolve; });
    const harness = createHarness({ graph_wait: defineTool({ description: "Wait until cancelled.", args: {},
      async execute(_args, ctx) {
        started();
        await new Promise<void>(resolve => {
          if (ctx.abort.aborted) resolve();
          else ctx.abort.addEventListener("abort", () => resolve(), { once: true });
        });
        return "cancelled";
      } }) });
    const serving = harness.server.serve();
    harness.input.write(request(1, "tools/call", { name: "graph_wait" }) + "\n");
    await waitingStarted;
    if (ending === "end") harness.input.end();
    else if (ending === "close") harness.server.close();
    else harness.input.write(notify("notifications/cancelled", { requestId: 1 }) + "\n");
    const messages = await waitForMessages(harness, 1);
    expect(messages[0]?.result.content[0].text).toBe("cancelled");
    harness.input.end();
    await serving;
  });

  it("aborts an in-flight tool call when notifications/cancelled arrives out of band", async () => {
    let started: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let observedReason: unknown;

    const tools: Record<string, CanonicalToolDef> = {
      gated: defineTool({
        description: "Waits until its context signal aborts.",
        args: {},
        async execute(_input, ctx) {
          started();
          await new Promise<void>((resolve) => {
            if (ctx.abort.aborted) {
              observedReason = ctx.abort.reason;
              resolve();
              return;
            }
            ctx.abort.addEventListener(
              "abort",
              () => {
                observedReason = ctx.abort.reason;
                resolve();
              },
              { once: true },
            );
          });
          return "stopped";
        },
      }),
    };

    const harness = createHarness(tools);
    const serving = harness.server.serve();
    harness.input.write(request(1, "tools/call", { name: "gated" }) + "\n");
    await startedPromise;

    // Sent through the input stream while the call is still pending: a
    // notification queued behind the request would only be seen after it ended,
    // and this tool would never resolve.
    harness.input.write(
      notify("notifications/cancelled", { requestId: 1, reason: "user gave up" }) + "\n",
    );

    const messages = await waitForMessages(harness, 1);
    expect(observedReason).toBeInstanceOf(Error);
    expect((observedReason as Error).message).toBe("user gave up");
    expect(messages[0].id).toBe(1);
    expect(messages[0].result).toEqual({
      content: [{ type: "text", text: "stopped" }],
    });

    harness.input.end();
    await serving;
  });

  it("reassembles a line split across chunks, tolerating CRLF and blank lines", async () => {
    const harness = createHarness();
    const serving = harness.server.serve();
    const first = request(1, "ping");

    harness.input.write("\r\n");
    harness.input.write(first.slice(0, 12));
    harness.input.write(first.slice(12) + "\r\n");
    harness.input.write(request(2, "ping") + "\n");

    const messages = await waitForMessages(harness, 2);
    expect(messages.map((message) => message.id)).toEqual([1, 2]);
    expect(messages.map((message) => message.result)).toEqual([{}, {}]);

    harness.input.end();
    await serving;
  });

  it("reassembles a multi-byte character split across data chunks", async () => {
    const harness = createHarness();
    const serving = harness.server.serve();
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    const line = Buffer.from(
      request(1, "tools/call", { name: "echo", arguments: { text: "中文 🙂" } }) + "\n",
      "utf8",
    );
    const ideograph = line.indexOf(Buffer.from("中", "utf8"));
    const emoji = line.indexOf(Buffer.from("🙂", "utf8"));
    expect(ideograph).toBeGreaterThan(0);
    expect(emoji).toBeGreaterThan(ideograph);

    // Split inside the 3-byte ideograph and again inside the 4-byte emoji:
    // decoding each chunk on its own would turn both into U+FFFD.
    harness.input.write(line.subarray(0, ideograph + 1));
    await tick();
    harness.input.write(line.subarray(ideograph + 1, emoji + 2));
    await tick();
    harness.input.write(line.subarray(emoji + 2));

    const messages = await waitForMessages(harness, 1);
    expect(messages[0].id).toBe(1);
    expect(messages[0].result).toEqual({
      content: [{ type: "text", text: "echo:中文 🙂" }],
    });

    harness.input.end();
    await serving;
  });

  it("serve() resolves on input end and never exits the process", async () => {
    const harness = createHarness();
    const serving = harness.server.serve();
    harness.input.write(request(1, "ping") + "\n");
    await waitForMessages(harness, 1);
    harness.input.end();
    await serving;
    expect(harness.messages().length).toBe(1);
  });

  it("close() awaits terminal cleanup before invoking onClose", async () => {
    const session = await openSession("codex-close-test", {
      command: process.execPath,
      args: ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
      backend: "pipe",
    });
    const order: string[] = [];
    const harness = createHarness(makeTools(), {});
    // Rebuild through the option seam so onClose is observable.
    const input = new PassThrough();
    const server = createCodexMcpServer({
      tools: makeTools(), serverVersion: "9.9.9-test", input,
      output: new PassThrough(), onClose: () => { order.push(session.alive ? "alive" : "dead"); order.push("closed"); },
    });
    try {
      await server.close();
      expect(session.alive).toBe(false);
      expect(listSessions("codex-close-test")).toEqual([]);
      expect(order).toEqual(["dead", "closed"]);
    } finally {
      input.end();
      await harness.server.close();
      resetTerminalSessions();
    }
  });

  it("serve() waits for terminal cleanup before resolving", async () => {
    resetTerminalSessions();
    const session = await openSession("codex-serve-test", {
      command: process.execPath,
      args: ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
      backend: "pipe",
    });
    const input = new PassThrough();
    const server = createCodexMcpServer({
      tools: makeTools(), serverVersion: "9.9.9-test", input,
      output: new PassThrough(),
    });
    try {
      input.end();
      await server.serve();
      expect(session.alive).toBe(false);
      expect(listSessions("codex-serve-test")).toEqual([]);
    } finally {
      await server.close();
      resetTerminalSessions();
    }
  }, 10_000);

  it("reports an onClose failure through onError without rejecting close", async () => {
    const errors: string[] = [];
    const input = new PassThrough();
    const server = createCodexMcpServer({
      tools: makeTools(), serverVersion: "9.9.9-test", input,
      output: new PassThrough(),
      onError: (message) => errors.push(message),
      onClose: () => { throw new Error("close handler exploded"); },
    });
    await expect(server.close()).resolves.toBeUndefined();
    expect(errors.join("\n")).toContain("close handler exploded");
    input.end();
  });

  it("serve() resolves for an input that already ended", async () => {
    const harness = createHarness();
    harness.input.end();
    await harness.server.serve();
    expect(harness.messages()).toEqual([]);
  });

  it("reports an asynchronous output error and stops writing", async () => {
    const output = new RecordingOutput();
    const errors: string[] = [];
    const server = createCodexMcpServer({
      tools: makeTools(),
      serverVersion: "9.9.9-test",
      output: output as unknown as NodeJS.WritableStream,
      onError: (message) => errors.push(message),
    });

    await server.handleLine(request(1, "ping"));
    expect(output.writes).toBe(1);

    // An EPIPE on the output arrives asynchronously; without a listener it
    // would become an uncaught exception.
    output.emit("error", new Error("EPIPE"));
    expect(errors.some((message) => message.includes("EPIPE"))).toBe(true);

    // Later writes are skipped instead of throwing once per message.
    await server.handleLine(request(2, "ping"));
    expect(output.writes).toBe(1);
  });

  it("catches a synchronous output write failure and stops writing", async () => {
    let writes = 0;
    const errors: string[] = [];
    const server = createCodexMcpServer({
      tools: makeTools(),
      serverVersion: "9.9.9-test",
      output: {
        write(): boolean {
          writes++;
          throw new Error("stream destroyed");
        },
      } as unknown as NodeJS.WritableStream,
      onError: (message) => errors.push(message),
    });

    await server.handleLine(request(1, "ping"));
    await server.handleLine(request(2, "ping"));

    expect(writes).toBe(1);
    expect(errors.some((message) => message.includes("stream destroyed"))).toBe(true);
  });

  it("rejects an overlong input line, reports an error, and stops accepting further lines", async () => {
    const harness = createHarness(makeTools(), { maxMessageBytes: 128 });
    const serving = harness.server.serve();
    harness.input.write("x".repeat(512));
    await serving;
    await new Promise((resolve) => setImmediate(resolve));
    expect(harness.errors.some((message) => message.includes("exceeded the 128-byte limit"))).toBe(true);
    const messages = harness.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBeNull();
    expect(messages[0].error.code).toBe(JsonRpcErrorCode.InvalidRequest);
    harness.input.write(request(2, "ping") + "\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(harness.messages()).toHaveLength(1);
    harness.input.end();
  });

  it("stops accepting new lines after close and releases the output listener", async () => {
    const harness = createHarness();
    expect(harness.output.listenerCount("error")).toBe(1);
    await harness.server.close();
    expect(harness.output.listenerCount("error")).toBe(0);
    await harness.server.handleLine(request(1, "ping"));
    expect(harness.messages()).toEqual([]);
    harness.input.end();
  });

  it("detaches the active input listeners and resolves serve when closed early", async () => {
    const harness = createHarness();
    const serving = harness.server.serve();
    expect(harness.input.listenerCount("data")).toBe(1);
    await harness.server.close();
    await serving;
    expect(harness.input.listenerCount("data")).toBe(0);
    harness.input.end();
  });

  it("queues responses under output backpressure and resumes when the stream drains", async () => {
    const output = new EventEmitter() as EventEmitter & {
      writes: string[];
      allow: boolean;
      write(chunk: string): boolean;
    };
    output.writes = [];
    output.allow = false;
    output.write = function (chunk: string): boolean {
      this.writes.push(chunk);
      return this.allow;
    };
    const server = createCodexMcpServer({
      tools: makeTools(),
      serverVersion: "9.9.9-test",
      input: new PassThrough(),
      output: output as unknown as NodeJS.WritableStream,
    });
    try {
      await server.handleLine(request(1, "ping"));
      expect(output.writes).toHaveLength(1);
      await server.handleLine(request(2, "ping"));
      expect(output.writes).toHaveLength(1);
      output.allow = true;
      output.emit("drain");
      expect(output.writes).toHaveLength(2);
      expect(JSON.parse(output.writes[1]!).id).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("serve() resolves for an input destroyed before serve()", async () => {
    const harness = createHarness();
    harness.input.destroy();
    // Let the destroy's "close" fire before serve(): a stream destroyed and
    // already closed never emits "end"/"close" again.
    await new Promise((resolve) => setImmediate(resolve));
    await harness.server.serve();
    expect(harness.messages()).toEqual([]);
  });
});

// ── Stdout guard ─────────────────────────────────────────────────────────────

/** Minimal event-emitting writable: counts writes without touching a real fd. */
class RecordingOutput extends EventEmitter {
  writes = 0;
  write(): boolean {
    this.writes++;
    return true;
  }
}

describe("installProtocolStdoutGuard", () => {
  const realStdoutWrite = process.stdout.write;
  const spies: Array<{ mockRestore(): void }> = [];
  let activeGuard: ProtocolStdoutGuard | undefined;

  afterEach(() => {
    activeGuard?.restore();
    activeGuard = undefined;
    for (const spy of spies.splice(0)) spy.mockRestore();
    process.stdout.write = realStdoutWrite;
  });

  function recordStderr(): string[] {
    const chunks: string[] = [];
    spies.push(
      vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        chunks.push(String(chunk));
        return true;
      }) as never),
    );
    return chunks;
  }

  function recordingStdout(): string[] {
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as never;
    return chunks;
  }

  function loggingServer(guard: ProtocolStdoutGuard, body: () => void): CodexMcpServer {
    const tools: Record<string, CanonicalToolDef> = {
      logging: defineTool({
        description: "Logs while it runs.",
        args: {},
        async execute() {
          body();
          return "ok";
        },
      }),
    };
    return createCodexMcpServer({
      tools,
      serverVersion: "9.9.9-test",
      input: new PassThrough(),
      output: guard.stream,
      onError: () => {},
    });
  }

  it("diverts library stdout to stderr and keeps protocol lines on the captured writer", async () => {
    const protocol = recordingStdout();
    const inPlaceWriter = process.stdout.write;
    const guard = installProtocolStdoutGuard();
    activeGuard = guard;
    const stderr = recordStderr();

    const server = loggingServer(guard, () => {
      // A library that logs to stdout (crawlee's @apify/log does this during
      // web_search/web_read).
      process.stdout.write("library: direct write\n");
      // The console.log code path Node's global console takes.
      new Console({ stdout: process.stdout }).log("library: console log");
    });
    await server.handleLine(request(1, "tools/call", { name: "logging" }));

    const protocolText = protocol.join("");
    const stderrText = stderr.join("");
    // The server's own protocol line still reaches the captured writer.
    expect(protocolText).toContain('"id":1');
    expect(protocolText).toContain("ok");
    // Library output never reached the protocol stream...
    expect(protocolText).not.toContain("library:");
    // ...and was diverted to stderr instead.
    expect(stderrText).toContain("library: direct write");
    expect(stderrText).toContain("library: console log");

    // restore() puts back the writer that was in place at install time.
    expect(process.stdout.write).not.toBe(inPlaceWriter);
    guard.restore();
    activeGuard = undefined;
    expect(process.stdout.write).toBe(inPlaceWriter);
  });

  it("installs once: a second call returns the same handle without re-patching", () => {
    const fake = (() => true) as never;
    process.stdout.write = fake;

    const first = installProtocolStdoutGuard();
    activeGuard = first;
    const forwarder = process.stdout.write;
    const second = installProtocolStdoutGuard();

    expect(second).toBe(first);
    expect(process.stdout.write).toBe(forwarder);
    expect(process.stdout.write).not.toBe(fake);

    first.restore();
    activeGuard = undefined;
    expect(process.stdout.write).toBe(fake);
  });

  it("keeps an early stdout error handled before a server is attached", () => {
    recordingStdout();
    const baselineListeners = process.stdout.listenerCount("error");
    const guard = installProtocolStdoutGuard();
    activeGuard = guard;

    // Installing owns the error listener: with no consumer attached yet, the
    // event must still be handled instead of becoming an uncaught exception
    // during boot, and restore() must detach it.
    expect(process.stdout.listenerCount("error")).toBe(baselineListeners + 1);
    expect(() => process.stdout.emit("error", new Error("early EPIPE"))).not.toThrow();
    guard.restore();
    activeGuard = undefined;
    expect(process.stdout.listenerCount("error")).toBe(baselineListeners);
  });

  it("surfaces an async stdout error to the server attached through the guard", async () => {
    const protocol = recordingStdout();
    const guard = installProtocolStdoutGuard();
    activeGuard = guard;
    const errors: string[] = [];

    const server = createCodexMcpServer({
      tools: makeTools(),
      serverVersion: "9.9.9-test",
      input: new PassThrough(),
      output: guard.stream,
      onError: (message) => errors.push(message),
    });

    await server.handleLine(request(1, "ping"));
    expect(protocol.length).toBe(1);
    expect(protocol.join("")).toContain('"id":1');

    // A real fd-1 writer fails asynchronously (EPIPE once the reader is gone).
    // The event reaches the server through guard.stream; before the guard
    // exposed its error surface no listener existed on this path, so the event
    // was an uncaught exception.
    process.stdout.emit("error", new Error("write EPIPE"));
    expect(errors.some((message) => message.includes("EPIPE"))).toBe(true);

    // The output is marked broken, so later responses are skipped instead of
    // throwing once per message.
    await server.handleLine(request(2, "ping"));
    expect(protocol.length).toBe(1);
  });

  it("keeps console.log off the protocol stream during a tool call", async () => {
    const protocol = recordingStdout();
    const guard = installProtocolStdoutGuard();
    activeGuard = guard;
    recordStderr();

    const server = loggingServer(guard, () => console.log("library: global console log"));
    await server.handleLine(request(1, "tools/call", { name: "logging" }));

    expect(protocol.join("")).toContain('"id":1');
    expect(protocol.join("")).not.toContain("library: global console log");
  });

  it("diverts the real Node global console to stderr in a subprocess", async () => {
    const guardUrl = new URL("../../../../../src/platform/adapters/codex/mcp/stdout-guard.ts", import.meta.url).href;
    const child = spawnProcess([process.execPath, "--input-type=module", "-e", `
      import { installProtocolStdoutGuard } from ${JSON.stringify(guardUrl)};
      const guard = installProtocolStdoutGuard();
      console.log("library: global console log");
      guard.stream.write("protocol-only");
      guard.restore();
    `]);
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(0);
    expect(stdout).toBe("protocol-only");
    expect(stderr).toContain("library: global console log");
  });
});

// ── Entry point ──────────────────────────────────────────────────────────────

describe("entries/codex", () => {
  it("importing the module is side-effect free", async () => {
    const entryUrl = new URL("../../../../../src/entries/codex.ts", import.meta.url).href;
    const child = spawnProcess([process.execPath, "--input-type=module", "-e", `
      const stdinBefore = process.stdin.listenerCount("data");
      const writes = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
      const mod = await import(${JSON.stringify(entryUrl)});
      process.stdout.write = originalWrite;
      console.log(JSON.stringify({
        main: typeof mod.main,
        startCodexMcpServer: typeof mod.startCodexMcpServer,
        hasDefault: mod.default !== undefined,
        writes,
        stdinDataListeners: process.stdin.listenerCount("data") - stdinBefore,
      }));
    `]);
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({
      main: "function",
      startCodexMcpServer: "function",
      hasDefault: true,
      writes: [],
      stdinDataListeners: 0,
    });
  });
});

// ── MCP instructions ─────────────────────────────────────────────────────────

describe("buildCodexInstructions", () => {
  it("directs graph callers to wait, including bounded wait renewal and attention handling", async () => {
    const { buildCodexInstructions } = await import("../../../../../src/entries/codex.ts");
    const instructions = buildCodexInstructions({ graph_declare: {}, graph_wait: {} });
    expect(instructions).toContain("call graph_wait");
    expect(instructions).toContain("instead of repeatedly polling graph_status");
    expect(instructions).toContain("On timeout");
    expect(instructions).toContain("Continue dependent work only after status=complete");
    expect(instructions).toContain("parent_notification.available");
    expect(instructions).toContain("end the turn; do not poll graph_status or call graph_wait");
    expect(buildCodexInstructions({ graph_declare: {} })).not.toContain("call graph_wait");
  });

  it("carries one workflow block per registered family and nothing for an absent one", async () => {
    const { buildCodexInstructions } = await import("../../../../../src/entries/codex.ts");

    const neither = buildCodexInstructions(standaloneCodexTools(false, false));
    expect(neither).not.toContain("Computer use workflow");
    expect(neither).not.toContain("Browser use workflow");

    const computerOnly = buildCodexInstructions(standaloneCodexTools(true, false));
    expect(computerOnly).toContain("Computer use workflow");
    expect(computerOnly).not.toContain("Browser use workflow");

    const both = buildCodexInstructions(standaloneCodexTools(true, true));
    expect(both).toContain("Computer use workflow");
    expect(both).toContain("Browser use workflow");
    expect(both).toContain("browse_snapshot");
    // The computer block comes first, and the two are separated by one blank line.
    expect(both.indexOf("Computer use workflow")).toBeLessThan(both.indexOf("Browser use workflow"));
  });
});

// ── Session id resolution ────────────────────────────────────────────────────

describe("resolveCodexSessionId", () => {
  const envKey = "ROLEBOX_SESSION_ID";
  const savedEnv = process.env[envKey];

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[envKey];
    else process.env[envKey] = savedEnv;
  });

  it("prefers the ROLEBOX_SESSION_ID override over the handshake session id", async () => {
    const { resolveCodexSessionId } = await import("../../../../../src/entries/codex.ts");
    process.env[envKey] = "env-session";
    expect(resolveCodexSessionId({ sessionId: "client-session" })).toBe("env-session");
  });

  it("reads a session id from the initialize clientInfo", async () => {
    const { resolveCodexSessionId } = await import("../../../../../src/entries/codex.ts");
    delete process.env[envKey];
    expect(resolveCodexSessionId({ sessionId: "client-session" })).toBe("client-session");
  });

  it("falls back to the codex default when neither source supplies one", async () => {
    const { resolveCodexSessionId, DEFAULT_CODEX_SESSION_ID } = await import(
      "../../../../../src/entries/codex.ts"
    );
    delete process.env[envKey];
    expect(resolveCodexSessionId(undefined)).toBe(DEFAULT_CODEX_SESSION_ID);
    expect(DEFAULT_CODEX_SESSION_ID).toBe("codex");
  });
});
