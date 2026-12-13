import { afterEach, describe, expect, it } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { clearParentQueues, clearSentFinalNotifies } from "../../src/dispatch/notification.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, makeSessionInfo, parentContext } from "./helpers.ts";

const harness = createDispatchTestHarness({ prefix: "dispatch-budget-" });

function makeClient() {
  let nextSession = 0;
  return createMockClient({
    sessionCreate: () => Promise.resolve(makeSessionInfo({ id: `ses_budget_${++nextSession}` })),
  });
}

function makeManager(client = makeClient()): DispatchManager {
  return harness.newManager(client, { taskTtlMs: 60_000 });
}

afterEach(async () => {
  clearSentFinalNotifies();
  clearParentQueues();
  await harness.disposeAll();
});

describe("dispatch budget cap removal", () => {
  it("allows unbounded background launches across parents and after completions", async () => {
    const manager = makeManager();
    const ctxA = parentContext({ sessionID: "budget-parent-A" });
    const ctxB = parentContext({ sessionID: "budget-parent-B" });
    const launched: DispatchTask[] = [];

    for (let i = 0; i < 10; i++) {
      const a = await manager.launch(
        { subagent: "helper", prompt: `a${i}`, run_in_background: true },
        ctxA,
      );
      const b = await manager.launch(
        { subagent: "helper", prompt: `b${i}`, run_in_background: true },
        ctxB,
      );
      expect(a.status).toBe("running");
      expect(a.error).toBeUndefined();
      expect(b.status).toBe("running");
      expect(b.error).toBeUndefined();
      launched.push(a, b);
    }
    expect(manager.getTasksByParent("budget-parent-A")).toHaveLength(10);
    expect(manager.getTasksByParent("budget-parent-B")).toHaveLength(10);

    const mgr = manager as any;
    for (const task of launched.slice(0, 2)) {
      mgr.transition(task.id, ["running"], "completed");
      mgr.leaveRunning(task.id);
    }
    const afterA = await manager.launch(
      { subagent: "helper", prompt: "after-a", run_in_background: true },
      ctxA,
    );
    const afterB = await manager.launch(
      { subagent: "helper", prompt: "after-b", run_in_background: true },
      ctxB,
    );
    expect(afterA.status).toBe("running");
    expect(afterB.status).toBe("running");
  });

  it("parent session deleted/idle events do not gate later launches", async () => {
    const manager = makeManager();
    const ctx = parentContext({ sessionID: "budget-parent-events" });

    await manager.launch(
      { subagent: "helper", prompt: "before-1", run_in_background: true },
      ctx,
    );
    await manager.launch(
      { subagent: "helper", prompt: "before-2", run_in_background: true },
      ctx,
    );

    await manager.handleSessionDeleted(ctx.sessionID);
    const afterDelete = await manager.launch(
      { subagent: "helper", prompt: "after-delete", run_in_background: true },
      ctx,
    );
    expect(afterDelete.status).toBe("running");

    await manager.handleSessionIdle(ctx.sessionID);
    const afterIdle = await manager.launch(
      { subagent: "helper", prompt: "after-idle", run_in_background: true },
      ctx,
    );
    expect(afterIdle.status).toBe("running");
  });

  it("keeps executeSync and reopenForContinuation working after background launches", async () => {
    const manager = makeManager();
    const ctx = parentContext({ sessionID: "budget-parent-sync" });

    for (let i = 0; i < 5; i++) {
      const task = await manager.launch(
        { subagent: "helper", prompt: `fill${i}`, run_in_background: true },
        ctx,
      );
      expect(task.status).toBe("running");
    }

    for (let i = 0; i < 3; i++) {
      const result = await manager.executeSync(
        { subagent: "helper", prompt: `sync${i}`, run_in_background: false },
        ctx,
      );
      expect(result).toBe("Hello from subagent");
    }

    const completed = await manager.launch(
      { subagent: "helper", prompt: "reopen-me", run_in_background: true },
      ctx,
    );
    (manager as any).transition(completed.id, ["running"], "completed");
    const reopened = await manager.reopenForContinuation(
      completed.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      ctx,
    );
    expect(reopened.id).toBe(completed.id);
    expect(reopened.status).toBe("running");
  });

  it("allows a real depth-2 background tree without budget rejection", async () => {
    const manager = makeManager();
    const root = await manager.launch(
      { subagent: "helper", prompt: "root", run_in_background: true },
      parentContext({ sessionID: "budget-depth-root", agent: "helper" }),
    );
    expect(root.status).toBe("running");
    expect(root.depth).toBe(0);

    const child = await manager.launch(
      { subagent: "helper", prompt: "child", run_in_background: true },
      parentContext({ sessionID: root.sessionId, agent: "helper" }),
    );
    expect(child.status).toBe("running");
    expect(child.depth).toBe(1);

    const grandchildCtx = parentContext({ sessionID: child.sessionId, agent: "helper" });
    for (let i = 0; i < 3; i++) {
      const grandchild = await manager.launch(
        { subagent: "helper", prompt: `grandchild-${i}`, run_in_background: true },
        grandchildCtx,
      );
      expect(grandchild.status).toBe("running");
      expect(grandchild.depth).toBe(2);
      expect(grandchild.error).toBeUndefined();
    }
  });
});
