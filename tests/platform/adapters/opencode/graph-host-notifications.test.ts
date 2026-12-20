/**
 * opencode graph host — the declaring session's wake-up channel.
 * Fixtures and lifecycle are shared from `./graph-host-fixtures.ts`.
 */

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getDataDir } from "../../../../src/cli/paths.ts";
import { GraphStore } from "../../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES, graphStoreRoot } from "../../../../src/graph/store/schema.ts";
import type { ISessionClient } from "../../../../src/platform/ports/session-client.ts";
import {
  callTool,
  declareAndDeliver,
  executionObservation,
  installGraphHostFixture,
  makeContext,
  makeSession,
  NATURAL,
  NATURAL_ENV,
  nodeOf,
  openHost,
  readStatus,
  readStoreRows,
  settleWindow,
  submitDone,
  waitFor,
  waitForStatus,
} from "./graph-host-fixtures.ts";

installGraphHostFixture();

// ── The declaring session's wake-up channel ─────────────────────────────────

/** One prompt the wake-up channel received — the run-notification itself. */
interface NotifiedPrompt {
  readonly sessionID: string;
  readonly text: string;
  readonly agent?: string;
  readonly noReply?: boolean;
}

interface FakeNotifyClient {
  /** The `Pick<ISessionClient, "prompt">` the host installs the channel over. */
  readonly client: Pick<ISessionClient, "prompt">;
  /** Every prompt this channel was asked for, in order. */
  readonly prompts: NotifiedPrompt[];
}

/**
 * The declaring session's wake-up channel, as BOTH entries supply one: the
 * shipped `createGraphNotificationSender` (src/platform/graph-notifications.ts:4-17)
 * calls `prompt(sessionId, { parts, noReply: false })` and reads
 * `result !== null` as delivered, so a recording prompt is the whole observation
 * this channel needs.
 *
 * `result` defaults to an accepted prompt; `null` is the platform REJECTING the
 * send — the answer the sender must report as `false` so the effect is retried.
 */
function makeNotifyClient(result: { id: string } | null = { id: "inbox_1" }): FakeNotifyClient {
  const prompts: NotifiedPrompt[] = [];
  return {
    prompts,
    client: {
      prompt: async (id, options) => {
        prompts.push({
          sessionID: id,
          text: options.parts.map((part) => part.text).join("\n"),
          ...(options.agent === undefined ? {} : { agent: options.agent }),
          ...(options.noReply === undefined ? {} : { noReply: options.noReply }),
        });
        return result;
      },
    },
  };
}

/** One durable `graph-notification` effect row, as the host's store holds it. */
interface NotificationEffect {
  readonly graph_id: string;
  readonly effect_id: string;
  readonly status: string;
  readonly payload: string;
}

/**
 * The notification effects the host's own engine wrote, read from the
 * host-owned store (the same shared connection the host and the engine hold).
 *
 * `status` IS THE DELIVERY ANSWER: `done` only after the channel's `send`
 * answered true (`delivered ? "done" : "pending"`,
 * src/graph/application/graph-notifications.ts:276-278), `pending` while a
 * rejected send waits for its retry, with `payload.attempts` counting the tries.
 */
function notificationEffects(workspace: string): NotificationEffect[] {
  const store = GraphStore.openFile(graphStoreRoot(getDataDir(), workspace));
  try {
    return store.all(
      `SELECT graph_id, effect_id, status, payload FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE kind = 'graph-notification'`,
    ) as unknown as NotificationEffect[];
  } finally {
    store.close();
  }
}

/** The one notification effect a case produced. */
function notificationEffect(workspace: string): NotificationEffect {
  const effects = notificationEffects(workspace);
  if (effects.length !== 1) {
    throw new Error("fixture: expected exactly one notification effect, saw " + String(effects.length));
  }
  return effects[0]!;
}

describe("opencode graph host — the declaring session's wake-up channel", () => {
  it("wakes the DECLARING session with the shipped graph-complete push", async () => {
    const session = makeSession();
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      notifyClient: notify.client,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);

    // THE CHANNEL IS INSTALLED because the entry supplied a wake-up client, and
    // the host says so in its notes (the fourth line).
    expect(host.application.notifications).toBeDefined();
    expect(host.platformNotes).toHaveLength(4);
    expect(host.platformNotes[3]!).toContain("notification channel: installed");

    const delivery = await declareAndDeliver(host, session, workspace);
    // NOTHING IS PUSHED WHILE THE RUN IS MERELY EXECUTING: the channel speaks at
    // a terminal or attention state, not on every store transaction.
    expect(notify.prompts).toEqual([]);

    const submitted = await submitDone(tools, delivery, workspace);
    expect(submitted.decision).toBe("accepted");
    expect(submitted.verdict).toBe("committed");

    // THE FLUSH IS ASYNCHRONOUS — the run's own completion transaction arms it —
    // so the push is POLLED for with a bounded wait, never slept on.
    await waitFor(() => notify.prompts.length === 1, "the graph-complete push");
    const push = notify.prompts[0]!;
    // The DECLARING session is the target, and the payload is the shipped
    // `<system-reminder>[GRAPH COMPLETE] …</system-reminder>` render.
    expect(push.sessionID).toBe("session-parent");
    expect(push.noReply).toBe(false);
    expect(push.text).toContain("[GRAPH COMPLETE]");
    expect(push.text).toContain(delivery.graphId);
    expect(push.text).toContain("graph_status");
    expect(push.text).toContain("<system-reminder>");
    // NOTHING IS SENT TO THE WORKER SESSION: its delivery prompt travelled the
    // SESSION PORT (the one channel the credential travels over), and the worker
    // was handed exactly that one prompt.
    expect(notify.prompts.map((prompt) => prompt.sessionID)).not.toContain(delivery.workerSession);
    expect(session.prompts.map((prompt) => prompt.sessionID)).toEqual([delivery.workerSession]);

    // THE SEND'S OWN ANSWER: a non-null prompt is `true`, and that is what marks
    // the durable effect `done` after ONE attempt.
    await waitFor(
      () => notificationEffects(workspace).some((effect) => effect.status === "done"),
      "the delivered notification effect",
    );
    const effect = notificationEffect(workspace);
    expect(effect.graph_id).toBe(delivery.graphId);
    expect(JSON.parse(effect.payload).attempts).toBe(1);
  });

  it("keeps a REJECTED send pending and retryable without breaking the run or the turn", async () => {
    const session = makeSession();
    // THE PLATFORM REFUSES THE SEND: `prompt` answers null.
    const notify = makeNotifyClient(null);
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      notifyClient: notify.client,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    // The run itself is untouched by the channel: it completes as it always did.
    const submitted = await submitDone(tools, delivery, workspace);
    expect(submitted.verdict).toBe("committed");

    await waitFor(() => notify.prompts.length >= 1, "the first (rejected) delivery attempt");
    await settleWindow();

    // NOT REPORTED AS DELIVERED: the effect is still `pending`, carries its
    // attempt count and a future retry instant — the sender answered false and
    // the engine did NOT hot-loop on it.
    const effect = notificationEffect(workspace);
    expect(effect.status).toBe("pending");
    const state = JSON.parse(effect.payload) as { attempts: number; retryAt: number };
    expect(state.attempts).toBe(1);
    expect(state.retryAt).toBeGreaterThan(0);
    expect(notify.prompts).toHaveLength(1);

    // NO CRASH AND NO DIFFERENT SETTLEMENT: the run is complete, the host is
    // still usable, and awaiting the engine again neither throws nor re-sends.
    const status = await readStatus(tools, delivery.graphId, parent);
    expect(status.phase).toBe("complete");
    expect(nodeOf(status, "solo").outcomeId).toBe("done");
    expect(host.application.notifications).toBeDefined();
    await host.application.notifications!.flush();
    expect(notify.prompts).toHaveLength(1);
    expect(notificationEffect(workspace).status).toBe("pending");
  });

  it("works with NO wake-up channel and reports the channel as not installed", async () => {
    const session = makeSession();
    // NO `notifyClient`: the host installs no notification channel and still runs.
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    expect(host.application.notifications).toBeUndefined();

    // FOUR notes, the first three unchanged and in their own order.
    expect(host.platformNotes).toHaveLength(4);
    expect(host.platformNotes[0]!).toContain("completion channel:");
    expect(host.platformNotes[1]!).toContain("observeExecution read:");
    expect(host.platformNotes[2]!).toContain("cancel port:");
    expect(host.platformNotes[3]!).toContain("notification channel: not installed");
    expect(host.platformNotes[3]!).toContain(
      "so a declared graph's terminal state is only visible through graph_status",
    );

    // The absent channel changes nothing about the run: the same graph settles
    // end to end, and no notification effect is ever written.
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);
    const submitted = await submitDone(tools, delivery, workspace);
    expect(submitted.verdict).toBe("committed");
    const status = await readStatus(tools, delivery.graphId, parent);
    expect(status.phase).toBe("complete");
    expect(notificationEffects(workspace)).toEqual([]);
  });

  it("targets the DECLARING session even when another session merely reads graph_status", async () => {
    const session = makeSession();
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      notifyClient: notify.client,
    });
    const tools = host.createTools();
    const delivery = await declareAndDeliver(host, session, workspace);

    // A THIRD session — neither the declarer nor the dispatched worker — cannot
    // READ the run: a host-attributed graph_status is scoped to the graphs its
    // own session declared. The notification target is the graph's recorded
    // invocation origin, so a read can never move it.
    const observer = makeContext("session-observer", "agent.observer", workspace);
    const refused = await callTool(
      tools,
      "graph_status",
      { graph_id: delivery.graphId, format: "json" },
      observer,
    );
    expect(refused).toContain("Unknown graph in the selected scope");

    // The declaring session still reads its own run.
    const declarer = makeContext("session-parent", "agent.parent", workspace);
    const reading = await readStatus(tools, delivery.graphId, declarer);
    expect(reading.phase).not.toBe("complete");
    expect(nodeOf(reading, "solo").status).toBe("dispatched");

    const submitted = await submitDone(tools, delivery, workspace);
    expect(submitted.verdict).toBe("committed");

    await waitFor(() => notify.prompts.length === 1, "the declaring session's push");
    expect(notify.prompts[0]!.sessionID).toBe("session-parent");
    expect(notify.prompts.map((prompt) => prompt.sessionID)).not.toContain("session-observer");
    expect(notify.prompts.map((prompt) => prompt.sessionID)).not.toContain(delivery.workerSession);
    expect(notify.prompts[0]!.text).toContain("[GRAPH COMPLETE]");
  });
});

// ── Unsettled completions and failed ends ───────────────────────────────────

function notificationIdOf(graphId: string, runId: string, key: string): string {
  return `notify:${createHash("sha256")
    .update(JSON.stringify([graphId, runId, key]))
    .digest("hex")}`;
}

describe("opencode graph host — unsettled-completion attention notices", () => {
  it("records the terminal completed observation and wakes the declaring session with an attention notice when an explicit worker ends normally", async () => {
    const session = makeSession({
      status: () => Promise.resolve({ state: "idle", outcome: "succeeded" }),
    });
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
      notifyClient: notify.client,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);
    expect(notify.prompts).toEqual([]);

    host.noteSessionEnded(delivery.workerSession, "ended");

    // THE DURABLE TERMINAL OBSERVATION: the platform's own reading of the
    // ended session is cached before the completion decision, which is what
    // makes the still-open attempt visible to notification derivation.
    await waitFor(
      () => executionObservation(workspace, delivery.workerSession)?.outcome === "completed",
      "the cached completed execution observation",
    );
    expect(executionObservation(workspace, delivery.workerSession)).toMatchObject({
      outcome: "completed",
      reason: "",
    });

    await waitFor(
      () => notify.prompts.length === 1,
      "the unsettled-completion attention push",
    );
    await waitFor(
      () => notificationEffects(workspace).some((effect) => effect.status === "done"),
      "the delivered attention notification effect",
    );
    const push = notify.prompts[0]!;
    expect(push.sessionID).toBe("session-parent");
    expect(push.noReply).toBe(false);
    expect(push.text).toContain("[GRAPH BLOCKED]");
    expect(push.text).not.toContain("[GRAPH COMPLETE]");
    expect(push.text).toContain(delivery.graphId);
    expect(push.text).toContain('"node_id":"solo"');
    expect(push.text).toContain("no outcome was settled");
    expect(push.text).toContain("the attempt stays open");

    // ONE ATTENTION EFFECT with the documented key identity
    // (`unsettled-completion:<attemptId>`), and a repeat flush neither
    // duplicates nor re-sends it.
    const effect = notificationEffect(workspace);
    expect(effect.status).toBe("done");
    const payload = JSON.parse(effect.payload) as {
      attempts: number;
      notification: {
        kind: string;
        sessionId: string;
        nodeId: string;
        attemptId: string;
        reason: string;
        runId: string;
      };
    };
    expect(payload.notification.kind).toBe("attention");
    expect(payload.notification.sessionId).toBe("session-parent");
    expect(payload.notification.nodeId).toBe("solo");
    expect(payload.notification.attemptId).toBe("solo#1");
    expect(payload.notification.reason).toContain("no outcome was settled");
    expect(payload.notification.reason).toContain("the attempt stays open");
    expect(effect.effect_id).toBe(
      notificationIdOf(delivery.graphId, payload.notification.runId, "unsettled-completion:solo#1"),
    );
    await host.application.notifications!.flush();
    expect(notify.prompts).toHaveLength(1);
    expect(notificationEffects(workspace)).toEqual([effect]);

    // NO FABRICATED SETTLEMENT: the run stays executing, the attempt is open,
    // the dispatch effect stays started, the reservation stays held and no
    // accepted event was written.
    const status = await readStatus(tools, delivery.graphId, parent);
    expect(status.phase).toBe("executing");
    const solo = nodeOf(status, "solo");
    expect(solo.status).toBe("dispatched");
    expect(solo.attemptId).toBe("solo#1");
    expect(solo.outcomeId).toBeUndefined();
    expect(status.decisions ?? []).toEqual([]);
    expect((status.unsettled_effects ?? []).map((item) => item.effectId)).toContain(
      "dispatch:solo#1",
    );
    expect(
      readStoreRows<{ status: string }>(
        workspace,
        `SELECT status FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE graph_id = ? AND effect_id = ? AND kind = 'dispatch'`,
        delivery.graphId,
        "dispatch:solo#1",
      )[0]?.status,
    ).toBe("started");
    expect(
      readStoreRows<{ status: string }>(
        workspace,
        `SELECT status FROM ${GRAPH_STORE_TABLES.budgetReservations} WHERE graph_id = ? AND attempt_id = ?`,
        delivery.graphId,
        "solo#1",
      )[0]?.status,
    ).toBe("reserved");
    expect(
      readStoreRows<Record<string, unknown>>(
        workspace,
        `SELECT * FROM ${GRAPH_STORE_TABLES.acceptedEvents} WHERE graph_id = ?`,
        delivery.graphId,
      ),
    ).toEqual([]);
  });

  it("keeps natural completion on the completion notice and discards any transient attention reminder", async () => {
    const session = makeSession({
      status: () => Promise.resolve({ state: "idle", outcome: "succeeded" }),
    });
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
      notifyClient: notify.client,
      env: NATURAL_ENV,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace, NATURAL);

    host.noteSessionEnded(delivery.workerSession, "ended");

    const status = await waitForStatus(
      (reading) => reading.phase === "complete",
      tools,
      delivery.graphId,
      parent,
      "the natural completion",
    );
    expect(nodeOf(status, "solo").outcomeId).toBe("done");
    await waitFor(
      () => executionObservation(workspace, delivery.workerSession)?.outcome === "completed",
      "the natural completion's terminal observation",
    );
    await waitFor(
      () => notify.prompts.some((prompt) => prompt.text.includes("[GRAPH COMPLETE]")),
      "the graph-complete push",
    );
    await host.application.notifications!.flush();
    await settleWindow();

    // ONLY the completion reminder reached the declaring session: the
    // transient `unsettled-completion:solo#1` attention effect created by the
    // observation write is obsolete once the run completes and is discarded.
    expect(notify.prompts).toHaveLength(1);
    expect(notify.prompts[0]!.sessionID).toBe("session-parent");
    expect(notify.prompts[0]!.text).toContain("[GRAPH COMPLETE]");
    expect(notify.prompts[0]!.text).not.toContain("[GRAPH BLOCKED]");
    expect(notificationEffects(workspace).every((effect) => effect.status === "done")).toBe(true);
    expect(
      readStoreRows<Record<string, unknown>>(
        workspace,
        `SELECT * FROM ${GRAPH_STORE_TABLES.acceptedEvents} WHERE graph_id = ?`,
        delivery.graphId,
      ),
    ).toHaveLength(1);
  });

  it("contains a throwing observation write, logs a warning and still settles a natural completion", async () => {
    const session = makeSession({
      status: () => Promise.resolve({ state: "idle", outcome: "succeeded" }),
    });
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
      notifyClient: notify.client,
      env: NATURAL_ENV,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace, NATURAL);
    vi.spyOn(host.host, "recordExecutionObservation").mockImplementation(() => {
      throw new Error("observation cache unavailable");
    });
    const warn = vi.spyOn(
      (host as unknown as { log: { warn: (...args: unknown[]) => void } }).log,
      "warn",
    );

    host.noteSessionEnded(delivery.workerSession, "ended");

    const status = await waitForStatus(
      (reading) => reading.phase === "complete",
      tools,
      delivery.graphId,
      parent,
      "the natural completion despite the observation-cache failure",
    );
    expect(nodeOf(status, "solo").outcomeId).toBe("done");
    await waitFor(
      () => notify.prompts.some((prompt) => prompt.text.includes("[GRAPH COMPLETE]")),
      "the graph-complete push despite the observation-cache failure",
    );
    expect(warn).toHaveBeenCalledWith(
      "opencode graph host: recording the ended session's execution observation failed",
      expect.objectContaining({
        graphId: delivery.graphId,
        attemptId: "solo#1",
        sessionId: delivery.workerSession,
        error: "observation cache unavailable",
      }),
    );
    expect(notify.prompts).toHaveLength(1);
    expect(notify.prompts[0]!.text).toContain("[GRAPH COMPLETE]");
    expect(notify.prompts[0]!.text).not.toContain("[GRAPH BLOCKED]");
  });

  it("keeps a failed end on the failed-execution path without an unsettled-completion notice", async () => {
    const session = makeSession({
      status: () => Promise.resolve({ state: "idle", outcome: "failed" }),
    });
    const notify = makeNotifyClient();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
      notifyClient: notify.client,
    });
    const complete = vi.spyOn(host.host, "complete");
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    host.noteSessionEnded(delivery.workerSession, "ended");

    const status = await waitForStatus(
      (reading) => (reading.decisions ?? []).some((decision) => decision.command === "failure"),
      tools,
      delivery.graphId,
      parent,
      "the failure decision for the failed end",
    );
    expect(complete).not.toHaveBeenCalled();
    await waitFor(
      () => executionObservation(workspace, delivery.workerSession)?.outcome === "failed",
      "the cached failed execution observation",
    );
    const observation = executionObservation(workspace, delivery.workerSession);
    expect(observation?.reason).toContain("failed");

    await waitFor(() => notify.prompts.length === 1, "the failed-attempt attention push");
    await host.application.notifications!.flush();
    await settleWindow();
    const push = notify.prompts[0]!;
    expect(push.sessionID).toBe("session-parent");
    expect(push.text).toContain("[GRAPH BLOCKED]");
    expect(push.text).not.toContain("no outcome was settled");
    expect(push.text).toContain("failure");
    expect(push.text).toContain("The run continues");
    const effect = notificationEffect(workspace);
    const payload = JSON.parse(effect.payload) as {
      notification: { kind: string; runId: string; nodeId: string; attemptId: string; reason: string };
    };
    expect(payload.notification.kind).toBe("attention");
    expect(payload.notification.nodeId).toBe("solo");
    expect(payload.notification.attemptId).toBe("solo#1");
    expect(effect.effect_id).toBe(
      notificationIdOf(delivery.graphId, payload.notification.runId, "stopped:solo#1:failure"),
    );
    expect(nodeOf(status, "solo").status).toBe("dispatched");
    expect(status.phase).toBe("executing");
  });
});
