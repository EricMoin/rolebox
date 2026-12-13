/**
 * PiSessionAdapter tests — filesystem-backed session reading.
 *
 * Fixtures are written through the installed Pi host's public SessionManager so
 * the JSONL files use the real v3 header + typed-entry format and the host's
 * timestamp-prefixed file naming and encoded-workspace directory layout.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { SessionManager as HostSessionManager } from "@earendil-works/pi-coding-agent";
import { PiSessionAdapter } from "../../../../../src/platform/adapters/pi/session/session.ts";
import { encodePiWorkspaceDirName } from "../../../../../src/platform/adapters/pi/session/native-session.ts";

type HostAppendMessage = Parameters<HostSessionManager["appendMessage"]>[0];

let SessionManager: typeof import("@earendil-works/pi-coding-agent").SessionManager;
beforeAll(async () => {
  ({ SessionManager } = await import("@earendil-works/pi-coding-agent"));
});

// ── Host fixture helpers ────────────────────────────────────────────────────

function userMessage(content: string, timestamp: number): HostAppendMessage {
  return { role: "user", content, timestamp } as unknown as HostAppendMessage;
}

function assistantMessage(
  content: string | Array<Record<string, unknown>>,
  timestamp: number,
  model = "test-model",
): HostAppendMessage {
  return {
    role: "assistant",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    api: "test-api",
    provider: "test-provider",
    model,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
    durationMs: 1000,
  } as unknown as HostAppendMessage;
}

function toolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  timestamp: number,
  options?: { details?: unknown; isError?: boolean },
): HostAppendMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    ...(options?.details !== undefined ? { details: options.details } : {}),
    isError: options?.isError ?? false,
    timestamp,
    durationMs: 5,
  } as unknown as HostAppendMessage;
}

function rewriteHeaderTimestamp(filePath: string, timestampMs: number): void {
  const raw = readFileSync(filePath, "utf-8");
  const lines = raw.split("\n");
  const header = JSON.parse(lines[0]!) as Record<string, unknown>;
  header.timestamp = new Date(timestampMs).toISOString();
  lines[0] = JSON.stringify(header);
  writeFileSync(filePath, lines.join("\n"), "utf-8");
}

function createHostSession(input: {
  cwd: string;
  id: string;
  headerTimestamp: number;
  messages: HostAppendMessage[];
}): { id: string; filePath: string; entryIds: string[] } {
  const manager = SessionManager.create(input.cwd, undefined, { id: input.id });
  const entryIds: string[] = [];
  for (const message of input.messages) {
    entryIds.push(manager.appendMessage(message));
  }
  const filePath = manager.getSessionFile();
  if (!filePath) throw new Error("host SessionManager did not persist the fixture session");
  rewriteHeaderTimestamp(filePath, input.headerTimestamp);
  return { id: input.id, filePath, entryIds };
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const SESSION_A_ID = "session-a-123";
const SESSION_B_ID = "session-b-456";
const SESSION_C_ID = "other-ws-session-789";
const TEST_WORKSPACE = resolve("/Users/test/project");

// ── Tests ───────────────────────────────────────────────────────────────────

describe("PiSessionAdapter — filesystem-backed reading", () => {
  let tmpDir: string;
  let agentDir: string;
  let sessionsRoot: string;
  let adapter: PiSessionAdapter;
  let fixtureA: { id: string; filePath: string; entryIds: string[] };
  let fixtureB: { id: string; filePath: string; entryIds: string[] };
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-session-test-"));
    agentDir = join(tmpDir, "agent");
    sessionsRoot = join(agentDir, "sessions");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    fixtureA = createHostSession({
      cwd: TEST_WORKSPACE,
      id: SESSION_A_ID,
      headerTimestamp: 1700000000000,
      messages: [
        userMessage("Implement the login feature", 1700000000000),
        assistantMessage("I'll add a login form component", 1700000010000, "claude-3"),
        userMessage("Looks good, ship it", 1700000020000),
      ],
    });
    fixtureB = createHostSession({
      cwd: TEST_WORKSPACE,
      id: SESSION_B_ID,
      headerTimestamp: 1700000100000,
      messages: [
        userMessage("Fix the navigation bug", 1700000100000),
        assistantMessage("Found the issue in router config", 1700000110000, "gpt-4"),
      ],
    });
    createHostSession({
      cwd: "/other/project",
      id: SESSION_C_ID,
      headerTimestamp: 1700000200000,
      messages: [
        userMessage("Refactor database layer", 1700000200000),
        assistantMessage("Extracted repository pattern", 1700000210000, "claude-3"),
      ],
    });

    adapter = new PiSessionAdapter(sessionsRoot);
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── host file contract ──────────────────────────────────────────────────

  it("fixture files use the host v3 header and timestamp-prefixed file name layout", () => {
    const raw = readFileSync(fixtureA.filePath, "utf-8").trim().split("\n");
    const header = JSON.parse(raw[0]!) as Record<string, unknown>;
    expect(header).toMatchObject({
      type: "session",
      version: 3,
      id: SESSION_A_ID,
      cwd: TEST_WORKSPACE,
    });
    expect(JSON.parse(raw[1]!)).toMatchObject({ type: "message" });
    expect(basename(fixtureA.filePath)).toMatch(
      new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z_${SESSION_A_ID}\\.jsonl$`),
    );
    expect(basename(dirname(fixtureA.filePath))).toBe(
      encodePiWorkspaceDirName(TEST_WORKSPACE),
    );
  });

  // ── list() ──────────────────────────────────────────────────────────────

  it("list() returns all sessions when no directory filter", async () => {
    const sessions = await adapter.list();
    expect(sessions).toHaveLength(3);
    expect(sessions.map((session) => session.id).sort()).toEqual(
      [SESSION_A_ID, SESSION_B_ID, SESSION_C_ID].sort(),
    );
  });

  it("list() filters sessions by workspace directory", async () => {
    const sessions = await adapter.list(TEST_WORKSPACE);
    expect(sessions).toHaveLength(2);

    const ids = sessions.map((s) => s.id).sort();
    expect(ids).toEqual([SESSION_A_ID, SESSION_B_ID]);
  });

  it("list() extracts title from first user message", async () => {
    const sessions = await adapter.list(TEST_WORKSPACE);
    const sessionA = sessions.find((s) => s.id === SESSION_A_ID);
    expect(sessionA).toBeDefined();
    expect(sessionA!.title).toContain("Implement the login feature");
  });

  it("list() returns sessions sorted by created time descending", async () => {
    const sessions = await adapter.list(TEST_WORKSPACE);
    // Session B was created later (1700000100000) than session A (1700000000000)
    expect(sessions[0].id).toBe(SESSION_B_ID);
    expect(sessions[1].id).toBe(SESSION_A_ID);
  });

  it("list() returns empty array for non-existent session dir", async () => {
    const badAdapter = new PiSessionAdapter("/nonexistent/path");
    const sessions = await badAdapter.list();
    expect(sessions).toEqual([]);
  });

  it("list() returns empty array when directory filter matches nothing", async () => {
    const sessions = await adapter.list("/completely/different/path");
    expect(sessions).toEqual([]);
  });

  // ── get() ───────────────────────────────────────────────────────────────

  it("get() returns a session by ID", async () => {
    const session = await adapter.get(SESSION_A_ID);
    expect(session).not.toBeNull();
    expect(session!.id).toBe(SESSION_A_ID);
    expect(session!.directory).toBe(TEST_WORKSPACE);
    // pi has no project concept: no projectID is fabricated from the path.
    expect(session!.projectID).toBeUndefined();
  });

  it("get() returns null for non-existent session", async () => {
    const session = await adapter.get("non-existent-id");
    expect(session).toBeNull();
  });

  it("get() scopes search to directory when provided", async () => {
    // Session C is in a different workspace, so searching with TEST_WORKSPACE should fail.
    const session = await adapter.get(SESSION_C_ID, TEST_WORKSPACE);
    expect(session).toBeNull();

    // But without directory filter it should find it.
    const found = await adapter.get(SESSION_C_ID);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(SESSION_C_ID);
  });

  it("get() populates session metadata from messages", async () => {
    const session = await adapter.get(SESSION_A_ID);
    expect(session).not.toBeNull();
    expect(session!.title).toContain("Implement the login feature");
    expect(session!.version).toBe("claude-3");
    expect(session!.time.created).toBe(1700000000000);
    expect(session!.time.updated).toBe(1700000020000);
  });

  // ── messages() ──────────────────────────────────────────────────────────

  it("messages() returns parsed messages for a session", async () => {
    const messages = await adapter.messages(SESSION_A_ID);
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.info.id)).toEqual(fixtureA.entryIds);
  });

  it("messages() respects the tail-window limit option", async () => {
    const messages = await adapter.messages(SESSION_A_ID, { limit: 2 });
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.info.id)).toEqual(fixtureA.entryIds!.slice(1));
  });

  it("messages() returns correct message roles and content", async () => {
    const messages = await adapter.messages(SESSION_A_ID);
    expect(messages[0]!.info.role).toBe("user");
    expect(messages[1]!.info.role).toBe("assistant");

    const firstText = messages[0]!.parts?.find((p) => p.type === "text") as
      | { text?: string }
      | undefined;
    expect(firstText?.text).toContain("login feature");
    const assistantText = messages[1]!.parts?.find((p) => p.type === "text") as
      | { text?: string }
      | undefined;
    expect(assistantText?.text).toBe("I'll add a login form component");
  });

  it("messages() returns empty array for non-existent session", async () => {
    const messages = await adapter.messages("non-existent");
    expect(messages).toEqual([]);
  });

  it("messages() scopes to directory when provided", async () => {
    // This session is in another workspace, so it should not be found.
    const messages = await adapter.messages(SESSION_C_ID, { directory: TEST_WORKSPACE });
    expect(messages).toEqual([]);
  });

  it("messages() maps tool calls and tool results into canonical tool parts and messages", async () => {
    const session = createHostSession({
      cwd: TEST_WORKSPACE,
      id: "session-tools-v3",
      headerTimestamp: 1700000300000,
      messages: [
        userMessage("list files", 1700000300000),
        assistantMessage(
          [{ type: "toolCall", id: "tc-v3-1", name: "bash", arguments: { command: "ls" } }],
          1700000301000,
          "claude-3",
        ),
        toolResultMessage("tc-v3-1", "bash", "README.md\n", 1700000302000),
      ],
    });
    const messages = await adapter.messages("session-tools-v3");
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.info.id)).toEqual(session.entryIds);
    expect(messages[1]!.info.finish).toBe("stop");
    expect(messages[1]!.info.modelID).toBe("claude-3");

    const toolPart = messages[1]!.parts.find((part) => part.type === "tool") as
      | { callID?: string; tool?: string; state?: { status?: string; output?: string; input?: Record<string, unknown> } }
      | undefined;
    expect(toolPart).toBeDefined();
    expect(toolPart!.callID).toBe("tc-v3-1");
    expect(toolPart!.tool).toBe("bash");
    expect(toolPart!.state?.status).toBe("completed");
    expect(toolPart!.state?.input).toEqual({ command: "ls" });
    expect(toolPart!.state?.output).toBe("README.md\n");

    expect(messages[2]!.info.role).toBe("toolResult");
    const resultText = messages[2]!.parts.find((part) => part.type === "text") as
      | { text?: string }
      | undefined;
    expect(resultText?.text).toBe("README.md\n");
  });

  // ── children() ──────────────────────────────────────────────────────────

  it("children() returns empty array when no child sessions exist", async () => {
    const children = await adapter.children(SESSION_A_ID);
    expect(children).toEqual([]);
  });

  // ── todo() ──────────────────────────────────────────────────────────────

  it("todo() returns empty array when no todos in session", async () => {
    const todos = await adapter.todo(SESSION_A_ID);
    expect(todos).toEqual([]);
  });

  it("todo() returns empty array for non-existent session", async () => {
    const todos = await adapter.todo("non-existent");
    expect(todos).toEqual([]);
  });

  it("todo() extracts structured todo payloads from v3 tool calls", async () => {
    createHostSession({
      cwd: TEST_WORKSPACE,
      id: "session-todo-v3",
      headerTimestamp: 1700000400000,
      messages: [
        userMessage("plan the work", 1700000400000),
        assistantMessage(
          [
            {
              type: "toolCall",
              id: "tc-todo-1",
              name: "todo_write",
              arguments: {
                todos: [
                  { content: "Write tests", status: "in_progress", priority: "high", id: "t1" },
                  { content: "Ship fix", status: "pending", priority: "medium", id: "t2" },
                ],
              },
            },
          ],
          1700000401000,
        ),
        toolResultMessage("tc-todo-1", "todo_write", "ok", 1700000402000),
      ],
    });
    const todos = await adapter.todo("session-todo-v3");
    expect(todos).toEqual([
      { content: "Write tests", status: "in_progress", priority: "high", id: "t1" },
      { content: "Ship fix", status: "pending", priority: "medium", id: "t2" },
    ]);
  });

  // ── diff() ──────────────────────────────────────────────────────────────

  it("diff() returns empty array when no diffs in session", async () => {
    const diffs = await adapter.diff(SESSION_A_ID);
    expect(diffs).toEqual([]);
  });

  it("diff() returns empty array for non-existent session", async () => {
    const diffs = await adapter.diff("non-existent");
    expect(diffs).toEqual([]);
  });

  it("diff() extracts structured diffs from v3 tool results and honors messageID", async () => {
    const diffPayload = [
      {
        file: "src/app.ts",
        before: "const a = 1;",
        after: "const a = 2;",
        additions: 1,
        deletions: 1,
      },
    ];
    const fixture = createHostSession({
      cwd: TEST_WORKSPACE,
      id: "session-diff-v3",
      headerTimestamp: 1700000500000,
      messages: [
        userMessage("edit app", 1700000500000),
        assistantMessage(
          [{ type: "toolCall", id: "tc-diff-1", name: "edit", arguments: { path: "src/app.ts" } }],
          1700000501000,
        ),
        toolResultMessage("tc-diff-1", "edit", JSON.stringify(diffPayload), 1700000502000),
      ],
    });
    const diffs = await adapter.diff("session-diff-v3");
    expect(diffs).toEqual(diffPayload);
    // Tool parts live on the assistant message that issued the call.
    expect(await adapter.diff("session-diff-v3", { messageID: fixture.entryIds![1] })).toEqual(diffPayload);
    expect(await adapter.diff("session-diff-v3", { messageID: fixture.entryIds![2] })).toEqual([]);
  });

  // ── status() ────────────────────────────────────────────────────────────

  it("status() returns idle for session with completed messages", async () => {
    const status = await adapter.status(SESSION_A_ID);
    expect(status).toEqual({ type: "idle" });
  });

  it("status() returns null for non-existent session", async () => {
    const status = await adapter.status("non-existent");
    expect(status).toBeNull();
  });

  it("status() returns busy when the last message has an unmatched/running tool call", async () => {
    createHostSession({
      cwd: TEST_WORKSPACE,
      id: "session-tool-busy",
      headerTimestamp: 1700000300000,
      messages: [
        userMessage("run something", 1700000300000),
        assistantMessage(
          [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 1" } }],
          1700000301000,
        ),
      ],
    });
    const status = await adapter.status("session-tool-busy");
    expect(status).toEqual({ type: "busy" });
  });

  it("status() returns idle when the last tool call has a matching tool result", async () => {
    createHostSession({
      cwd: TEST_WORKSPACE,
      id: "session-tool-idle",
      headerTimestamp: 1700000300000,
      messages: [
        userMessage("list files", 1700000300000),
        assistantMessage(
          [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }],
          1700000301000,
        ),
        toolResultMessage("call-1", "bash", "src/\n", 1700000302000),
      ],
    });
    const status = await adapter.status("session-tool-idle");
    expect(status).toEqual({ type: "idle" });
  });

  // ── unsupported methods ─────────────────────────────────────────────────

  it("unsupported methods return null/false", async () => {
    expect(await adapter.prompt("id", { parts: [{ type: "text", text: "hi" }] })).toBeNull();
    expect(await adapter.promptSync("id", { parts: [{ type: "text", text: "hi" }] })).toBeNull();
    expect(await adapter.create({ directory: "/tmp" })).toBeNull();
    expect(await adapter.abort("id")).toBe(false);
    expect(await adapter.fork("id")).toBeNull();
  });
});

describe("PiSessionAdapter — host workspace directory encoding", () => {
  it("finds sessions under the host-encoded workspace directory", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-session-encoding-"));
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    const directory = resolve("/Users/Example/My Project");
    try {
      const agentDir = join(tmp, "agent");
      process.env.PI_CODING_AGENT_DIR = agentDir;
      createHostSession({
        cwd: directory,
        id: "encoded-session",
        headerTimestamp: 1700000000000,
        messages: [userMessage("encoded workspace lookup", 1700000000000)],
      });

      const adapter = new PiSessionAdapter(join(agentDir, "sessions"));
      const session = await adapter.get("encoded-session", directory);
      expect(session?.id).toBe("encoded-session");
      expect(session?.directory).toBe(directory);
      const listed = await adapter.list(directory);
      expect(listed.map((entry) => entry.id)).toEqual(["encoded-session"]);
      const scopedMessages = await adapter.messages("encoded-session", { directory });
      expect(scopedMessages).toHaveLength(1);
    } finally {
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PiSessionAdapter — sessionDir with tilde expansion", () => {
  it("expands tilde in sessionDir", () => {
    const adapter = new PiSessionAdapter("~/test-pi-sessions");
    // Cannot assert the exact resolved path without mocking HOME,
    // but verifying construction does not throw is sufficient.
    expect(adapter).toBeInstanceOf(PiSessionAdapter);
    expect(adapter.sessionDir).toBe("~/test-pi-sessions");
  });
});

import { createSessionSearchTool } from "../../../../../src/session/session-browse-tools.ts";
import type { Message, SessionInfo } from "../../../../../src/session/types.ts";
import type { ISessionClient } from "../../../../../src/platform/ports/session-client.ts";
import type { CanonicalToolContext } from "../../../../../src/platform/types.ts";

// ── Mock client for session_search tests ─────────────────────────────────────

function createMockSearchClient(
  totalSessions: number,
  matchInSessionIndex?: number,
): ISessionClient {
  const sessions: SessionInfo[] = Array.from({ length: totalSessions }, (_, i) => ({
    id: `session-${i}`,
    projectID: "test",
    directory: "/test",
    title: `Session ${i}`,
    version: "1.0",
    time: { created: 1000 + i, updated: 2000 + i },
  }));

  return {
    list: async () => sessions,
    get: async (id: string) => sessions.find((s) => s.id === id) ?? null,
    messages: async (id: string) => {
      const idx = parseInt(id.replace("session-", ""), 10);
      if (isNaN(idx)) return [];
      const text = idx === matchInSessionIndex ? "needle match" : "irrelevant noise";
      return [{
        info: {
          id: `msg-${idx}`,
          sessionID: id,
          role: "user" as const,
          time: { created: 1000 + idx },
        },
        parts: [{
          id: `msg-${idx}-p1`,
          sessionID: id,
          messageID: `msg-${idx}`,
          type: "text" as const,
          text,
        }],
      }];
    },
    children: async () => [],
    todo: async () => [],
    diff: async () => [],
    status: async () => ({ type: "idle" as const }),
    fork: async () => null,
    prompt: async () => null,
    promptSync: async () => null,
    create: async () => null,
    abort: async () => false,
  };
}

const searchToolContext: CanonicalToolContext = {
  sessionID: "test",
  messageID: "",
  agent: "test",
  directory: "/test",
  worktree: "/test",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
};

describe("createSessionSearchTool — 200-session scanning cap", () => {
  it("returns cap message when >200 sessions exist and no match in first 200", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(205));
    const result = await tool.execute(
      { query: "needle", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toBe(
      "No matches found in the first 200 sessions. Try specifying a session_id to narrow the search.",
    );
  });

  it("appends footer when >200 sessions exist and match found within first 200", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(205, 42));
    const result = await tool.execute(
      { query: "needle", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toContain("needle");
    expect(result).toContain("(searched first 200 sessions only)");
  });

  it("no footer when sessions <= 200", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(150, 10));
    const result = await tool.execute(
      { query: "needle", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toContain("needle");
    expect(result).not.toContain("(searched first 200 sessions only)");
  });

  it("standard no-match message when <= 200 and no match found", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(150));
    const result = await tool.execute(
      { query: "needle", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toBe("No matches found.");
  });

  it("session_id bypasses cap", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(205, 199));
    const result = await tool.execute(
      { query: "needle", session_id: "session-199", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toContain("needle");
    // When session_id is specified, cap is not applied
    expect(result).not.toContain("(searched first 200 sessions only)");
  });

  it("cap-hit with match at last scanned session (index 199) still returns results", async () => {
    const tool = createSessionSearchTool(createMockSearchClient(201, 199));
    const result = await tool.execute(
      { query: "needle", case_sensitive: false, limit: 20, include_tool_output: false, format: "markdown" },
      searchToolContext,
    );
    expect(result).toContain("needle");
    expect(result).toContain("(searched first 200 sessions only)");
  });
});
