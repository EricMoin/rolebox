/**
 * Antigravity session regressions:
 *   - H-4: serialized polling, late-response discard, idle grace, managed
 *     worker retention eviction and close cleanup.
 *   - M-14: paginated ListConversations with cursor replay guard, local
 *     parentID fallback for create/createWorkerConversation, transcript
 *     discovery derived from ANTIGRAVITY_CONFIG_DIR.
 *   - H-1: tail-window transcript limits.
 *   - M-13: structured HTTP errors and logged read degradation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AntigravityConversationClient,
  AntigravityHttpError,
  type FetchLike,
} from "../../../../src/platform/adapters/antigravity/conversation-client.ts";
import { AntigravitySessionAdapter } from "../../../../src/platform/adapters/antigravity/session.ts";
import { AntigravitySessionStateStore } from "../../../../src/platform/adapters/antigravity/hooks/state.ts";
import { handleAntigravityHook } from "../../../../src/platform/adapters/antigravity/hooks/handler.ts";
import { readAntigravityTranscript } from "../../../../src/platform/adapters/antigravity/transcript.ts";

let stateDir: string;
let appDataDir: string;
const originalAgyConfig = process.env.ANTIGRAVITY_CONFIG_DIR;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "rolebox-agy-reg-state-"));
  appDataDir = mkdtempSync(join(tmpdir(), "rolebox-agy-reg-appdata-"));
});
afterEach(() => {
  if (originalAgyConfig === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
  else process.env.ANTIGRAVITY_CONFIG_DIR = originalAgyConfig;
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(appDataDir, { recursive: true, force: true });
});

function okResponse(value: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    async text() { return JSON.stringify(value); },
  };
}

function makeClient(fetchImpl: FetchLike): AntigravityConversationClient {
  return new AntigravityConversationClient({
    address: "127.0.0.1:5387",
    csrfToken: "test-csrf",
    fetch: fetchImpl,
  });
}

function makeAdapter(fetchImpl: FetchLike, options: Record<string, unknown> = {}) {
  return new AntigravitySessionAdapter({
    directory: "/workspace",
    roles: [],
    client: makeClient(fetchImpl),
    stateStore: new AntigravitySessionStateStore({ stateDir }),
    appDataDirs: [appDataDir],
    ...options,
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("Antigravity polling (H-4)", () => {
  it("serializes polls, never overlaps in-flight GetConversation calls, and evicts settled workers after retention", async () => {
    let active = 0;
    let maxActive = 0;
    let polls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({ conversation: { id: "worker-serial", state: { runState: "RUN_STATE_RUNNING" } } });
      }
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      polls++;
      return okResponse({
        id: "worker-serial",
        state: { runState: polls >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
      });
    };
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 5, managedRetentionMs: 15 });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "Run",
      });
      await sessions.wait("worker-serial");
      expect(maxActive).toBe(1);
      expect(sessions.executionState("worker-serial")).toEqual({ kind: "completed" });

      await waitFor(
        () => sessions.executionState("worker-serial").kind === "unknown",
        "managed worker eviction",
      );
    } finally {
      sessions.close();
    }
    expect((sessions as any).managed.size).toBe(0);
  });

  it("requires a grace window of IDLE polls before settling when RUNNING was never observed", async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({ conversation: { id: "worker-idle", state: { runState: "RUN_STATE_IDLE" } } });
      }
      return okResponse({ id: "worker-idle", state: { runState: "RUN_STATE_IDLE" } });
    };
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 40 });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "Run",
      });
      // Two quick IDLE polls (~80-100ms) must not settle prematurely.
      await new Promise((resolve) => setTimeout(resolve, 110));
      expect(sessions.executionState("worker-idle")).toEqual({ kind: "running" });
      const completed = await Promise.race([
        sessions.wait("worker-idle").then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      expect(completed).toBe(true);
      expect(sessions.executionState("worker-idle")).toEqual({ kind: "completed" });
    } finally {
      sessions.close();
    }
  });
});

describe("Antigravity worker launch token lifetime (AP-03)", () => {
  it("accepts a late SessionStart after createWorkerConversation resolves and binds the confirmed worker", async () => {
    let createdPrompt = "";
    const fetchImpl: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/CreateConversation")) {
        const promptItems = Array.isArray(body.prompt) ? body.prompt : [];
        createdPrompt = typeof promptItems[0]?.text === "string" ? promptItems[0].text : "";
        return okResponse({
          conversation: { id: "worker-late", state: { runState: "RUN_STATE_RUNNING" } },
        });
      }
      if (url.endsWith("/GetConversation")) {
        return okResponse({ id: "worker-late", state: { runState: "RUN_STATE_RUNNING" } });
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000, stateStore });
    try {
      const worker = await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "do the work",
        workerGraph: {
          graphId: "graph-1",
          nodeId: "node-1",
          attemptId: "attempt-1",
          effectId: "effect-1",
        },
      });
      const marker = /rolebox-worker-launch:([a-f0-9-]+)/i.exec(createdPrompt)?.[1];
      expect(marker).toBeTruthy();
      // The token must survive after CreateConversation resolves, waiting for
      // the child SessionStart hook (or TTL expiry) to consume it.
      expect(stateStore.inspectWorkerLaunch(marker!).kind).toBe("pending");
      // The confirmed conversation id is recorded for restart reconciliation.
      expect(stateStore.readConfirmedWorker("graph-1", "attempt-1")).toMatchObject({
        graphId: "graph-1",
        nodeId: "node-1",
        attemptId: "attempt-1",
        effectId: "effect-1",
        conversationId: worker.id,
        workspaceDir: "/workspace",
      });

      // The child's SessionStart hook arrives after createWorkerConversation resolved.
      const sessionStart = await handleAntigravityHook(
        {
          hookEventName: "SessionStart",
          conversationId: "worker-late",
          cwd: "/workspace",
          lastUserInput: createdPrompt,
        },
        { stateStore, loadRoles: async () => [] },
      );
      expect(sessionStart).toEqual({});
      const lateState = stateStore.read("worker-late");
      expect(lateState).toMatchObject({
        isWorker: true,
        activeRoleId: "worker",
        injectedRoleId: "worker",
      });
      expect(lateState?.launchRejectedReason).toBeUndefined();
      expect(stateStore.inspectWorkerLaunch(marker!).kind).toBe("absent");

      const preInvocation = await handleAntigravityHook(
        {
          hookEventName: "PreInvocation",
          conversationId: "worker-late",
          cwd: "/workspace",
        },
        { stateStore, loadRoles: async () => [] },
      );
      expect(preInvocation).toEqual({});

      const preToolUse = await handleAntigravityHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "worker-late",
          cwd: "/workspace",
          toolCall: { name: "graph_submit_outcome", args: {} },
        },
        { stateStore, loadRoles: async () => [] },
      );
      expect(preToolUse).toEqual({ decision: "allow" });
    } finally {
      sessions.close();
    }
  });

  it("clears the launch token if the adapter closes while CreateConversation is in flight", async () => {
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        await gate;
        return okResponse({
          conversation: { id: "worker-closed", state: { runState: "RUN_STATE_RUNNING" } },
        });
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000, stateStore });
    try {
      const pending = sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "do the work",
      });
      await waitFor(
        () => readdirSync(stateDir).some((name) => name.startsWith("worker-launch-")),
        "launch token registration",
      );
      sessions.close();
      releaseCreate();
      await expect(pending).rejects.toThrow(/closed while creating worker conversation/);
      expect(readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"))).toEqual([]);
    } finally {
      sessions.close();
    }
  });

  it("clears the launch token when CreateConversation fails", async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return { ok: false, status: 500, statusText: "Internal Server Error", async text() { return "boom"; } };
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000, stateStore });
    try {
      await expect(
        sessions.createWorkerConversation({
          directory: "/workspace",
          agent: "worker",
          promptText: "do the work",
        }),
      ).rejects.toThrow();
      const launchFiles = readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"));
      expect(launchFiles).toEqual([]);
    } finally {
      sessions.close();
    }
  });
});

describe("Antigravity pagination and parentID (M-14)", () => {
  it("follows nextPageToken across pages and guards against a repeated token", async () => {
    const pages: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (!url.endsWith("/ListConversations")) return okResponse({});
      const body = JSON.parse(init?.body ?? "{}") as { pageToken?: string };
      pages.push(body.pageToken);
      if (body.pageToken === undefined) {
        return okResponse({
          conversations: [{ id: "c1", annotations: { title: "One" } }],
          nextPageToken: "page-2",
        });
      }
      if (body.pageToken === "page-2") {
        return okResponse({
          conversations: [{ id: "c2", annotations: { title: "Two" } }],
          nextPageToken: "page-2", // replay: guard must stop after c2
        });
      }
      return okResponse({ conversations: [] });
    };
    const sessions = makeAdapter(fetchImpl);
    const list = await sessions.list();
    expect(list.map((item) => item.id)).toEqual(["c1", "c2"]);
    expect(pages).toEqual([undefined, "page-2"]);
    sessions.close();
  });

  it("exposes accepted parentID locally for create and createWorkerConversation children()", async () => {
    let created = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({
          conversation: { id: `child-${++created}`, state: { runState: "RUN_STATE_RUNNING" } },
        });
      }
      if (url.endsWith("/ListConversations")) {
        return okResponse({ conversations: [] });
      }
      return okResponse({ id: "parent", state: { runState: "RUN_STATE_IDLE" } });
    };
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000 });
    try {
      const direct = await sessions.create({ directory: "/workspace", parentID: "parent" });
      expect(direct?.parentID).toBe("parent");
      const worker = await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        parentID: "parent",
        promptText: "go",
      });
      expect(worker.parentID).toBe("parent");
      const children = await sessions.children("parent");
      expect(children.map((item) => item.id).sort()).toEqual(["child-1", "child-2"]);
    } finally {
      sessions.close();
    }
  });
});

describe("Antigravity transcript paths and limits (M-14/H-1)", () => {
  function writeTranscript(conversationId: string, count: number): void {
    const dir = join(appDataDir, "brain", conversationId, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const lines = Array.from({ length: count }, (_, i) =>
      JSON.stringify({ id: `m${i + 1}`, role: i % 2 === 0 ? "user" : "assistant", text: `message ${i + 1}` }),
    );
    writeFileSync(join(dir, "transcript.jsonl"), lines.join("\n") + "\n", "utf-8");
  }

  it("returns the tail window for positive limits and all messages for non-positive limits", () => {
    writeTranscript("conv-limit", 3);
    const tail = readAntigravityTranscript("conv-limit", { appDataDirs: [appDataDir], limit: 2 });
    expect(tail.map((m) => m.info.id)).toEqual(["m2", "m3"]);
    const all = readAntigravityTranscript("conv-limit", { appDataDirs: [appDataDir], limit: 0 });
    expect(all.map((m) => m.info.id)).toEqual(["m1", "m2", "m3"]);
  });

  it("derives product app-data directories from a custom ANTIGRAVITY_CONFIG_DIR", () => {
    const root = join(appDataDir, "custom-gemini");
    process.env.ANTIGRAVITY_CONFIG_DIR = join(root, "config");
    const transcriptDir = join(root, "antigravity", "brain", "conv-env", ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(transcriptDir, "transcript.jsonl"),
      JSON.stringify({ id: "m1", role: "user", text: "env transcript" }) + "\n",
      "utf-8",
    );
    const messages = readAntigravityTranscript("conv-env");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.info.id).toBe("m1");
  });
});

describe("Antigravity failure reporting (M-13)", () => {
  it("throws a structured AntigravityHttpError carrying the HTTP status", async () => {
    const fetchImpl: FetchLike = async () => ({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      async text() { return "denied"; },
    });
    const client = makeClient(fetchImpl);
    const error = await client.getConversation("conv").then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(AntigravityHttpError);
    expect((error as AntigravityHttpError).status).toBe(403);
  });

  it("logs read failures with their reason instead of silently returning null", async () => {
    const debug = vi.fn();
    const logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const fetchImpl: FetchLike = async () => ({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      async text() { return "boom"; },
    });
    const sessions = makeAdapter(fetchImpl, { logger });
    sessions.close();
    expect(await sessions.get("conv-fail")).toBeNull();
    expect(debug).toHaveBeenCalledWith(
      "Antigravity session get failed",
      expect.objectContaining({ id: "conv-fail", error: expect.stringContaining("HTTP 500") }),
    );
  });
});
