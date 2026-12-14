import { describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import {
  createDispatchCancelTool,
  createDispatchOutputTool,
  createDispatchTool,
} from "../../src/dispatch/tools.ts";
import {
  createTaskExportTool,
  createTaskGraphTool,
  createTaskRetryTool,
} from "../../src/dispatch/query/task-tools.ts";
import { createContextAssembleTool } from "../../src/dispatch/query/context-assemble.ts";
import type { CanonicalToolContext } from "../../src/platform/ports/tool-factory.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { createMockClient, makeMessage, makeSessionInfo, parentContext } from "./helpers.ts";
import { writeResultSidecar } from "../../src/dispatch/completion/result-extractor.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";

const harness = useDispatchTestHarness({
  onCleanup: () => {
    vi.restoreAllMocks();
  },
});

function tempDir(prefix: string): string {
  return harness.tempStoreDir(prefix);
}

function makeManager(client: ISessionClient, dir: string, config: Record<string, unknown> = {}): DispatchManager {
  const manager = harness.trackManager(
    new DispatchManager(client, { taskTtlMs: 60_000, ...config } as never),
  );
  manager.setStoreDirectory(dir);
  return manager;
}

function makeContext(dir: string, sessionID: string, agent = "parent-agent"): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m",
    agent,
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("P2-6/P2-7 dispatch tool error boundaries", () => {
  it("returns tool-readable text when background reopen throws", async () => {
    const dir = tempDir("p2a-tool-bg-");
    const manager = makeManager(createMockClient(), dir);
    const tool = createDispatchTool(
      manager,
      new Map([["helper", { parentFullId: "parent-agent" }]]),
    );
    const text = String(await tool.execute(
      {
        subagent: "helper",
        prompt: "continue",
        run_in_background: true,
        session_id: "bg_missing",
      } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(text).toContain("Background dispatch failed");
    expect(text).toContain("not found");
  });

  it("uses safe error text for non-Error sync throws", async () => {
    const dir = tempDir("p2a-tool-sync-");
    const manager = makeManager(createMockClient(), dir);
    manager.executeSync = (() => Promise.reject("plain failure string")) as never;
    const tool = createDispatchTool(
      manager,
      new Map([["helper", { parentFullId: "parent-agent" }]]),
    );
    const text = String(await tool.execute(
      { subagent: "helper", prompt: "work", run_in_background: false } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(text).toContain("Sync dispatch failed");
    expect(text).toContain("plain failure string");
    expect(text).not.toContain("undefined");
  });

  it("renders fetch_error results instead of an empty success body", async () => {
    const dir = tempDir("p2a-tool-fetch-error-");
    const manager = makeManager(createMockClient(), dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true, description: "fetch failed task" },
      parentContext({ sessionID: "parent-session" }),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    task.result = {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: "timeout",
      materializedAt: Date.now(),
    };
    const tool = createDispatchOutputTool(manager);
    const text = String(await tool.execute(
      { task_id: task.id, max_chars: 100, offset: 0 } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(text).toContain("Task Result Error");
    expect(text).toContain("timeout");
    expect(text).not.toContain("[result 0/0 chars]");
  });
});

describe("P2-22 task_export path confinement and atomic writes", () => {
  async function createCompletedTask(client = createMockClient({
    sessionMessages: () => Promise.resolve([makeMessage("assistant", "exported body")]),
  })) {
    const dir = tempDir("p2a-export-");
    const manager = makeManager(client, dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-session" }),
    );
    await manager.handleTaskCompleted(task.id);
    return { dir, manager, task };
  }

  it("rejects traversal and writes valid paths without fixed tmp files", async () => {
    const { dir, manager, task } = await createCompletedTask();
    const tool = createTaskExportTool(manager, dir);
    const ctx = makeContext(dir, "parent-session");
    const traversal = String(await tool.execute(
      { task_id: task.id, export_path: "../escape.md" } as never,
      ctx,
    ));
    expect(traversal).toContain("Error");
    expect(traversal).toContain("outside the workspace root");
    expect(existsSync(join(dir, "..", "escape.md"))).toBe(false);

    const ok = String(await tool.execute(
      { task_id: task.id, export_path: "exports/task.md" } as never,
      ctx,
    ));
    expect(ok).toContain("Exported task");
    const written = join(dir, "exports", "task.md");
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written, "utf-8")).toContain("exported body");
    expect(readdirSync(join(dir, "exports")).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const dotname = String(await tool.execute(
      { task_id: task.id, export_path: "..notes.md" } as never,
      ctx,
    ));
    expect(dotname).toContain("Exported task");
    expect(existsSync(join(dir, "..notes.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("rejects an in-workspace symlink that escapes the root", async () => {
    const { dir, manager, task } = await createCompletedTask();
    const outside = tempDir("p2a-export-outside-");
    symlinkSync(outside, join(dir, "outlink"), "dir");
    const tool = createTaskExportTool(manager, dir);
    const result = String(await tool.execute(
      { task_id: task.id, export_path: "outlink/escape.md" } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(result).toContain("outside the workspace root through a symlink");
    expect(existsSync(join(outside, "escape.md"))).toBe(false);
  });
});

describe("P2-20 task_retry budget rollback and status alignment", () => {
  it("rolls back reset_budget without discarding sibling usage and refuses cancelled tasks", async () => {
    const dir = tempDir("p2a-retry-");
    let nextSession = 0;
    const client = createMockClient({
      sessionCreate: () => Promise.resolve(makeSessionInfo({ id: `ses_retry_${++nextSession}` })),
      sessionMessages: () => Promise.resolve([]),
    });
    const manager = makeManager(client, dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-session" }),
    );
    await manager.handleTaskCompleted(task.id);
    const sibling = await manager.launch(
      { subagent: "helper", prompt: "sibling work", run_in_background: true },
      parentContext({ sessionID: task.parentSessionId }),
    );
    const tracker = manager.getBudgetTracker();
    tracker.recordUsage(task.sessionId, task.parentSessionId, { input: 100, output: 20 }, 0.125);

    (client.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      tracker.recordUsage(sibling.sessionId, task.parentSessionId, { input: 40, output: 3 }, 0.25);
      throw new Error("spawn failed");
    });
    const tool = createTaskRetryTool(manager);
    const failed = String(await tool.execute(
      { task_id: task.id, reset_budget: true } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(failed).toContain("Retry failed");
    expect(failed).toContain("spawn failed");
    expect(tracker.getSessionUsage(task.sessionId)).toEqual({ inputTokens: 100, outputTokens: 20, cost: 0.125 });
    expect(tracker.getSessionUsage(sibling.sessionId)).toEqual({ inputTokens: 40, outputTokens: 3, cost: 0.25 });
    expect(tracker.getRequestUsage(task.parentSessionId)).toEqual({ inputTokens: 140, outputTokens: 23, cost: 0.375 });

    // Align retry states with reopen: cancelled is not advertised as retryable.
    const task2 = await manager.launch(
      { subagent: "helper", prompt: "work2", run_in_background: true },
      parentContext({ sessionID: "parent-session" }),
    );
    await manager.cancelTask(task2.id);
    const refused = String(await tool.execute(
      { task_id: task2.id, reset_budget: true } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(refused).toContain("cannot be retried from status 'cancelled'");
  });
});

describe("P2-21 task_graph depth expansion", () => {
  it("depth=1 shows direct children and depth=2 expands grandchildren", async () => {
    const dir = tempDir("p2a-graph-depth-");
    let nextSession = 0;
    const client = createMockClient({
      sessionCreate: () => Promise.resolve(makeSessionInfo({ id: `ses_level_${++nextSession}` })),
    });
    const manager = makeManager(client, dir);
    const root = await manager.launch(
      { subagent: "helper", prompt: "root", run_in_background: true },
      parentContext({ sessionID: "root-parent" }),
    );
    expect(root.status).toBe("running");
    const child = await manager.launch(
      { subagent: "helper", prompt: "child", run_in_background: true },
      parentContext({ sessionID: root.sessionId, agent: "helper" }),
    );
    const grandchild = await manager.launch(
      { subagent: "helper", prompt: "grandchild", run_in_background: true },
      parentContext({ sessionID: child.sessionId, agent: "helper" }),
    );
    // The tool operates on tasks dispatched by the calling session (root-parent).
    const tool = createTaskGraphTool(manager);
    const depth1 = String(await tool.execute(
      { depth: 1, include_status: true } as never,
      makeContext(dir, "root-parent"),
    ));
    expect(depth1).toContain(child.id);
    expect(depth1).not.toContain(grandchild.id);
    const depth2 = String(await tool.execute(
      { depth: 2, include_status: true } as never,
      makeContext(dir, "root-parent"),
    ));
    expect(depth2).toContain(grandchild.id);
  });
});

describe("P2-23 context_assemble failure visibility", () => {
  it("reports all-source failures instead of pretending there were no matches", async () => {
    const dir = tempDir("p2a-context-fail-");
    const dispatchManager = {
      getAllTasks: () => { throw new Error("task db down"); },
    } as any;
    const sessionClient = {
      list: () => Promise.reject(new Error("session db down")),
      messages: () => Promise.reject(new Error("session db down")),
    } as unknown as ISessionClient;
    const tool = createContextAssembleTool({
      dispatchManager,
      sessionClient,
      resolvedRoles: [],
      directory: dir,
    });
    const text = String(await tool.execute(
      {
        topic: "anything",
        max_tokens: 1000,
        sources: ["task", "session"],
      } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(text).toContain("Context assembly failed");
    expect(text).toContain("task db down");
    expect(text).toContain("session db down");
    expect(text).not.toContain("No matches found");
  });
});

describe("P2-5 dispatch_cancel status messages", () => {
  it("distinguishes already-terminal tasks from missing tasks", async () => {
    const dir = tempDir("p2a-cancel-status-");
    const manager = makeManager(createMockClient(), dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-session" }),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    const tool = createDispatchCancelTool(manager);
    const text = String(await tool.execute(
      { task_id: task.id } as never,
      makeContext(dir, "parent-session"),
    ));
    expect(text).toContain("already completed");
    expect(text).not.toContain("not found");
  });
});

describe("dispatch_output default window", () => {
  it("applies the default 16000-character window when max_chars is omitted", async () => {
    const dir = tempDir("p2a-tool-default-cap-");
    const manager = makeManager(createMockClient(), dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-session" }),
    );
    const longText = "x".repeat(16_050);
    (manager as any).transition(task.id, ["running"], "completed");
    task.result = {
      sidecarPath: writeResultSidecar(task.id, longText, dir),
      totalChars: longText.length,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const tool = createDispatchOutputTool(manager);
    const text = String(await tool.execute(
      { task_id: task.id } as never,
      makeContext(dir, "parent-session"),
    ));

    expect(text).toContain("[result 16000/16050 chars]");
    expect(text).toContain("(truncated)");
    expect(text).toContain("next_offset=16000");
    expect(text).not.toContain("x".repeat(16_001));
  });
});

