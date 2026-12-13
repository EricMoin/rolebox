import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { createDispatchOutputTool } from "../../src/dispatch/tools.ts";
import { buildCompletedOutput } from "../../src/dispatch/tool-helpers.ts";
import { writeResultSidecar } from "../../src/dispatch/completion/result-extractor.ts";
import type { CanonicalToolContext } from "../../src/platform/ports/tool-factory.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({ prefix: "dispatch-output-cleanup-" });

function makeContext(dir: string, sessionID: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m",
    agent: "parent-agent",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("dispatch_output retained sidecar after task cleanup", () => {
  it("returns the completed result instead of crashing when task metadata is gone", async () => {
    const manager = harness.newManager(createMockClient(), { taskTtlMs: 60_000 } as never);
    const dir = harness.storeDirs[harness.storeDirs.length - 1]!;

    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: true, description: "retained description" },
      parentContext({ sessionID: "parent-A" }),
    );
    manager.cleanupTask(task.id);
    expect(manager.getTask(task.id)).toBeUndefined();
    writeResultSidecar(task.id, "survivor output", dir);

    const output = createDispatchOutputTool(manager);
    const text = String(
      await output.execute({ task_id: task.id } as never, makeContext(dir, "parent-A")),
    );

    expect(text).toContain("Task Result");
    expect(text).toContain(`Task ID: ${task.id}`);
    expect(text).toContain("survivor output");
    expect(text).not.toContain("Duration:");
    expect(text).not.toContain("Description:");
    expect(text).not.toContain("Session ID:");
    expect(text).not.toContain("undefined");
  });

  it("keeps display metadata in the header when full task metadata is available", () => {
    const text = buildCompletedOutput(
      {
        id: "bg_meta",
        description: "with metadata",
        startedAt: new Date(0),
        completedAt: new Date(1_500),
        sessionId: "ses_meta",
      },
      { text: "body", resultText: "body", totalChars: 4 },
      { maxChars: 100 },
      tmpdir(),
    );
    expect(text).toContain("Task ID: bg_meta");
    expect(text).toContain("Description: with metadata");
    expect(text).toMatch(/Duration: /);
    expect(text).toContain("Session ID: ses_meta");
  });
});
