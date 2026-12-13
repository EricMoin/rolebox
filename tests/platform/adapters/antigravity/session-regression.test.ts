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
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AntigravityConversationClient,
  AntigravityHttpError,
  type FetchLike,
} from "../../../../src/platform/adapters/antigravity/conversation-client.ts";
import { AntigravitySessionAdapter } from "../../../../src/platform/adapters/antigravity/session.ts";
import {
  AntigravitySessionStateStore,
  AntigravityStateLockError,
} from "../../../../src/platform/adapters/antigravity/hooks/state.ts";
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
  try {
    await expect.poll(predicate, { timeout: 2000, interval: 10 }).toBe(true);
  } catch (error) {
    throw new Error(`timed out waiting for ${label}`, { cause: error });
  }
}

describe("Antigravity polling (H-4)", () => {
  it("serializes polls and never overlaps in-flight GetConversation calls", async () => {
    let active = 0;
    let maxActive = 0;
    let polls = 0;
    const firstPoll = Promise.withResolvers<void>();
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({ conversation: { id: "worker-serial", state: { runState: "RUN_STATE_RUNNING" } } });
      }
      active++;
      maxActive = Math.max(maxActive, active);
      if (polls === 0) await firstPoll.promise;
      active--;
      polls++;
      return okResponse({
        id: "worker-serial",
        state: { runState: polls >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
      });
    };
    vi.useFakeTimers();
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 5, managedRetentionMs: 15 });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "Run",
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(active).toBe(1);
      // Advancing several poll intervals while one call is in flight must not
      // schedule an overlapping GetConversation.
      await vi.advanceTimersByTimeAsync(50);
      expect(active).toBe(1);
      expect(maxActive).toBe(1);
      expect(polls).toBe(0);

      firstPoll.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5);
      await sessions.wait("worker-serial");
      expect(maxActive).toBe(1);
      expect(sessions.executionState("worker-serial")).toEqual({ kind: "completed" });
    } finally {
      vi.useRealTimers();
      sessions.close();
    }
  });

  it("evicts settled workers after the managed retention window", async () => {
    let polls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({ conversation: { id: "worker-retention", state: { runState: "RUN_STATE_RUNNING" } } });
      }
      return okResponse({
        id: "worker-retention",
        state: { runState: polls++ >= 1 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" },
      });
    };
    vi.useFakeTimers();
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 5, managedRetentionMs: 15 });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "Run",
      });
      const waiting = sessions.wait("worker-retention");
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(5);
      await waiting;
      expect(sessions.executionState("worker-retention")).toEqual({ kind: "completed" });

      await vi.advanceTimersByTimeAsync(15);
      expect(sessions.executionState("worker-retention").kind).toBe("unknown");
    } finally {
      vi.useRealTimers();
      sessions.close();
    }
  });

  it("requires a grace window of IDLE polls before settling when RUNNING was never observed", async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({ conversation: { id: "worker-idle", state: { runState: "RUN_STATE_IDLE" } } });
      }
      return okResponse({ id: "worker-idle", state: { runState: "RUN_STATE_IDLE" } });
    };
    vi.useFakeTimers();
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 40 });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "Run",
      });
      // Two quick IDLE polls must not settle prematurely.
      await vi.advanceTimersByTimeAsync(80);
      expect(sessions.executionState("worker-idle")).toEqual({ kind: "running" });
      await vi.advanceTimersByTimeAsync(40);
      expect(sessions.executionState("worker-idle")).toEqual({ kind: "running" });
      const waiting = sessions.wait("worker-idle");
      await vi.advanceTimersByTimeAsync(80);
      await waiting;
      expect(sessions.executionState("worker-idle")).toEqual({ kind: "completed" });
    } finally {
      vi.useRealTimers();
      sessions.close();
    }
  });
});

describe("Antigravity unknown run state polling bounds", () => {
  it("fails a managed worker after bounded missing or unknown runState polls", async () => {
    for (const [index, runState] of [undefined, "RUN_STATE_FUTURE"].entries()) {
      vi.useFakeTimers();
      const id = `worker-unknown-${index}`;
      let polls = 0;
      const fetchImpl: FetchLike = async (url) => {
        if (url.endsWith("/CreateConversation")) {
          return okResponse({ conversation: { id, state: { runState: "RUN_STATE_RUNNING" } } });
        }
        if (url.endsWith("/GetConversation")) {
          polls++;
          return okResponse({ id, state: runState === undefined ? {} : { runState } });
        }
        return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
      };
      const sessions = makeAdapter(fetchImpl, {
        pollIntervalMs: 5,
        maxConsecutivePollErrors: 3,
      });
      try {
        await sessions.createWorkerConversation({
          directory: "/workspace",
          agent: "worker",
          promptText: "Run",
        });
        const waiting = sessions.wait(id);
        // Three 5ms poll intervals: the threshold is reached on the third poll.
        await vi.advanceTimersByTimeAsync(10);
        expect(polls).toBe(2);
        expect(sessions.executionState(id).kind).toBe("running");
        await vi.advanceTimersByTimeAsync(5);
        await waiting;
        const reading = sessions.executionState(id);
        expect(reading.kind).toBe("failed");
        expect(reading.reason).toContain("unknown run state");
        expect(polls).toBe(3);
      } finally {
        sessions.close();
        vi.useRealTimers();
      }
    }
  });
});

describe("Antigravity worker conversation cleanup", () => {
  it("discards an unbound worker conversation and clears token/confirmation state", async () => {
    const calls: string[] = [];
    let createdPrompt = "";
    const fetchImpl: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith("/CreateConversation")) {
        const promptItems = Array.isArray(body.prompt) ? body.prompt : [];
        createdPrompt = typeof promptItems[0]?.text === "string" ? promptItems[0].text : "";
        return okResponse({
          conversation: { id: "worker-discard", state: { runState: "RUN_STATE_RUNNING" } },
        });
      }
      if (url.endsWith("/DeleteConversation")) {
        calls.push("delete");
        return okResponse({});
      }
      if (url.endsWith("/GetConversation")) {
        return okResponse({ id: "worker-discard", state: { runState: "RUN_STATE_RUNNING" } });
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };
    const stateStore = new AntigravitySessionStateStore({ stateDir });
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000, stateStore });
    try {
      await sessions.createWorkerConversation({
        directory: "/workspace",
        agent: "worker",
        promptText: "do work",
        workerGraph: {
          graphId: "g-discard",
          nodeId: "n1",
          attemptId: "n1#1",
          effectId: "dispatch:n1#1",
        },
      });
      const marker = /rolebox-worker-launch:([a-f0-9-]+)/i.exec(createdPrompt)?.[1];
      expect(marker).toBeTruthy();
      expect(stateStore.inspectWorkerLaunch(marker!).kind).toBe("pending");
      expect(stateStore.readConfirmedWorker("g-discard", "n1#1")).not.toBeNull();

      await sessions.discardWorkerConversation("worker-discard", "binding refused");
      expect(calls).toContain("delete");
      expect(stateStore.inspectWorkerLaunch(marker!).kind).toBe("absent");
      expect(stateStore.readConfirmedWorker("g-discard", "n1#1")).toBeNull();
      expect(stateStore.read("worker-discard")).toMatchObject({
        isWorker: true,
        activeRoleId: null,
        injectedRoleId: null,
        launchRejectedReason: "binding refused",
      });
      expect(sessions.executionState("worker-discard").kind).toBe("unknown");
      expect(readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"))).toEqual([]);
    } finally {
      sessions.close();
    }
  });

  it("cleans up the remote conversation and launch token when post-create persistence fails", async () => {
    const calls: string[] = [];
    const conversationId = "worker-state-fail";
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/CreateConversation")) {
        return okResponse({
          conversation: { id: conversationId, state: { runState: "RUN_STATE_RUNNING" } },
        });
      }
      if (url.endsWith("/DeleteConversation")) {
        calls.push("delete");
        return okResponse({});
      }
      return { ok: false, status: 404, statusText: "Not Found", async text() { return ""; } };
    };
    const stateStore = new AntigravitySessionStateStore({ stateDir, lockWaitMs: 25 });
    const lock = join(
      stateDir,
      `${createHash("sha256").update(conversationId).digest("hex")}.json.lock`,
    );
    writeFileSync(lock, "other-owner\n", { mode: 0o600 });
    const sessions = makeAdapter(fetchImpl, { pollIntervalMs: 10_000, stateStore });
    try {
      await expect(
        sessions.createWorkerConversation({
          directory: "/workspace",
          agent: "worker",
          promptText: "do work",
        }),
      ).rejects.toBeInstanceOf(AntigravityStateLockError);
      expect(calls).toContain("delete");
      expect(readdirSync(stateDir).filter((name) => name.startsWith("worker-launch-"))).toEqual([]);
      expect(sessions.executionState(conversationId).kind).toBe("unknown");
    } finally {
      sessions.close();
    }
  });
});

describe("AntigravityConversationClient response validation", () => {
  it("validates timeoutMs and treats malformed JSON response shapes as null", async () => {
    expect(
      () =>
        new AntigravityConversationClient({
          address: "127.0.0.1:5387",
          csrfToken: "csrf",
          fetch: async () => okResponse(null),
          timeoutMs: 0,
        }),
    ).toThrow(/positive finite/);

    const client = makeClient(async () => okResponse(null));
    expect(await client.getConversation("conv-null")).toBeNull();
    expect(await client.updateConversation("conv-null", { title: "x" })).toBeNull();
    expect(await client.listConversations()).toEqual({ conversations: [] });
    await expect(client.createConversation()).rejects.toThrow(/returned no conversation ID/);
  });
});

async function createLateWorker(): Promise<{
  readonly sessions: AntigravitySessionAdapter;
  readonly stateStore: AntigravitySessionStateStore;
  readonly worker: { readonly id: string };
  readonly createdPrompt: string;
}> {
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
    return { sessions, stateStore, worker, createdPrompt };
  } catch (error) {
    sessions.close();
    throw error;
  }
}

describe("Antigravity worker launch token lifetime (AP-03)", () => {
  it("keeps the launch token pending and records the confirmed worker after createWorkerConversation resolves", async () => {
    const { sessions, stateStore, worker, createdPrompt } = await createLateWorker();
    try {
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
    } finally {
      sessions.close();
    }
  });

  it("binds a late SessionStart to the confirmed worker and allows its graph hook calls", async () => {
    const { sessions, stateStore, createdPrompt } = await createLateWorker();
    try {
      const marker = /rolebox-worker-launch:([a-f0-9-]+)/i.exec(createdPrompt)?.[1];
      expect(marker).toBeTruthy();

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
