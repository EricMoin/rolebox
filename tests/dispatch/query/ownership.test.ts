import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchManager } from "../../../src/dispatch/core/manager.ts";
import { createDispatchCancelTool, createDispatchOutputTool } from "../../../src/dispatch/tools.ts";
import { createDispatchStatusTool } from "../../../src/dispatch/query/task-status.ts";
import {
  createTaskBudgetTool,
  createTaskChronologyTool,
  createTaskExportTool,
  createTaskGraphTool,
  createTaskRetryTool,
  createTaskSearchTool,
} from "../../../src/dispatch/query/task-tools.ts";
import type { CanonicalToolContext } from "../../../src/platform/ports/tool-factory.ts";
import { createMockClient, parentContext } from "../helpers.ts";

const dirs: string[] = [];
const managers: DispatchManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try { await manager.dispose(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "task-ownership-"));
  dirs.push(dir);
  const manager = new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as any);
  manager.setStoreDirectory(dir);
  managers.push(manager);
  const context = (sessionID: string): CanonicalToolContext => ({
    sessionID,
    messageID: "m",
    agent: "parent-agent",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  });
  return { dir, manager, ctxA: context("parent-A"), ctxB: context("parent-B") };
}

describe("task tool session ownership", () => {
  it("scopes status, output, cancel, search, graph, chronology, export and retry", async () => {
    const { dir, manager, ctxA, ctxB } = setup();
    const task = await manager.launch(
      { subagent: "helper", prompt: "private work", run_in_background: true, description: "secret description" },
      parentContext({ sessionID: "parent-A" }),
    );
    const status = createDispatchStatusTool(manager);
    expect(await status.execute({ task_id: task.id }, ctxB)).toContain("No active task found");
    expect(await status.execute({ task_id: task.id }, ctxB)).not.toContain("secret description");
    expect(await status.execute({ task_id: task.id }, ctxA)).toContain(task.id);

    const output = createDispatchOutputTool(manager);
    expect(await output.execute({ task_id: task.id }, ctxB)).toContain("Task Not Found");
    expect(await output.execute({ task_id: task.id }, ctxB)).not.toContain("secret description");
    expect(await output.execute({ task_id: task.id }, ctxA)).toContain(task.id);

    const cancel = createDispatchCancelTool(manager);
    expect(await cancel.execute({ task_id: task.id }, ctxB)).toContain("not found");
    expect(manager.getTask(task.id)?.status).toBe("running");

    const search = createTaskSearchTool(manager, dir);
    const searchArgs = { query: "work", limit: 20, include_result: false };
    expect(await search.execute(searchArgs, ctxB)).toBe("No dispatch tasks found.");
    expect(await search.execute(searchArgs, ctxA)).toContain(task.id);

    const graph = createTaskGraphTool(manager);
    const graphArgs = { depth: 5, include_status: true };
    expect(await graph.execute(graphArgs, ctxB)).toBe("No dispatch tasks found.");
    expect(await graph.execute({ ...graphArgs, root_session: "parent-A" }, ctxB)).toBe("No dispatch tasks found.");
    expect(await graph.execute(graphArgs, ctxA)).toContain(task.id);

    const chronology = createTaskChronologyTool(manager);
    const chronologyArgs = { group_by: "hour" as const };
    expect(await chronology.execute(chronologyArgs, ctxB)).toBe("No tasks found.");
    expect(await chronology.execute(chronologyArgs, ctxA)).toContain("Task Chronology");

    await manager.handleTaskCompleted(task.id);
    const exportTool = createTaskExportTool(manager, dir);
    const exportArgs = { task_id: task.id, format: "markdown" as const, include_prompt: true };
    expect(await exportTool.execute({ ...exportArgs, export_path: "leak.md" }, ctxB)).toContain("Task not found");
    expect(existsSync(join(dir, "leak.md"))).toBe(false);
    expect(await exportTool.execute({ ...exportArgs, export_path: "ok.md" }, ctxA)).toContain("Exported task");
    expect(existsSync(join(dir, "ok.md"))).toBe(true);

    const retry = createTaskRetryTool(manager);
    expect(await retry.execute({ task_id: task.id, reset_budget: false }, ctxB)).toContain("not found");
  });

  it("scopes budget queries to the calling session", async () => {
    const { manager, ctxA, ctxB } = setup();
    manager.getBudgetTracker().recordUsage("seed", "parent-A", { input: 7, output: 3 }, 0.01);
    const budget = createTaskBudgetTool(manager);
    const own = await budget.execute({}, ctxA);
    expect(own).toContain("## Task Budget");
    expect(own).toContain("| Input Tokens | 7 |");
    const foreign = await budget.execute({ session_id: "parent-A" }, ctxB);
    expect(foreign).toBe("No budget found for the requested session.");
    expect(foreign).not.toContain("Input Tokens");
    expect(await budget.execute({ session_id: "parent-A" }, ctxA)).toContain("Input Tokens | 7");
  });
});
