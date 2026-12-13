import { describe, it, expect, afterEach, vi } from "vitest";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";
import { createMockClient, parentContext } from "./helpers.ts";
import {
  fastConfig,
  registerManagerMetricsLifecycle,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeManager } = useManagerTestFixture();

describe("DispatchManager", () => {
  registerManagerMetricsLifecycle();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 9b. inflight counter ─────────────────────────────────────

  describe("inflight counter", () => {
    it("tracks remaining tasks per parent, decrements on completion", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const t1 = await manager.launch(
        { subagent: "h", prompt: "p1", run_in_background: true },
        ctx,
      );
      const t2 = await manager.launch(
        { subagent: "h", prompt: "p2", run_in_background: true },
        ctx,
      );
      const t3 = await manager.launch(
        { subagent: "h", prompt: "p3", run_in_background: true },
        ctx,
      );

      expect(mgr.getInflightCount("parent-session-1")).toBe(3);

      // Complete first
      mgr.handleTaskCompleted(t1.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(2);

      // Complete second
      mgr.handleTaskCompleted(t2.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(1);

      // Complete third — counter cleaned up at 0
      mgr.handleTaskCompleted(t3.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("handles multiple parents independently", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const ctx1 = { sessionID: "parent-A", agent: "a", directory: "/tmp" };
      const ctx2 = { sessionID: "parent-B", agent: "b", directory: "/tmp" };

      const tA = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx1,
      );
      const tB1 = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx2,
      );
      const tB2 = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx2,
      );

      expect(mgr.getInflightCount("parent-A")).toBe(1);
      expect(mgr.getInflightCount("parent-B")).toBe(2);

      mgr.handleTaskCompleted(tA.id);
      expect(mgr.getInflightCount("parent-A")).toBe(0);
      expect(mgr.getInflightCount("parent-B")).toBe(2);

      mgr.handleTaskCompleted(tB1.id);
      expect(mgr.getInflightCount("parent-B")).toBe(1);
    });

    it("decrements on task error", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx,
      );
      expect(mgr.getInflightCount("parent-session-1")).toBe(1);

      mgr.handleTaskError(task.id, "something broke");
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("decrements on task timeout", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx,
      );
      expect(mgr.getInflightCount("parent-session-1")).toBe(1);

      mgr.handleTaskTimeout(task.id, "timed out");
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("decrements on cancel", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx,
      );
      expect(mgr.getInflightCount("parent-session-1")).toBe(1);

      await manager.cancelTask(task.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("does not double-decrement on double-completion", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx,
      );
      expect(mgr.getInflightCount("parent-session-1")).toBe(1);

      mgr.handleTaskCompleted(task.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);

      // Second completion is no-op (transition fails), counter stays gone
      mgr.handleTaskCompleted(task.id);
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("reverts inflight count when launch fails after reaching running", async () => {
      const client = createMockClient({
        sessionPromptAsync: () => Promise.reject(new Error("promptAsync failed")),
      });
      const manager = makeManager(client, fastConfig);
      const ctx = parentContext();
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        ctx,
      );

      expect(task.status).toBe("error");
      expect(mgr.getInflightCount("parent-session-1")).toBe(0);
    });

    it("getInflightCount returns 0 for unknown parent", () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);

      expect(manager.getInflightCount("nonexistent-parent")).toBe(0);
    });
  });

  // ── 13. gauge leak prevention (requires ROLEBOX_METRICS=1) ────

  describe("gauge leak prevention", () => {
    it("gauge returns to baseline after handleTaskCompleted", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      expect(g.peek()).toBe(baseline + 1);
      mgr.handleTaskCompleted(task.id);
      expect(g.peek()).toBe(baseline);
    });

    it("gauge returns to baseline after handleTaskError", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      expect(g.peek()).toBe(baseline + 1);
      mgr.handleTaskError(task.id, "something broke");
      expect(g.peek()).toBe(baseline);
    });

    it("gauge returns to baseline after handleTaskTimeout", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      expect(g.peek()).toBe(baseline + 1);
      mgr.handleTaskTimeout(task.id, "timed out");
      expect(g.peek()).toBe(baseline);
    });

    it("gauge returns to baseline after cancelTask", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      expect(g.peek()).toBe(baseline + 1);
      await manager.cancelTask(task.id);
      expect(g.peek()).toBe(baseline);
    });

    it("gauge returns to baseline after launch catch (promptAsync failure)", async () => {
      const client = createMockClient({
        sessionPromptAsync: () => Promise.reject(new Error("promptAsync failed")),
      });
      const manager = makeManager(client, fastConfig);
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      expect(task.status).toBe("error");
      expect(g.peek()).toBe(baseline);
    });
  });
});
