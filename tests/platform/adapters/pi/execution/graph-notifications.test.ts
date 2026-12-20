import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphApplication } from "../../../../../src/graph/application/graph-application.ts";
import { GraphWait } from "../../../../../src/graph/application/graph-wait.ts";
import { createPiGraphNotificationSender } from "../../../../../src/platform/adapters/pi/execution/graph-notifications.ts";
import type { GraphNotification } from "../../../../../src/graph/application/graph-notifications.ts";
import type { OutcomeDispatchRequest, OutcomeDispatchEffectKey } from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext } from "../../../../../src/platform/types.ts";
import { removeTempTrees } from "../../../../graph/helpers/temp-dirs.ts";

const roots: string[] = [];
const closers: { close(): void }[] = [];
afterEach(() => {
  for (const closer of closers.splice(0).reverse()) closer.close();
  vi.useRealTimers();
  removeTempTrees(roots);
});

function notification(overrides: Partial<GraphNotification> = {}): GraphNotification {
  return {
    id: "notify-1",
    graphId: "flow",
    runId: "flow@1",
    sessionId: "parent",
    kind: "complete",
    reason: "graph complete",
    ...overrides,
  };
}

describe("Pi graph notification sender", () => {
  it("suppresses delivery while a graph_wait is active and marks the effect done", async () => {
    const prompt = vi.fn(async () => ({ id: "sent" }));
    const onSuppressed = vi.fn();
    const waiter = {
      isWaiting: vi.fn(() => true),
      wasDeliveredByWait: vi.fn(() => false),
    };
    const send = createPiGraphNotificationSender({
      client: { prompt },
      waiter,
      onSuppressed,
    });
    const result = await send(notification());
    expect(result).toBe(true);
    expect(prompt).not.toHaveBeenCalled();
    expect(onSuppressed).toHaveBeenCalledTimes(1);
    expect(waiter.isWaiting).toHaveBeenCalledWith("flow", "parent");
  });

  it("delivers for other sessions or when no waiter is active", async () => {
    const prompt = vi.fn(async () => ({ id: "sent" }));
    const waiter = {
      isWaiting: vi.fn((_graphId: string, sessionId?: string) => sessionId === "parent"),
      wasDeliveredByWait: vi.fn(() => false),
    };
    const send = createPiGraphNotificationSender({
      client: { prompt },
      waiter,
    });
    expect(await send(notification({ sessionId: "other" }))).toBe(true);
    expect(prompt).toHaveBeenCalledWith(
      "other",
      expect.objectContaining({ noReply: false }),
    );
    prompt.mockClear();
    waiter.isWaiting.mockReturnValue(false);
    expect(await send(notification())).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    prompt.mockResolvedValueOnce(null as never);
    expect(await send(notification())).toBe(false);
  });

  it("suppresses a terminal run already returned by graph_wait, but not timed-out/aborted waits", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-graph-notification-waiter-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    const deliveries: Array<{ request: OutcomeDispatchRequest; effect: OutcomeDispatchEffectKey }> = [];
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      workerSessionOf: execution => execution.executionId,
      observeExecution: () => ({ kind: "completed" }),
      deliver: (request, effect) => {
        deliveries.push({ request, effect });
      },
    });
    closers.push(app);
    const waiter = new GraphWait(storeRoot);
    closers.push(waiter);
    const tools = app.createTools();
    const call = async (name: string, args: Record<string, unknown>, sessionID = "parent") => {
      const context: CanonicalToolContext = {
        sessionID,
        messageID: "message",
        agent: "orchestrator",
        directory: root,
        worktree: root,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      };
      return JSON.parse(String(await tools[name]!.execute(args, context)));
    };
    await call("graph_declare", {
      declaration: {
        version: 3,
        name: "flow",
        nodes: [
          {
            id: "work",
            agent: "worker",
            prompt: "Work",
            outcomes: [{ id: "done" }],
          },
        ],
        edges: [],
      },
    });
    const prompt = vi.fn(async () => ({ id: "sent" }));
    const send = createPiGraphNotificationSender({
      client: { prompt },
      waiter,
    });

    const pendingWait = waiter.wait(
      { graph_id: "flow" },
      "parent",
      new AbortController().signal,
    );
    expect(await send(notification({ runId: "flow@unknown" }))).toBe(true);
    expect(prompt).not.toHaveBeenCalled();

    const { request, effect } = deliveries[0]!;
    app.host.confirmExecution(effect, { executionId: "worker-1" });
    expect(
      (
        await call(
          "graph_submit_outcome",
          {
            graph_id: "flow",
            node_id: request.nodeId,
            outcome_id: "done",
            credential: request.credential,
          },
          "worker-1",
        )
      ).decision,
    ).toBe("accepted");
    const result = await pendingWait;
    expect(result.status).toBe("complete");
    expect(waiter.isWaiting("flow", "parent")).toBe(false);
    expect(await send(notification({ runId: result.run_id }))).toBe(true);
    expect(prompt).not.toHaveBeenCalled();

    // A timed-out wait does not suppress a later notification.
    const timeoutFixtureRoot = mkdtempSync(join(tmpdir(), "pi-graph-notification-timeout-"));
    roots.push(timeoutFixtureRoot);
    const timeoutStore = join(timeoutFixtureRoot, "store");
    const timeoutApp = GraphApplication.open({
      workspaceDir: timeoutFixtureRoot,
      storeRoot: timeoutStore,
      env: {},
      declareInvocationIdentity: false,
      deliver: () => {},
    });
    closers.push(timeoutApp);
    const timeoutWaiter = new GraphWait(timeoutStore);
    closers.push(timeoutWaiter);
    const timeoutTools = timeoutApp.createTools();
    await timeoutTools.graph_declare!.execute(
      {
        declaration: {
          version: 3,
          name: "flow",
          nodes: [
            { id: "work", agent: "worker", prompt: "Work", outcomes: [{ id: "done" }] },
          ],
          edges: [],
        },
      },
      {
        sessionID: "parent",
        messageID: "m",
        agent: "orchestrator",
        directory: timeoutFixtureRoot,
        worktree: timeoutFixtureRoot,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      } as CanonicalToolContext,
    );
    vi.useFakeTimers();
    const timedOut = timeoutWaiter.wait(
      { graph_id: "flow", timeout_ms: 20 },
      "parent",
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(20);
    expect((await timedOut).status).toBe("timeout");
    vi.useRealTimers();
    const promptAfterTimeout = vi.fn(async () => ({ id: "sent" }));
    const sendAfterTimeout = createPiGraphNotificationSender({
      client: { prompt: promptAfterTimeout },
      waiter: timeoutWaiter,
    });
    expect(await sendAfterTimeout(notification({ runId: "flow@1" }))).toBe(true);
    expect(promptAfterTimeout).toHaveBeenCalledTimes(1);

    const aborted = new GraphWait(timeoutStore);
    closers.push(aborted);
    const controller = new AbortController();
    const abortedWait = aborted.wait(
      { graph_id: "flow" },
      "parent",
      controller.signal,
    );
    controller.abort();
    expect((await abortedWait).status).toBe("cancelled");
    const promptAfterAbort = vi.fn(async () => ({ id: "sent" }));
    const sendAfterAbort = createPiGraphNotificationSender({
      client: { prompt: promptAfterAbort },
      waiter: aborted,
    });
    expect(await sendAfterAbort(notification({ runId: "flow@1" }))).toBe(true);
    expect(promptAfterAbort).toHaveBeenCalledTimes(1);
  });

  it("delivers a completion notification after an attention wait for the same run", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-graph-notification-attention-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      deliver: () => {},
    });
    closers.push(app);
    const waiter = new GraphWait(storeRoot);
    closers.push(waiter);
    const tools = app.createTools();
    const context: CanonicalToolContext = {
      sessionID: "parent",
      messageID: "m",
      agent: "orchestrator",
      directory: root,
      worktree: root,
      abort: new AbortController().signal,
      metadata() {},
      async ask() {},
    };
    await tools.graph_declare!.execute(
      {
        declaration: {
          version: 3,
          name: "flow",
          nodes: [
            { id: "work", agent: "worker", prompt: "Work", outcomes: [{ id: "done" }] },
          ],
          edges: [],
        },
      },
      context,
    );
    const waiting = waiter.wait(
      { graph_id: "flow" },
      "parent",
      new AbortController().signal,
    );
    await tools.graph_control!.execute(
      {
        graph_id: "flow",
        command: "timeout",
        node_id: "work",
        reason: "Node timeout",
      },
      context,
    );
    const attention = await waiting;
    expect(attention.status).toBe("attention");
    expect(waiter.isWaiting("flow", "parent")).toBe(false);
    expect(waiter.wasDeliveredByWait("flow", "parent", attention.run_id)).toBe(false);

    const prompt = vi.fn(async () => ({ id: "sent" }));
    const send = createPiGraphNotificationSender({
      client: { prompt },
      waiter,
    });
    expect(
      await send(
        notification({ runId: attention.run_id, kind: "complete", reason: "All work completed." }),
      ),
    ).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

});
