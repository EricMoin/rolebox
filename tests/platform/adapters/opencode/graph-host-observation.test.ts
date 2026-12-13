/**
 * opencode graph host — observation outcomes, degradation and a session's own
 * activity state/outcome. Fixtures and lifecycle are shared from
 * `./graph-host-fixtures.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  opencodeGraphSessionPort,
  opencodeSessionStatusState,
} from "../../../../src/platform/adapters/opencode/graph-host.ts";
import type { ISessionClient } from "../../../../src/platform/ports/session-client.ts";
import type { SessionStatus } from "../../../../src/session/types.ts";
import {
  awaiting,
  declareAndDeliver,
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

// ── Ends are not completions ────────────────────────────────────────────────

describe("opencode graph host — an end is never a completion", () => {
  it("records a wait-reported end and settles nothing through it", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    // The platform's own wait is the completion channel this host armed; the
    // watch port answers `watching` because there IS something to look at.
    expect(host.watchCompletion(awaiting(delivery.workerSession), () => {})).toBe("watching");
    session.endTurn(delivery.workerSession);
    await waitFor(
      () => host.observeExecution({ executionId: delivery.workerSession }).kind === "completed",
      "the wait-reported end",
    );
    await settleWindow();

    // AN END IS NOT AN OUTCOME: no submission arrived, so the plan settled
    // nothing and the node is still dispatched.
    const status = await readStatus(tools, delivery.graphId, parent);
    expect(nodeOf(status, "solo").status).toBe("dispatched");
    expect(nodeOf(status, "solo").outcomeId).toBeUndefined();
    expect(status.phase).not.toBe("complete");
  });

  it("answers an errored end with failure and never a successful settlement", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, { sessionEndFeed: true });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    host.noteSessionEnded(delivery.workerSession, "errored");
    const observation = host.observeExecution({ executionId: delivery.workerSession });
    expect(observation.kind).toBe("failed");
    if (observation.kind !== "failed") throw new Error("fixture: expected a failed reading");
    expect(observation.reason).toContain("session.error");

    // The completion bridge this end triggers cannot round it into an outcome.
    // `kind: "settled"` only means the bridge HANDED the completion fact over
    // (src/graph/host/completion-bridge.ts:167-172); the settlement's own answer
    // is the plan's, and an explicit-completion node pins no natural mapping, so
    // it is REFUSED and nothing is written. The same call is asked directly here
    // so the report is deterministic.
    const report = await host.host.complete(delivery.graphId, "solo#1");
    if (report.kind !== "settled") {
      throw new Error("fixture: the bridge did not hand the completion over (" + report.kind + ")");
    }
    expect(report.settlement.kind).toBe("refused");
    await settleWindow();

    const status = await readStatus(tools, delivery.graphId, parent);
    expect(nodeOf(status, "solo").status).toBe("dispatched");
    expect(nodeOf(status, "solo").outcomeId).toBeUndefined();
  });
});

// ── Explicit degradation ────────────────────────────────────────────────────

describe("opencode graph host — explicit degradation", () => {
  it("answers unsupported, unknown and never completed when the platform cannot tell", async () => {
    const session = makeSession({ noWait: true, noStatus: true, noInterrupt: true });
    const { host } = openHost(session, { sessionEndFeed: false });

    // No wait and no session-end feed: nothing can watch this execution.
    expect(host.watchCompletion(awaiting("ses_unwatched"), () => {})).toBe("unsupported");
    // No status call at all: the read names the missing call.
    const unknown = host.observeExecution({ executionId: "ses_unread" });
    expect(unknown.kind).toBe("unknown");
    if (unknown.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(unknown.reason).toContain("no session status read");

    // The notes say which capabilities were degraded, one line each.
    const notes = host.platformNotes.join(" | ");
    expect(notes).toContain("completion channel: NONE");
    expect(notes).toContain("observeExecution read: none");
    expect(notes).toContain("cancel port: NOT installed");
  });

  it("keeps an event-fed host watching when it has no wait call", () => {
    const { host } = openHost(makeSession({ noWait: true }), { sessionEndFeed: true });
    expect(host.watchCompletion(awaiting("ses_event_fed"), () => {})).toBe("watching");
    // An end already recorded is answered `watching` and the callback is
    // delivered on a microtask, not synchronously.
    const seen: string[] = [];
    host.noteSessionEnded("ses_event_fed", "ended");
    expect(host.watchCompletion(awaiting("ses_event_fed"), () => seen.push("ended"))).toBe("watching");
    expect(seen).toEqual([]);
    return Promise.resolve().then(() => {
      expect(seen).toEqual(["ended"]);
    });
  });

  it("never rounds an idle session into a completion", async () => {
    const session = makeSession({ status: () => Promise.resolve({ state: "idle" }) });
    const { host } = openHost(session, { sessionEndFeed: true });
    // The first question starts the read (this port is synchronous, the read is
    // not) and answers `unknown` — never `completed`.
    expect(host.observeExecution({ executionId: "ses_idle" }).kind).toBe("unknown");
    await settleWindow();
    const reading = host.observeExecution({ executionId: "ses_idle" });
    expect(reading.kind).toBe("unknown");
    if (reading.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(reading.reason).toContain("idle");
    expect(reading.reason).toContain("NOT that the attempt reached a declared outcome");
  });

  it("reports a busy status as running and a missing status as unknown", async () => {
    const busy = openHost(makeSession({ status: () => Promise.resolve({ state: "busy" }) }), { sessionEndFeed: true });
    expect(busy.host.observeExecution({ executionId: "ses_busy" }).kind).toBe("unknown");
    await settleWindow();
    expect(busy.host.observeExecution({ executionId: "ses_busy" }).kind).toBe("running");

    const retry = openHost(makeSession({ status: () => Promise.resolve({ state: "retry" }) }), { sessionEndFeed: true });
    await settleWindow();
    await settleWindow();
    retry.host.observeExecution({ executionId: "ses_retry" });
    await settleWindow();
    expect(retry.host.observeExecution({ executionId: "ses_retry" }).kind).toBe("running");

    const absent = openHost(makeSession({ status: () => Promise.resolve(null) }), { sessionEndFeed: true });
    await settleWindow();
    absent.host.observeExecution({ executionId: "ses_absent" });
    await settleWindow();
    const reading = absent.host.observeExecution({ executionId: "ses_absent" });
    expect(reading.kind).toBe("unknown");
    if (reading.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(reading.reason).toContain("names no status");
  });

  it("carries the thrown text of a failed status read and settles nothing", async () => {
    const throwing = openHost(
      makeSession({
        status: () => {
          throw new Error("the status surface is gone");
        },
      }),
      { sessionEndFeed: true },
    );
    const thrown = throwing.host.observeExecution({ executionId: "ses_throwing" });
    expect(thrown.kind).toBe("unknown");
    if (thrown.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(thrown.reason).toContain("the status surface is gone");

    const rejecting = openHost(
      makeSession({ status: () => Promise.reject(new Error("the status read exploded")) }),
      { sessionEndFeed: true },
    );
    expect(rejecting.host.observeExecution({ executionId: "ses_rejecting" }).kind).toBe("unknown");
    await settleWindow();
    const rejected = rejecting.host.observeExecution({ executionId: "ses_rejecting" });
    expect(rejected.kind).toBe("unknown");
    if (rejected.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(rejected.reason).toContain("the status read exploded");
  });
});

// ── The session's own reading ───────────────────────────────────────────────

/**
 * The v1 shape the graph host's port actually reads: the canonical
 * `SessionStatus` map behind `ISessionClient.status`
 * (src/session/types.ts:141-150). Only the member this case reaches is
 * implemented, and the cast is the same documented crossing the other partial
 * fixtures in this file make.
 */
function makeV1StatusClient(status: () => Promise<SessionStatus | null>): ISessionClient {
  return { status } as unknown as ISessionClient;
}

describe("opencode graph host — a session's own activity state and outcome", () => {
  it("reads a FRESH busy/retry event state as running where no read names a state", () => {
    const { host } = openHost(makeSession({ status: () => Promise.resolve(null) }), {
      sessionEndFeed: true,
    });
    // BEFORE: the read names no state and no event has arrived, so the host
    // cannot tell — `unknown`, never `running` and never `completed`.
    const before = host.observeExecution({ executionId: "ses_event_state" });
    expect(before.kind).toBe("unknown");

    host.noteSessionStatus("ses_event_state", "busy");
    const busy = host.observeExecution({ executionId: "ses_event_state" });
    expect(busy.kind).toBe("running");

    host.noteSessionStatus("ses_event_state", "retry");
    const retry = host.observeExecution({ executionId: "ses_event_state" });
    expect(retry.kind).toBe("running");
  });

  it("never rounds an idle EVENT state into a completion", () => {
    const { host } = openHost(makeSession({ status: () => Promise.resolve(null) }), {
      sessionEndFeed: true,
    });
    host.noteSessionStatus("ses_event_idle", "idle");
    const reading = host.observeExecution({ executionId: "ses_event_idle" });
    expect(reading.kind).toBe("unknown");
    if (reading.kind !== "unknown") throw new Error("fixture: expected an unknown reading");
    expect(reading.reason).toContain("idle");
    expect(reading.reason).toContain("NOT that the attempt reached a declared outcome");
  });

  it("reads the session's terminal outcome: succeeded completes, failed and interrupted fail", async () => {
    const succeeded = openHost(
      makeSession({ status: () => Promise.resolve({ state: "idle", outcome: "succeeded" }) }),
      { sessionEndFeed: true },
    );
    // The port is synchronous and the read is not: the FIRST question starts it
    // and answers `unknown`, which is why the reading is asked for again.
    expect(succeeded.host.observeExecution({ executionId: "ses_succeeded" }).kind).toBe("unknown");
    await settleWindow();
    const completed = succeeded.host.observeExecution({ executionId: "ses_succeeded" });

    const failed = openHost(
      makeSession({ status: () => Promise.resolve({ state: "idle", outcome: "failed" }) }),
      { sessionEndFeed: true },
    );
    failed.host.observeExecution({ executionId: "ses_failed" });
    await settleWindow();
    const failure = failed.host.observeExecution({ executionId: "ses_failed" });

    const interrupted = openHost(
      makeSession({ status: () => Promise.resolve({ state: "idle", outcome: "interrupted" }) }),
      { sessionEndFeed: true },
    );
    interrupted.host.observeExecution({ executionId: "ses_interrupted" });
    await settleWindow();
    const stopped = interrupted.host.observeExecution({ executionId: "ses_interrupted" });

    expect(completed.kind).toBe("completed");
    expect(failure.kind).toBe("failed");
    expect(stopped.kind).toBe("failed");
    if (failure.kind !== "failed" || stopped.kind !== "failed") {
      throw new Error("fixture: expected two failed readings");
    }
    // THE PLATFORM'S OWN WORD IS CARRIED, and a failure is never a settlement.
    expect(failure.reason).toContain("failed");
    expect(stopped.reason).toContain("interrupted");
    expect(stopped.reason).not.toContain("settled");
  });

  it("reports a session that ends with a failing outcome as a FAILED attempt", async () => {
    const session = makeSession({
      status: () => Promise.resolve({ state: "idle", outcome: "failed" }),
    });
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);
    // The platform's reading is a FAILURE, not a completion — idle alone would
    // be neither.
    expect(host.observeExecution({ executionId: delivery.workerSession }).kind).not.toBe("completed");

    host.noteSessionEnded(delivery.workerSession, "ended");

    // THE CONTROL-VISIBLE FACT: a `failure` decision recorded on THIS attempt,
    // carrying the platform's own word. Nothing here is read off private state.
    const decided = await waitForStatus(
      (reading) => (reading.decisions ?? []).some((decision) => decision.command === "failure"),
      tools,
      delivery.graphId,
      parent,
      "the failure decision for the ended session",
    );
    const decision = (decided.decisions ?? []).find((entry) => entry.command === "failure");
    if (decision === undefined) throw new Error("fixture: no failure decision was recorded");
    expect(decision.nodeId).toBe("solo");
    expect(decision.attemptId).toBe("solo#1");
    expect(decision.reason).toContain("failed");
    // A FAILED ATTEMPT IS NOT A SETTLED NODE: the failure ends the attempt and
    // the node stays visible, with no outcome ever invented for it.
    expect(nodeOf(decided, "solo").status).toBe("dispatched");
    expect(nodeOf(decided, "solo").outcomeId).toBeUndefined();
    // The dispatch effect was CLAIMED by the failure instead of being left for a
    // completion that never came.
    expect((decided.unsettled_effects ?? []).map((effect) => effect.effectId)).not.toContain(
      "dispatch:solo#1",
    );
  });

  it("keeps the completion path — and records no failure — for a normal end", async () => {
    const session = makeSession();
    const { host, workspace } = openHost(session, {
      sessionEndFeed: true,
      sessionOutcomeRead: true,
    });
    const tools = host.createTools();
    const parent = makeContext("session-parent", "agent.parent", workspace);
    const delivery = await declareAndDeliver(host, session, workspace);

    // THE PLATFORM'S OWN TURN-END SIGNAL (v2's `ctx.session.wait`), not a
    // synthesized end.
    session.endTurn(delivery.workerSession);
    await waitFor(
      () => host.observeExecution({ executionId: delivery.workerSession }).kind === "completed",
      "the observed end",
    );
    await settleWindow();

    const status = await readStatus(tools, delivery.graphId, parent);
    // NO FAILURE DECISION: the end went down the completion path, whose result is
    // the PLAN's — an explicit-completion node refuses it (pinned by the cases
    // above), so nothing is settled and nothing is invented.
    expect((status.decisions ?? []).filter((entry) => entry.command === "failure")).toEqual([]);
    expect(nodeOf(status, "solo").status).toBe("dispatched");
    expect(nodeOf(status, "solo").outcomeId).toBeUndefined();
    // The dispatch effect is still awaiting a settlement nobody claimed.
    expect((status.unsettled_effects ?? []).map((effect) => effect.effectId)).toContain(
      "dispatch:solo#1",
    );
  });

  it("keeps v1 state-only: a canonical status yields a state and never an outcome", async () => {
    // THE v1 SDK's `Session` HAS NO TERMINAL OUTCOME
    // (node_modules/@opencode-ai/sdk/dist/gen/types.gen.d.ts:465-492 — id,
    // projectID, directory, parentID, summary, share, title, version, time,
    // revert), so v1 stays state-only and nothing here invents an outcome.
    const port = opencodeGraphSessionPort(
      makeV1StatusClient(() => Promise.resolve<SessionStatus>({ type: "busy" })),
    );
    const reading = await port.status?.({ sessionID: "ses_v1" });
    expect(reading).toEqual({ state: "busy" });
    expect(reading !== null && reading !== undefined && "outcome" in reading).toBe(false);

    // THE ONE READER BOTH ENTRIES SHARE reads v1's own payload shape
    // (`properties.status` = `{ type: "busy" } | { type: "retry", … } |
    // { type: "idle" }`, …/sdk/dist/gen/types.gen.d.ts:406-412) and ignores
    // anything else, so an unrecognised state changes nothing.
    expect(opencodeSessionStatusState({ type: "idle" })).toBe("idle");
    expect(opencodeSessionStatusState({ type: "retry", attempt: 1, message: "m", next: 2 })).toBe(
      "retry",
    );
    expect(opencodeSessionStatusState({ type: "something-new" })).toBeUndefined();
    expect(opencodeSessionStatusState(undefined)).toBeUndefined();

    // AND THE HOST READS THAT STATE AS RUNNING — never `completed`, which no v1
    // read could justify.
    const { host } = openHost(makeSession({ status: () => Promise.resolve(reading ?? null) }), {
      sessionEndFeed: true,
    });
    host.observeExecution({ executionId: "ses_v1" });
    await settleWindow();
    const observed = host.observeExecution({ executionId: "ses_v1" });
    expect(observed.kind).toBe("running");
    expect(host.platformNotes.join(" | ")).toContain("no terminal-outcome read is installed");
  });
});
