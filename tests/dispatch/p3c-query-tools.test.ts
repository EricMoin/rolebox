import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { createDispatchStatusTool } from "../../src/dispatch/query/task-status.ts";
import {
  createTaskBudgetTool,
  createTaskChronologyTool,
  createTaskExportTool,
  createTaskSearchTool,
} from "../../src/dispatch/query/task-tools.ts";
import {
  SESSION_SEARCH_TIMEOUT_MS,
  createContextAssembleTool,
} from "../../src/dispatch/query/context-assemble.ts";
import { writeResultSidecar } from "../../src/dispatch/completion/result-extractor.ts";
import type { CanonicalToolContext } from "../../src/platform/ports/tool-factory.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, makeMessage, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "p3c-tools-" });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeManager(
  client: ISessionClient = createMockClient(),
  config: Record<string, unknown> = {},
): { manager: DispatchManager; dir: string; context: CanonicalToolContext } {
  const manager = harness.newManager(client, { taskTtlMs: 60_000, ...config } as never);
  const dir = harness.storeDirs[harness.storeDirs.length - 1]!;
  const context: CanonicalToolContext = {
    sessionID: "parent-session-1",
    messageID: "m",
    agent: "parent-agent",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
  return { manager, dir, context };
}

function countUnescapedPipes(line: string): number {
  return line.replace(/\\\|/g, "").split("|").length - 1;
}

describe("P3-34 dispatch_status markdown escaping and status hints", () => {
  it("escapes pipes and newlines in summary table cells", async () => {
    const { manager, context } = makeManager();
    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "work",
        run_in_background: true,
        description: "bad | cell\nsecond line",
      },
      parentContext(),
    );
    const tool = createDispatchStatusTool(manager);
    const summary = String(await tool.execute({} as never, context));
    const lines = summary.split("\n");
    const header = lines.find((l) => l.startsWith("| Glyph |"));
    const row = lines.find((l) => l.includes(task.id.slice(0, 16)));
    expect(header).toBeDefined();
    expect(row).toBeDefined();
    expect(row).toContain("bad \\| cell<br>second line");
    expect(countUnescapedPipes(row!)).toBe(countUnescapedPipes(header!));
  });

  it("distinguishes failed terminal tasks and awaiting approval from active work", async () => {
    const { manager, context } = makeManager();
    const status = createDispatchStatusTool(manager);

    const failed = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    (manager as any).handleTaskError(failed.id, "provider exploded");
    const failedDetail = String(
      await status.execute({ task_id: failed.id } as never, context),
    );
    expect(failedDetail).toContain("ended with status `error`");
    expect(failedDetail).not.toContain("completing/harvesting in progress");

    const awaiting = await manager.launch(
      { subagent: "helper", prompt: "work 2", run_in_background: true },
      parentContext(),
    );
    (manager as any).transition(awaiting.id, ["running"], "awaiting_approval");
    const awaitingDetail = String(
      await status.execute({ task_id: awaiting.id } as never, context),
    );
    expect(awaitingDetail).toContain("awaiting approval");
    expect(awaitingDetail).toContain("approve_task");
    expect(awaitingDetail).not.toContain("Task is still in progress");
  });
});

describe("P3-36 task_search and task_chronology date validation and UTC buckets", () => {
  it("rejects invalid dates instead of silently ignoring the filter", async () => {
    const { manager, dir, context } = makeManager();
    await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const search = createTaskSearchTool(manager, dir);
    const badFrom = String(await search.execute(
      { query: "work", from_date: "not-a-date", limit: 20, include_result: false } as never,
      context,
    ));
    expect(badFrom).toContain("Invalid from_date");
    const badTo = String(await search.execute(
      { query: "work", to_date: "also-bad", limit: 20, include_result: false } as never,
      context,
    ));
    expect(badTo).toContain("Invalid to_date");

    const chronology = createTaskChronologyTool(manager);
    const badChronology = String(await chronology.execute(
      { group_by: "hour", from_date: "nope" } as never,
      context,
    ));
    expect(badChronology).toContain("Invalid from_date");
  });

  it("buckets chronology in UTC consistently with UTC display", async () => {
    const { manager, context } = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    task.startedAt = new Date("2026-01-02T23:30:00.000Z");
    const chronology = createTaskChronologyTool(manager);

    const byHour = String(await chronology.execute({ group_by: "hour" } as never, context));
    expect(byHour).toContain("2026-01-02T23:00Z");
    const byDay = String(await chronology.execute({ group_by: "day" } as never, context));
    expect(byDay).toContain("2026-01-02");
  });
});

describe("P3-37 task_budget shared limit validation and session limits", () => {
  it("treats invalid limits as unlimited and shows per-session limits", async () => {
    const { manager, context } = makeManager(createMockClient(), {
      maxInputTokensPerRequest: 0,
      maxOutputTokensPerRequest: Number.NaN,
      maxCostPerRequest: -1,
      maxInputTokensPerSession: 50,
      maxCostPerSession: 0.5,
    });
    manager.getBudgetTracker().recordUsage("s", context.sessionID, { input: 7, output: 3 }, 0.01);
    const tool = createTaskBudgetTool(manager);
    const text = String(await tool.execute({} as never, context));
    expect(text).toContain("| Input Tokens | 7 | unlimited | — | — |");
    expect(text).toContain("| Output Tokens | 3 | unlimited | — | — |");
    expect(text).toContain("Per-session Limits");
    expect(text).toContain("| Input Tokens | 50 |");
    expect(text).toContain("| Cost (USD) | 0.5 |");
  });
});

describe("P3-38 task_search escaping and result preview fallback", () => {
  it("escapes table cells and previews results with escaped newlines/pipes", async () => {
    const { manager, dir, context } = makeManager();
    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "work",
        run_in_background: true,
        description: "desc | with pipe",
      },
      parentContext(),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    writeResultSidecar(task.id, "preview | line\nsecond", dir);

    const search = createTaskSearchTool(manager, dir);
    const text = String(await search.execute(
      { query: "work", limit: 20, include_result: true } as never,
      context,
    ));
    expect(text).toContain("desc \\| with pipe");
    expect(text).toContain("preview \\| line<br>second");
    const tableLines = text.split("\n").filter((line) => line.startsWith("|"));
    for (const line of tableLines) {
      expect(line.endsWith("|")).toBe(true);
    }
  });

  it("falls back to the workspace sidecar when the recorded path is unreadable", async () => {
    const { manager, dir, context } = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    // Recorded path is a directory (EISDIR); derived workspace sidecar exists.
    task.result = {
      sidecarPath: join(dir, ".rolebox", "state", "results"),
      totalChars: 10,
      hadFence: false,
      materializedAt: Date.now(),
    };
    writeResultSidecar(task.id, "recovered preview", dir);
    const search = createTaskSearchTool(manager, dir);
    const text = String(await search.execute(
      { query: "work", limit: 20, include_result: true } as never,
      context,
    ));
    expect(text).toContain("recovered preview");
    expect(text).not.toContain("(error reading result)");
  });
});

describe("P3-39 task_export metadata for cleaned-up and active tasks", () => {
  it("uses unknown/null metadata when the task record was cleaned up", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "exported body")]),
    });
    const { manager, dir, context } = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);
    manager.cleanupTask(task.id);
    expect(manager.getTask(task.id)).toBeUndefined();

    const tool = createTaskExportTool(manager, dir);
    const jsonOut = String(await tool.execute(
      { task_id: task.id, format: "json", export_path: "export.json", include_prompt: true } as never,
      context,
    ));
    expect(jsonOut).toContain("Exported task");
    const parsed = JSON.parse(readFileSync(join(dir, "export.json"), "utf-8"));
    expect(parsed.status).toBeNull();
    expect(parsed.agent).toBeNull();
    expect(parsed.started_at).toBeNull();
    expect(parsed.completed_at).toBeNull();
    expect(parsed.result).toContain("exported body");

    const mdOut = String(await tool.execute(
      { task_id: task.id, format: "markdown", export_path: "export.md", include_prompt: true } as never,
      context,
    ));
    expect(mdOut).toContain("Exported task");
    const markdown = readFileSync(join(dir, "export.md"), "utf-8");
    expect(markdown).toContain("- **Status:** unknown");
    expect(markdown).toContain("- **Started:** N/A");
    expect(markdown).not.toContain("1970-01-01");
  });

  it("refuses to export an incomplete running task without writing a file", async () => {
    const { manager, dir, context } = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const tool = createTaskExportTool(manager, dir);
    const text = String(await tool.execute(
      { task_id: task.id, export_path: "running.md" } as never,
      context,
    ));
    expect(text).toContain("Task result unavailable");
    expect(text).toContain("running");
    expect(existsSync(join(dir, "running.md"))).toBe(false);
  });
});

describe("P3-40 context_assemble session isolation, timeout and truncation budget", () => {
  function makeContext(dir: string): CanonicalToolContext {
    return {
      sessionID: "parent-session-1",
      messageID: "m",
      agent: "parent-agent",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    };
  }

  it("keeps matches from readable sessions when another session read fails", async () => {
    const dir = harness.tempStoreDir("p3c-context-partial-");
    const sessionClient = {
      list: async () => [
        { id: "sess-bad", title: "Unrelated", directory: dir },
        { id: "sess-good", title: "Unrelated", directory: dir },
      ],
      messages: async (id: string) => {
        if (id === "sess-bad") throw new Error("session read failed");
        return [{
          info: { id: "m1", sessionID: id, role: "assistant", time: { created: 1 } },
          parts: [{ type: "text", text: "target cache note" }],
        }];
      },
    } as unknown as ISessionClient;
    const tool = createContextAssembleTool({
      dispatchManager: {} as DispatchManager,
      sessionClient,
      resolvedRoles: [],
      directory: dir,
    });
    const text = String(await tool.execute(
      { topic: "cache", max_tokens: 1000, sources: ["session"] } as never,
      makeContext(dir),
    ));
    expect(text).toContain("target cache note");
    expect(text).toContain("1 session(s) skipped due to read errors");
    expect(text).not.toContain("### Session Matches\n- _(search failed)_");
  });

  it("times out a hung session read and reports the failure", async () => {
    vi.useFakeTimers();
    const dir = harness.tempStoreDir("p3c-context-timeout-");
    const sessionClient = {
      list: async () => [{ id: "sess-hang", title: "Unrelated", directory: dir }],
      messages: () => new Promise(() => {}),
    } as unknown as ISessionClient;
    const tool = createContextAssembleTool({
      dispatchManager: {} as DispatchManager,
      sessionClient,
      resolvedRoles: [],
      directory: dir,
    });
    const pending = tool.execute(
      { topic: "cache", max_tokens: 1000, sources: ["session"] } as never,
      makeContext(dir),
    );
    await vi.advanceTimersByTimeAsync(SESSION_SEARCH_TIMEOUT_MS);
    const text = String(await pending);
    expect(text).toContain("Context assembly failed");
    expect(text).toContain("timed out");
  });

  it("counts the truncation marker inside each section's character budget", async () => {
    const dir = harness.tempStoreDir("p3c-context-budget-");
    const tool = createContextAssembleTool({
      dispatchManager: {} as DispatchManager,
      sessionClient: {} as ISessionClient,
      resolvedRoles: [{
        id: "role-a",
        config: { name: "role-a", description: "r", prompt: "p", mode: "all" },
        prompt: "p",
        skills: [{ name: "cache", description: "cache ".repeat(200) }],
        functions: [],
        references: [],
        subagents: [],
      } as never],
      directory: dir,
    });
    const text = String(await tool.execute(
      { topic: "cache", max_tokens: 100, sources: ["asset"] } as never,
      makeContext(dir),
    ));
    expect(text).toContain("_(truncated to fit token budget)_");
    const start = text.indexOf("### Asset Matches");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = text.indexOf("\n\n---", start);
    const section = end === -1 ? text.slice(start) : text.slice(start, end);
    expect(section.length).toBeLessThanOrEqual(400);
  });
});
