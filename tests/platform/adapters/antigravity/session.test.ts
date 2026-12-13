import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AntigravityConversationClient,
  type FetchLike,
} from "../../../../src/platform/adapters/antigravity/conversation-client.ts";
import { AntigravitySessionAdapter } from "../../../../src/platform/adapters/antigravity/session.ts";
import { AntigravitySessionStateStore } from "../../../../src/platform/adapters/antigravity/hooks/state.ts";
import { readAntigravityTranscript } from "../../../../src/platform/adapters/antigravity/transcript.ts";
import { createAntigravityRuntime } from "../../../../src/platform/adapters/antigravity/runtime.ts";

let appDataDir: string;
let stateDir: string;

beforeEach(() => {
  appDataDir = mkdtempSync(join(tmpdir(), "rolebox-agy-appdata-"));
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-sess-state-"));
});

afterEach(() => {
  rmSync(appDataDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

interface ConversationFixture {
  readonly sessions: AntigravitySessionAdapter;
  readonly calls: Array<{ url: string; headers: Record<string, string>; body: unknown }>;
}

function makeConversationFixture(): ConversationFixture {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const fakeFetch: FetchLike = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, headers: init?.headers ?? {}, body });
    if (url.endsWith("/ListConversations")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            conversations: [
              {
                id: "conv-1",
                metadata: { createTime: "2026-12-01T10:00:00Z", projectId: "proj-1" },
                annotations: { title: "Refactor auth" },
                state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-01T10:05:00Z" },
              },
            ],
          });
        },
      };
    }
    if (url.endsWith("/GetConversation")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            id: "conv-1",
            metadata: { createTime: "2026-12-01T10:00:00Z", projectId: "proj-1" },
            annotations: { title: "Refactor auth" },
            state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-01T10:06:00Z" },
          });
        },
      };
    }
    if (url.endsWith("/CreateConversation")) {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            conversation: {
              id: "conv-new",
              metadata: { createTime: "2026-12-01T10:10:00Z", projectId: "proj-1" },
              annotations: { title: (body as { title?: string }).title },
              state: { runState: "RUN_STATE_IDLE" },
            },
          });
        },
      };
    }
    return { ok: false, status: 404, statusText: "Not Found", async text() { return "not found"; } };
  };

  const client = new AntigravityConversationClient({
    address: "127.0.0.1:5387",
    csrfToken: "test-csrf",
    projectId: "proj-1",
    fetch: fakeFetch,
  });
  const store = new AntigravitySessionStateStore({ stateDir });
  const sessions = new AntigravitySessionAdapter({
    directory: "/path/to/workspace",
    roles: [],
    client,
    stateStore: store,
    appDataDirs: [appDataDir],
  });
  return { sessions, calls };
}

describe("AntigravityConversationClient & AntigravitySessionAdapter", () => {
  it("sends Connect HTTP+JSON requests with required headers and maps conversations", async () => {
    const { sessions, calls } = makeConversationFixture();
    const list = await sessions.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "conv-1",
      projectID: "proj-1",
      title: "Refactor auth",
    });

    expect(calls[0]?.headers).toEqual({
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": "test-csrf",
    });
  });

  it("maps conversation status and observeActivity readings", async () => {
    const { sessions } = makeConversationFixture();
    expect(await sessions.status("conv-1")).toEqual({ type: "busy" });
    expect(await sessions.observeActivity("conv-1")).toBe("running");
  });

  it("creates a conversation and records the selected agent", async () => {
    const { sessions } = makeConversationFixture();
    const created = await sessions.create({ directory: "/path/to/workspace", agent: "reviewer" });
    expect(created?.id).toBe("conv-new");
    expect(sessions.agentOf("conv-new")).toBe("reviewer");
  });

  it("degrades unsupported ConversationService RPCs honestly", async () => {
    const { sessions } = makeConversationFixture();
    // Honest degradations for unsupported ConversationService RPCs.
    expect(await sessions.fork("conv-1")).toBeNull();
    expect(await sessions.abort("conv-1")).toBe(false);
    expect(await sessions.diff("conv-1")).toEqual([]);
    expect(await sessions.todo("conv-1")).toEqual([]);
  });

  it("reads local Antigravity transcript.jsonl files into canonical messages", async () => {
    const logDir = join(appDataDir, "brain", "conv-42", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ id: "m1", role: "user", text: "Fix the bug", timestamp: "2026-12-01T00:00:00Z" }),
        "not-valid-json",
        JSON.stringify({
          id: "m2",
          role: "assistant",
          text: "Checking the file now.",
          toolCall: { id: "tc-1", name: "read_file", args: { Path: "/path/to/a.ts" } },
          timestamp: "2026-12-01T00:00:02Z",
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const messages = readAntigravityTranscript("conv-42", { appDataDirs: [appDataDir] });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.info.role).toBe("user");
    expect(messages[0]?.parts[0]).toMatchObject({ type: "text", text: "Fix the bug" });
    expect(messages[1]?.info.role).toBe("assistant");
    expect(messages[1]?.parts).toHaveLength(2);

    // Path traversal IDs are safely rejected.
    expect(readAntigravityTranscript("../escape", { appDataDirs: [appDataDir] })).toEqual([]);
  });

  it("degrades cleanly when ANTIGRAVITY_LS_ADDRESS is unset", async () => {
    const client = new AntigravityConversationClient({ env: {} });
    expect(client.configured).toBe(false);

    const sessions = new AntigravitySessionAdapter({
      directory: "/path/to/workspace",
      roles: [],
      client,
      stateStore: new AntigravitySessionStateStore({ stateDir }),
    });

    expect(await sessions.list()).toEqual([]);
    expect(await sessions.get("conv-1")).toBeNull();
    expect(await sessions.status("conv-1")).toBeNull();
    expect(await sessions.observeActivity("conv-1")).toBe("unknown");
    expect(await sessions.create({ directory: "/path/to/workspace" })).toBeNull();
  });

  it("parses real Antigravity transcript.jsonl entries with step_index, created_at, and tool_calls arrays", () => {
    const logDir = join(appDataDir, "brain", "conv-real", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-04T06:40:55Z",
          content: "Inspect Antigravity support",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-04T06:40:56Z",
          thinking: "Planning...",
          tool_calls: [
            { name: "read_file", args: { Path: "/path/to/a.ts" } },
            { name: "run_command", args: { CommandLine: "npm test" } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-04T06:40:57Z",
          content: "Command exited with code 0.",
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const messages = readAntigravityTranscript("conv-real", { appDataDirs: [appDataDir] });
    expect(messages).toHaveLength(3);
    expect(messages[0]?.info.id).toBe("step-0");
    expect(messages[0]?.info.role).toBe("user");
    expect(messages[0]?.info.time.created).toBe(Date.parse("2026-12-04T06:40:55Z"));

    expect(messages[1]?.info.id).toBe("step-1");
    expect(messages[1]?.info.role).toBe("assistant");
    expect(messages[1]?.info.time.created).toBe(Date.parse("2026-12-04T06:40:56Z"));
    expect(messages[1]?.parts).toHaveLength(2);
    expect(messages[1]?.parts[0]).toMatchObject({ type: "tool", tool: "read_file" });
    expect(messages[1]?.parts[1]).toMatchObject({ type: "tool", tool: "run_command" });

    expect(messages[2]?.info.id).toBe("step-2");
    expect(messages[2]?.info.role).toBe("tool");
    expect(messages[2]?.parts[0]).toMatchObject({ type: "text", text: "Command exited with code 0." });
  });

  it("forwards options.env from createAntigravityRuntime to AntigravityConversationClient", () => {
    const runtime = createAntigravityRuntime({
      directory: "/path/to/workspace",
      storeRoot: stateDir,
      roles: [],
      computerUse: false,
      browseUse: false,
      stateStore: new AntigravitySessionStateStore({ stateDir }),
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
        ANTIGRAVITY_CSRF_TOKEN: "env-token",
      },
    });
    try {
      expect(runtime.sessions.client.configured).toBe(true);
      expect(runtime.sessions.client.address).toBe("127.0.0.1:9999");
      expect(runtime.sessions.client.csrfToken).toBe("env-token");
    } finally {
      runtime.close();
    }
  });

  it("tolerates an initial RUN_STATE_IDLE poll before transitioning to running", async () => {
    let pollCount = 0;
    const states = ["RUN_STATE_IDLE", "RUN_STATE_RUNNING", "RUN_STATE_IDLE"];
    const fakeFetch: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              conversation: { id: "worker-slow-start", state: { runState: "RUN_STATE_IDLE" } },
            });
          },
        };
      }
      if (url.endsWith("/GetConversation")) {
        const runState = states[Math.min(pollCount++, states.length - 1)];
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({ id: "worker-slow-start", state: { runState } });
          },
        };
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };

    const sessions = new AntigravitySessionAdapter({
      directory: "/path/to/workspace",
      roles: [],
      client: new AntigravityConversationClient({
        address: "127.0.0.1:5387",
        csrfToken: "csrf",
        fetch: fakeFetch,
      }),
      stateStore: new AntigravitySessionStateStore({ stateDir }),
      pollIntervalMs: 15,
    });

    try {
      await sessions.createWorkerConversation({
        directory: "/path/to/workspace",
        agent: "worker",
        promptText: "Run task",
      });
      await sessions.wait("worker-slow-start");
      // Did not settle prematurely on poll #1 (RUN_STATE_IDLE); waited through RUNNING -> IDLE.
      expect(pollCount).toBe(3);
      expect(sessions.executionState("worker-slow-start")).toEqual({ kind: "completed" });
    } finally {
      sessions.close();
    }
  });

  it("fails the worker on a fatal HTTP error instead of polling forever", async () => {
    const fatalFetch: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              conversation: { id: "worker-unauth", state: { runState: "RUN_STATE_RUNNING" } },
            });
          },
        };
      }
      return { ok: false, status: 401, statusText: "Unauthorized", async text() { return "bad token"; } };
    };

    const fatalSessions = new AntigravitySessionAdapter({
      directory: "/path/to/workspace",
      roles: [],
      client: new AntigravityConversationClient({
        address: "127.0.0.1:5387",
        csrfToken: "csrf",
        fetch: fatalFetch,
      }),
      stateStore: new AntigravitySessionStateStore({ stateDir }),
      pollIntervalMs: 15,
    });

    try {
      await fatalSessions.createWorkerConversation({
        directory: "/path/to/workspace",
        agent: "worker",
        promptText: "Run task",
      });
      await fatalSessions.wait("worker-unauth");
      const reading = fatalSessions.executionState("worker-unauth");
      expect(reading.kind).toBe("failed");
      expect(reading.reason).toContain("HTTP 401");
    } finally {
      fatalSessions.close();
    }
  });
});
