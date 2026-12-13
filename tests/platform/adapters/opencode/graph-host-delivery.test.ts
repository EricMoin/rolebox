/**
 * opencode graph host — delivery, cancel, post-end outcome reads and watch/cache
 * lifecycle. Fixtures and lifecycle are shared from `./graph-host-fixtures.ts`.
 */

import { describe, expect, it, vi } from "vitest";
import type { GraphDeclarationV3 } from "../../../../src/graph/compiler/declaration-v3.ts";
import type { OpencodeGraphSessionReading } from "../../../../src/platform/adapters/opencode/graph-host.ts";
import {
  SINGLE,
  awaiting,
  callTool,
  cancelProbe,
  declareAndDeliver,
  deferred,
  executionRow,
  installGraphHostFixture,
  makeContext,
  makeSession,
  nodeOf,
  openHost,
  readStatus,
  settleWindow,
  waitFor,
  waitForStatus,
} from "./graph-host-fixtures.ts";

installGraphHostFixture();

// ── Cancel ──────────────────────────────────────────────────────────────────

describe("opencode graph host — a cancel is requested, never confirmed", () => {
  it("answers unsupported when there is no interrupt or no execution to name", async () => {
    const { host } = openHost(makeSession({ noInterrupt: true }), { sessionEndFeed: true });
    const noInterrupt = await host.cancelExecution.cancel(cancelProbe("ses_worker"));
    expect(noInterrupt.kind).toBe("unsupported");
    expect(noInterrupt.reason).toContain("no interrupt call");
    // Nothing is addressable without a confirmed execution.
    const noExecution = await host.cancelExecution.cancel(cancelProbe());
    expect(noExecution.kind).toBe("unsupported");
    expect(noExecution.reason).toContain("no confirmed session");
  });

  it("answers unsupported when the platform reported nothing stopped", async () => {
    const session = makeSession({ interrupt: () => Promise.resolve(false) });
    const { host } = openHost(session, { sessionEndFeed: true });
    const answer = await host.cancelExecution.cancel(cancelProbe("ses_worker"));
    expect(answer.kind).toBe("unsupported");
    expect(answer.reason).toContain("was NOT stopped");
    expect(session.interrupted).toEqual(["ses_worker"]);
  });

  it("answers requested — never confirmed — when the platform accepted the interrupt", async () => {
    const session = makeSession({ interrupt: () => Promise.resolve(true) });
    const { host } = openHost(session, { sessionEndFeed: true });
    const answer = await host.cancelExecution.cancel(cancelProbe("ses_worker"));
    expect(answer.kind).toBe("requested");
    expect(answer.reason).toContain("transition and not a substantiated state");
    expect(session.interrupted).toEqual(["ses_worker"]);
  });

  it("answers unsupported with the thrown text when the interrupt throws", async () => {
    const session = makeSession({
      interrupt: () => Promise.reject(new Error("the control plane is unreachable")),
    });
    const { host } = openHost(session, { sessionEndFeed: true });
    const answer = await host.cancelExecution.cancel(cancelProbe("ses_worker"));
    expect(answer.kind).toBe("unsupported");
    expect(answer.reason).toContain("the control plane is unreachable");
  });
});

// ── A delivery that created nothing ─────────────────────────────────────────

describe("opencode graph host — a failed delivery settles nothing", () => {
  it("keeps the attempt unsettled and visible when create answers null", async () => {
    const session = makeSession({ create: () => Promise.resolve(null) });
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { persisted: boolean; start: { kind: string }; graph_id: string };
    expect(declared.start.kind).toBe("started");
    await waitFor(() => session.createCalls.length === 1, "the create attempt");
    await settleWindow();

    // Nothing was created, so nothing was prompted and nothing confirmed.
    expect(session.prompts).toEqual([]);
    const status = await readStatus(tools, declared.graph_id, parent);
    expect(nodeOf(status, "solo").status).not.toBe("settled");
    expect(nodeOf(status, "solo").outcomeId).toBeUndefined();
    // The effect stays VISIBLE and unsettled: `reportDeliveryFailure` keeps the
    // create right (it proves nothing about whether the platform created one).
    expect(
      (status.unsettled_effects ?? []).map((effect) => effect.effectId),
    ).toContain("dispatch:solo#1");
  });

  it("keeps the attempt unsettled and visible when create rejects", async () => {
    const session = makeSession({
      create: () => Promise.reject(new Error("the transport is down")),
    });
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { start: { kind: string }; graph_id: string };
    expect(declared.start.kind).toBe("started");
    await waitFor(() => session.createCalls.length === 1, "the rejected create");
    await settleWindow();

    expect(session.prompts).toEqual([]);
    const status = await readStatus(tools, declared.graph_id, parent);
    expect(nodeOf(status, "solo").status).not.toBe("settled");
    expect(
      (status.unsettled_effects ?? []).map((effect) => effect.effectId),
    ).toContain("dispatch:solo#1");
  });
});

// ── Delivery failures reported to the host ──────────────────────────────────

describe("opencode graph host — delivery failures are reported", () => {
  it("stops before prompting when confirmExecution refuses the binding (AO-P2-16)", async () => {
    const session = makeSession();
    const workerTools = {
      prepare: async () => {},
      bind: vi.fn(),
      release: vi.fn(),
      inheritedTools: () => undefined,
    };
    const { host, workspace } = openHost(session, { sessionEndFeed: true, workerTools });
    const reportSpy = vi.spyOn(host.host, "reportDeliveryFailure");
    vi.spyOn(host.host, "confirmExecution").mockReturnValue(false);
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { graph_id: string };

    await waitFor(() => reportSpy.mock.calls.length === 1, "the binding-failure report");
    const workerSession = session.createdIds[0];
    expect(workerSession).toBeDefined();
    expect(session.prompts).toEqual([]);
    expect(workerTools.bind).not.toHaveBeenCalled();
    expect(workerTools.release).not.toHaveBeenCalled();
    if (workerSession !== undefined) {
      expect(host.host.workerPrincipalOf(workerSession)).toBeUndefined();
      await waitFor(() => session.interrupted.includes(workerSession), "the unprompted session interrupt");
    }
    expect(reportSpy.mock.calls[0]?.[1]).toContain("could not be bound to this attempt");
    const row = executionRow(workspace, declared.graph_id);
    expect(row?.refused_kind).toBe("unproven-failure");
  });

  it("refuses to bind or prompt a session the platform deleted before delivery", async () => {
    const pendingCreate = deferred<{ id: string } | null>();
    const session = makeSession({ create: () => pendingCreate.promise });
    const workerTools = {
      prepare: async () => {},
      bind: vi.fn(),
      release: vi.fn(),
      inheritedTools: () => undefined,
    };
    const { host, workspace } = openHost(session, { sessionEndFeed: true, workerTools });
    const reportSpy = vi.spyOn(host.host, "reportDeliveryFailure");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    await callTool(tools, "graph_declare", { declaration: SINGLE }, parent);

    await waitFor(() => session.createCalls.length === 1, "the create attempt");
    host.releaseWorkerSession("ses_deleted_race");
    pendingCreate.resolve({ id: "ses_deleted_race" });

    await waitFor(() => reportSpy.mock.calls.length === 1, "the deleted-session report");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("deleted before delivery");
    expect(session.prompts).toEqual([]);
    expect(workerTools.bind).not.toHaveBeenCalled();
    expect(workerTools.release).toHaveBeenCalledWith("ses_deleted_race");
    expect(session.interrupted).toEqual([]);
  });

  it("releases a bound worker session on deletion without double-releasing it on close", async () => {
    const session = makeSession();
    const workerTools = {
      prepare: async () => {},
      bind: vi.fn(),
      release: vi.fn(),
      inheritedTools: () => undefined,
    };
    const { host, workspace } = openHost(session, { sessionEndFeed: true, workerTools });
    const delivery = await declareAndDeliver(host, session, workspace);
    expect(workerTools.bind).toHaveBeenCalledWith(delivery.workerSession, expect.anything());
    expect(workerTools.release).not.toHaveBeenCalled();

    host.releaseWorkerSession(delivery.workerSession);
    expect(workerTools.release).toHaveBeenCalledTimes(1);
    expect(workerTools.release).toHaveBeenCalledWith(delivery.workerSession);
    host.close();
    expect(workerTools.release).toHaveBeenCalledTimes(1);
  });

  it("reports a prompt that throws through reportDeliveryFailure (AO-P2-17)", async () => {
    const session = makeSession({
      prompt: () => Promise.reject(new Error("inbox closed")),
    });
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const reportSpy = vi.spyOn(host.host, "reportDeliveryFailure");
    const completeSpy = vi.spyOn(host.host, "complete");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { graph_id: string };

    await waitFor(() => reportSpy.mock.calls.length === 1, "the prompt-throw report");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("delivery prompt threw");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("inbox closed");
    const row = executionRow(workspace, declared.graph_id);
    expect(row?.state).toBe("created");
    expect(row?.refused_kind).toBe("unproven-failure");

    const workerSession = session.createdIds[0];
    if (workerSession === undefined) throw new Error("fixture: no worker session");
    host.noteSessionEnded(workerSession, "ended");
    await settleWindow();
    expect(completeSpy).not.toHaveBeenCalled();
    const status = await readStatus(tools, declared.graph_id, parent);
    expect((status.decisions ?? []).filter((entry) => entry.command === "failure")).toEqual([]);
    expect(nodeOf(status, "solo").status).toBe("dispatched");
  });

  it("reports a prompt the platform refused and clears the in-flight binding (AO-P2-17)", async () => {
    const session = makeSession({ prompt: () => Promise.resolve(false) });
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const reportSpy = vi.spyOn(host.host, "reportDeliveryFailure");
    const completeSpy = vi.spyOn(host.host, "complete");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const declared = JSON.parse(
      await callTool(tools, "graph_declare", { declaration: SINGLE }, parent),
    ) as { graph_id: string };

    await waitFor(() => reportSpy.mock.calls.length === 1, "the prompt-refused report");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("did not accept the delivery prompt");
    const workerSession = session.createdIds[0];
    if (workerSession === undefined) throw new Error("fixture: no worker session");
    host.noteSessionEnded(workerSession, "ended");
    await settleWindow();
    expect(completeSpy).not.toHaveBeenCalled();
    expect(executionRow(workspace, declared.graph_id)?.refused_kind).toBe("unproven-failure");
  });

  it("contains a worker-tool binding failure and releases the unprompted session", async () => {
    const session = makeSession();
    const workerTools = {
      prepare: async () => {},
      bind: () => {
        throw new Error("binder bug");
      },
      release: vi.fn(),
      inheritedTools: () => undefined,
    };
    const { host, workspace } = openHost(session, { sessionEndFeed: true, workerTools });
    const reportSpy = vi.spyOn(host.host, "reportDeliveryFailure");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    await callTool(tools, "graph_declare", { declaration: SINGLE }, parent);

    await waitFor(() => reportSpy.mock.calls.length === 1, "the binder-failure report");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("worker tool binding failed");
    expect(reportSpy.mock.calls[0]?.[1]).toContain("binder bug");
    expect(session.prompts).toEqual([]);
    const workerSession = session.createdIds[0];
    if (workerSession === undefined) throw new Error("fixture: no worker session");
    expect(workerTools.release).toHaveBeenCalledWith(workerSession);
    await waitFor(() => session.interrupted.includes(workerSession), "the cleanup interrupt");
  });
});

// ── Post-end outcome read ordering ──────────────────────────────────────────

describe("opencode graph host — post-end outcome read serializes completion (AO-P2-18)", () => {
  it("awaits the failed outcome read before deciding and never calls complete", async () => {
    const reads: Array<(reading: OpencodeGraphSessionReading) => void> = [];
    const session = makeSession({
      status: () => new Promise<OpencodeGraphSessionReading>((resolve) => { reads.push(resolve); }),
    });
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
    });
    const completeSpy = vi.spyOn(host.host, "complete");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    host.noteSessionEnded(delivery.workerSession, "ended");
    await waitFor(() => reads.length === 1, "the post-end outcome read");
    expect(host.observeExecution({ executionId: delivery.workerSession }).kind).toBe("unknown");
    await Promise.resolve();
    expect(completeSpy).not.toHaveBeenCalled();

    reads[0]!({ state: null, outcome: "failed" });
    const decided = await waitForStatus(
      (reading) => (reading.decisions ?? []).some((entry) => entry.command === "failure"),
      tools,
      delivery.graphId,
      parent,
      "the failure decision",
    );
    const decision = (decided.decisions ?? []).find((entry) => entry.command === "failure");
    expect(decision?.reason).toContain("failed");
    expect(completeSpy).not.toHaveBeenCalled();
    expect(nodeOf(decided, "solo").status).toBe("dispatched");
  });

  it("proceeds to completion only after a non-failing outcome read lands", async () => {
    const read = deferred<OpencodeGraphSessionReading>();
    const session = makeSession({ status: () => read.promise });
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
    });
    const completeSpy = vi.spyOn(host.host, "complete");
    const delivery = await declareAndDeliver(host, session, workspace);

    host.noteSessionEnded(delivery.workerSession, "ended");
    await settleWindow();
    expect(completeSpy).not.toHaveBeenCalled();
    read.resolve({ state: null, outcome: "succeeded" });
    await waitFor(() => completeSpy.mock.calls.length === 1, "the serialized completion");
  });
});

// ── Completion watch lifecycle ──────────────────────────────────────────────

describe("opencode graph host — completion watch lifecycle", () => {
  it("stores and invokes an event-fed callback when the host has no wait", async () => {
    const { host } = openHost(makeSession({ noWait: true }), { sessionEndFeed: true });
    const seen: string[] = [];
    expect(host.watchCompletion(awaiting("ses_event_cb"), () => seen.push("ended"))).toBe("watching");
    host.noteSessionEnded("ses_event_cb", "ended");
    await waitFor(() => seen.length === 1, "the event-fed watch callback");
    expect(seen).toEqual(["ended"]);
  });

  it("notifies armed completion watchers when close is called", () => {
    const { host } = openHost(makeSession(), { sessionEndFeed: true });
    const seen: string[] = [];
    expect(host.watchCompletion(awaiting("ses_close"), () => seen.push("closed"))).toBe("watching");
    host.close();
    expect(seen).toEqual(["closed"]);
  });

  it("refuses a new active wait at the cap instead of evicting an armed watch", () => {
    const { host } = openHost(makeSession(), { sessionEndFeed: false, maxTrackedSessions: 2 });
    expect(host.watchCompletion(awaiting("watch_1"), () => {})).toBe("watching");
    expect(host.watchCompletion(awaiting("watch_2"), () => {})).toBe("watching");
    expect(host.watchCompletion(awaiting("watch_3"), () => {})).toBe("unsupported");
    const watches = (host as any).watches as Map<string, Set<() => void>>;
    expect([...watches.keys()].sort()).toEqual(["watch_1", "watch_2"]);
  });

  it("upgrades an ended end to errored when the error arrives later", () => {
    const { host } = openHost(makeSession(), { sessionEndFeed: true });
    host.noteSessionEnded("ses_upgrade", "ended");
    expect(host.observeExecution({ executionId: "ses_upgrade" }).kind).toBe("completed");

    host.noteSessionEnded("ses_upgrade", "errored");
    const observation = host.observeExecution({ executionId: "ses_upgrade" });
    expect(observation.kind).toBe("failed");
    if (observation.kind !== "failed") throw new Error("fixture: expected a failed reading");
    expect(observation.reason).toContain("session.error");
  });
});

// ── Bounded session caches ──────────────────────────────────────────────────

describe("opencode graph host bounded session caches (M-4)", () => {
  it("bounds status/end maps and clears them on close", () => {
    const { host } = openHost(makeSession(), { maxTrackedSessions: 2 });
    host.noteSessionStatus("s1", "busy");
    host.noteSessionStatus("s2", "idle");
    host.noteSessionStatus("s3", "retry");
    expect((host as any).statusEvents.size).toBe(2);
    expect(host.noteSessionEnded).toBeTypeOf("function");
    host.close();
    expect((host as any).statusEvents.size).toBe(0);
    expect((host as any).ended.size).toBe(0);
    expect((host as any).settled.size).toBe(0);
  });

  it("bounds watches and evicts fired watches before active ones", () => {
    const { host } = openHost(makeSession(), { maxTrackedSessions: 2 });
    expect(host.watchCompletion(awaiting("ses_watch_1"), () => {})).toBe("watching");
    // Ending this session records its end (no in-flight binding is settled) so
    // its watch is a fired/settled entry and may be evicted under the cap.
    host.noteSessionEnded("ses_watch_1");
    expect(host.watchCompletion(awaiting("ses_watch_2"), () => {})).toBe("watching");
    expect(host.watchCompletion(awaiting("ses_watch_3"), () => {})).toBe("watching");

    const watches = (host as any).watches as Map<string, Set<() => void>>;
    expect(watches.size).toBeLessThanOrEqual(2);
    expect(watches.has("ses_watch_1")).toBe(false);
    expect(watches.has("ses_watch_2")).toBe(true);
    expect(watches.has("ses_watch_3")).toBe(true);
  });

  it("bounds in-flight dispatched sessions to maxTrackedSessions", async () => {
    let next = 0;
    const session = makeSession({
      create: async () => ({ id: `worker_bounded_${++next}` }),
    });
    const { host, workspace } = openHost(session, { maxTrackedSessions: 2 });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    for (let index = 1; index <= 3; index += 1) {
      const declaration: GraphDeclarationV3 = {
        ...SINGLE,
        name: `opencode.bounded.${index}`,
      };
      const declared = JSON.parse(
        await callTool(tools, "graph_declare", { declaration }, parent),
      ) as { persisted: boolean; start: { kind: string } };
      expect(declared.persisted).toBe(true);
      expect(declared.start.kind).toBe("started");
      await waitFor(() => session.prompts.length === index, `delivery prompt ${index}`);
    }
    const inFlight = (host as any).inFlight as Map<string, unknown>;
    expect(inFlight.size).toBe(2);
    expect(inFlight.has("worker_bounded_2")).toBe(true);
    expect(inFlight.has("worker_bounded_3")).toBe(true);
  });
});
