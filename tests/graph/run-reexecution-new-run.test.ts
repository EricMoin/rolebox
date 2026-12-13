/**
 * Terminal-graph re-execution — a NEW run, run-scoped reads and the superseded-run store fence (split from run-reexecution.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  ORDER_AT,
  childSessionOf,
  cleanupReexecTempDirs,
  control,
  nodeEntryOf,
  openReexecFixture,
  settleWork,
  withStore,
  type ReexecFixture,
} from "./run-reexecution-fixture.ts";

afterEach(() => {
  cleanupReexecTempDirs();
});

/**
 * Open the shipped fixture with a platform-confirmed cancel and a run-scoped
 * retry: the first run is CLOSED (stopped attempt `work#1`, unsettled dispatch
 * effect) and the successor run is CURRENT (`work#2`). Each store-fence case
 * below owns a fresh copy of this scenario through this shared helper.
 */
async function openSupersededRunFixture() {
  const fixture = await openReexecFixture({ cancelling: true });
  try {
    // A run closed by a platform-CONFIRMED cancel: its dispatch effect stays
    // UNSETTLED (a cancel never rewinds one) and the re-execution is allowed,
    // so the closed run holds an effect a late writer could still try to move.
    // The cancel also left a STOPPING decision on `work#1` — the attempt the
    // late acceptance below targets — so the store names that attempt-level
    // fact first; the RUN fence is what refuses the effect transition, and it
    // has its own cases (the successor-armed chain and the reserved pre-run
    // generation) where the attempt carries no stopping decision.
    const cancelled = await control(fixture, {
      graph_id: fixture.graphId,
      command: "cancel",
      reason: "stop it",
    });
    expect(cancelled.kind).toBe("applied");
    const ordered = await control(fixture, {
      graph_id: fixture.graphId,
      command: "retry",
      reason: "re-run it",
    });
    expect(ordered.kind).toBe("applied");
    const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
    expect(runs.map((run) => run.runSeq)).toEqual([1, 2]);
    const firstRunId = runs[0]?.runId ?? "";
    const secondRunId = runs[1]?.runId ?? "";
    const firstRevision = runs[0]?.planRevision ?? "";
    const oldState = withStore(fixture, (store) =>
      store.readGraphStateOf(fixture.graphId, firstRunId),
    );
    return { fixture, firstRunId, secondRunId, firstRevision, oldState };
  } catch (error) {
    fixture.host.close();
    throw error;
  }
}

describe("terminal-graph re-execution — a NEW run", () => {
  it("orders a successor run for a COMPLETE run, closes it, and the shipped follow-up mints the new run", async () => {
    const fixture = await openReexecFixture();
    try {
      expect(await settleWork(fixture, "work#1")).toBe("accepted");
      const firstRunId = withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId);
      if (firstRunId === undefined) throw new Error("fixture: the run was not minted");
      const firstState = withStore(fixture, (store) =>
        store.readGraphState(fixture.graphId),
      );

      const answer = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "re-run the whole graph",
      });

      expect(answer.kind).toBe("applied");
      expect(answer.command).toBe("retry");
      // A RUN-SCOPED retry acts on the RUN, mints no attempt itself, and records the
      // order with no successor yet: the successor is the follow-up's work.
      expect(answer.scope).toBe("run");
      expect(answer.minted).toEqual([]);
      expect(answer.runControl?.command).toBe("retry");
      expect(answer.reexecution?.fromRunId).toBe(firstRunId);
      expect(answer.reexecution?.order.reason).toBe("re-run the whole graph");
      expect(answer.reexecution?.order.successorRunId).toBeUndefined();

      const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
      expect(runs.map((run) => run.runSeq)).toEqual([1, 2]);
      const [first, second] = runs;
      expect(first?.runId).toBe(firstRunId);
      // THE OLD RUN IS CLOSED BY THE ORDER (first-wins: a cancel's fact is never replaced).
      expect(withStore(fixture, (store) => store.runs.readRunControlOf(fixture.graphId, firstRunId))?.command).toBe(
        "retry",
      );
      // THE ORDER IS CONSUMED EXACTLY ONCE, and names its successor.
      expect(
        withStore(fixture, (store) => store.runs.readReexecution(fixture.graphId, firstRunId))
          ?.successorRunId,
      ).toBe(second?.runId);
      expect(second?.planRevision).toBe(first?.planRevision);

      // THE SUCCESSOR IS A NEW RUN: its own identity, its own state snapshot, and an
      // attempt sequence that CONTINUES the graph-wide counter.
      expect(nodeEntryOf(fixture, second?.runId ?? "", "work")).toMatchObject({
        status: "dispatched",
        attemptId: "work#2",
        attemptSeq: 2,
      });
      // THE OLD RUN'S STATE IS UNTOUCHED, and the old receipt and accepted event are
      // still readable under the old run's own id.
      const oldState = withStore(fixture, (store) =>
        store.readGraphStateOf(fixture.graphId, firstRunId),
      );
      expect(oldState).toEqual(firstState);
      expect(nodeEntryOf(fixture, firstRunId, "work")).toMatchObject({
        status: "settled",
        attemptId: "work#1",
        outcomeId: "done",
      });
      expect(withStore(fixture, (store) => store.acceptedEvents(fixture.graphId))).toEqual([
        expect.objectContaining({ attemptId: "work#1", outcomeId: "done" }),
      ]);

      // THE OLD ATTEMPT'S SEMANTICS CANNOT BE REWRITTEN: its credential no longer
      // resolves (the run path reads the CURRENT run's state), so nothing can settle
      // the attempt the old run already accounted for.
      const oldCredential = fixture.dispatched.find(
        (request) => request.attemptId === "work#1",
      )?.credential;
      if (oldCredential === undefined) throw new Error("fixture: no dispatch for work#1");
      const stale = JSON.parse(
        String(
          await fixture.tools.graph_submit_outcome.execute(
            {
              graph_id: fixture.graphId,
              node_id: "work",
              outcome_id: "done",
              credential: oldCredential,
            },
            fixture.contextOf(childSessionOf("work#1"), "agent.work"),
          ),
        ),
      ) as { readonly decision?: string; readonly refusals?: readonly { readonly code: string }[] };
      expect(stale.decision).toBeUndefined();
      expect(stale.refusals?.map((refusal) => refusal.code)).toEqual(["credential-unknown"]);

      // AND THE SUCCESSOR IS LIVE: its worker settles the new attempt.
      expect(await settleWork(fixture, "work#2")).toBe("accepted");
    } finally {
      fixture.host.close();
    }
  });

  it("scopes the effect and control reads to ONE run when a graph has TWO (G3)", async () => {
    const fixture = await openReexecFixture({ cancelling: true });
    try {
      // A cancelled (platform-CONFIRMED) run: its dispatch effect stays unsettled —
      // a cancel never rewinds one — but the confirmed cancellation accounts for the
      // external execution, so a re-execution may proceed.
      const cancelled = await control(fixture, {
        graph_id: fixture.graphId,
        command: "cancel",
        reason: "stop it",
      });
      expect(cancelled.kind).toBe("applied");
      const firstRunId = withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId);
      if (firstRunId === undefined) throw new Error("fixture: the run was not minted");

      const ordered = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "re-run it",
      });
      expect(ordered.kind).toBe("applied");
      expect(ordered.scope).toBe("run");
      const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
      expect(runs.map((run) => run.runSeq)).toEqual([1, 2]);
      const secondRunId = runs[1]?.runId ?? "";

      // A RUN-WIDE stop ON the successor run, so the run-level control read has a
      // fact to scope in BOTH directions instead of two empty lists. A
      // node-scoped `failure`/`timeout` claims NO run control fact (P3 item 1),
      // so it could not put one here.
      const stoppedAgain = await control(fixture, {
        graph_id: fixture.graphId,
        command: "budget-stop",
        reason: "the successor's budget is spent",
      });
      expect(stoppedAgain.kind).toBe("applied");
      expect(stoppedAgain.scope).toBe("run");

      withStore(fixture, (store) => {
        // EFFECTS ARE RUN-SCOPED. The old run still holds its unsettled dispatch (a
        // cancelled execution's effect is never rewound), and the CURRENT run's read
        // does NOT answer with it.
        expect(
          store.pendingEffects(fixture.graphId).map((effect) => effect.runId),
        ).toEqual([secondRunId]);
        expect(
          store.pendingEffects(fixture.graphId).map((effect) => effect.effectId),
        ).toEqual(["dispatch:work#2"]);
        expect(
          store.pendingEffects(fixture.graphId, firstRunId).map((effect) => effect.effectId),
        ).toEqual(["dispatch:work#1"]);
        // CONTROL DECISIONS ARE RUN-SCOPED, in both directions.
        expect(
          store.runs.controlDecisions(fixture.graphId).map((decision) => decision.runId),
        ).toEqual([secondRunId]);
        expect(
          store.runs.controlDecisions(fixture.graphId).map((decision) => decision.command),
        ).toEqual(["budget-stop"]);
        expect(
          store.runs
            .controlDecisions(fixture.graphId, firstRunId)
            .map((decision) => decision.command),
        ).toEqual(["cancel"]);
        // THE RUN-LEVEL FACTS ARE RUN-SCOPED TOO, and the state reads follow.
        expect(store.runs.readRunControl(fixture.graphId)?.command).toBe("budget-stop");
        expect(store.runs.readRunControlOf(fixture.graphId, firstRunId)?.command).toBe("cancel");
        expect(store.readGraphState(fixture.graphId)?.runId).toBe(secondRunId);
        expect(store.readGraphStateOf(fixture.graphId, firstRunId)?.runId).toBe(firstRunId);
      });
    } finally {
      fixture.host.close();
    }
  });

  it("refuses an acceptance for a SUPERSEDED run's stopped attempt at the STORE and writes no receipt or accepted event", async () => {
    const { fixture, firstRunId, firstRevision } = await openSupersededRunFixture();
    try {
      withStore(fixture, (store) => {
        // A CLOSED RUN ACCEPTS NOTHING — and neither does a STOPPED ATTEMPT. The
        // batch's attempt is work#1, which the closing cancel stopped, so the
        // store answers with the ATTEMPT's own fact (the verdict carries the
        // decision, and its runId still names run 1): no receipt, no accepted
        // event, no accepted result.
        const verdict = store.commitAccepted({
          receipt: {
            graphId: fixture.graphId,
            attemptId: "work#1",
            submissionId: "submission:superseded-run",
            planRevision: firstRevision,
            proposalDigest: "digest:superseded-run",
            decision: "accepted",
            committedAt: ORDER_AT,
          },
          acceptedEvent: {
            graphId: fixture.graphId,
            attemptId: "work#1",
            submissionId: "submission:superseded-run",
            planRevision: firstRevision,
            outcomeId: "done",
            acceptedAt: ORDER_AT,
          },
        });
        expect(verdict.kind).toBe("attempt-stopped");
        if (verdict.kind !== "attempt-stopped") throw new Error("fixture: expected attempt-stopped");
        expect(verdict.decision.attemptId).toBe("work#1");
        expect(verdict.decision.command).toBe("cancel");
        expect(verdict.decision.runId).toBe(firstRunId);
        expect(verdict.reason).toContain("work#1");
        expect(verdict.reason).toContain("cancel");
        expect(
          store.lookupReceipt({
            graphId: fixture.graphId,
            attemptId: "work#1",
            submissionId: "submission:superseded-run",
          }),
        ).toBeUndefined();
        expect(store.acceptedEvents(fixture.graphId)).toEqual([]);
        expect(store.readAcceptedResult(fixture.graphId, "work#1")).toBeUndefined();
      });
    } finally {
      fixture.host.close();
    }
  });

  it("refuses a SUPERSEDED run's effect transition by name and keeps its effect row", async () => {
    const { fixture, firstRunId, secondRunId } = await openSupersededRunFixture();
    try {
      withStore(fixture, (store) => {
        // A SUPERSEDED RUN'S EFFECTS ARE IMMUTABLE TOO. The transition is
        // refused by name (naming both runs), and the row keeps the status it
        // had — an abandoned execution stays VISIBLE instead of being settled on
        // the successor's behalf.
        const transition = store.markEffectDone(fixture.graphId, "dispatch:work#1");
        expect(transition.kind).toBe("refused");
        if (transition.kind !== "refused") throw new Error("fixture: expected refused");
        expect(transition.effect.status).toBe("started");
        expect(transition.reason).toContain(firstRunId);
        expect(transition.reason).toContain(secondRunId);
        expect(
          store.pendingEffects(fixture.graphId, firstRunId).map((effect) => [
            effect.effectId,
            effect.status,
          ]),
        ).toEqual([["dispatch:work#1", "started"]]);
      });
    } finally {
      fixture.host.close();
    }
  });

  it("keeps the closed run untouched while the CURRENT run's attempt and effect still move", async () => {
    const { fixture, firstRunId, secondRunId, firstRevision, oldState } =
      await openSupersededRunFixture();
    try {
      withStore(fixture, (store) => {
        // THE FENCE IS SCOPED, NOT BLANKET: the CURRENT run's attempt still
        // commits and its own effect still transitions.
        const successor = store.commitAccepted({
          receipt: {
            graphId: fixture.graphId,
            attemptId: "work#2",
            submissionId: "submission:current-run",
            planRevision: firstRevision,
            proposalDigest: "digest:current-run",
            decision: "accepted",
            committedAt: ORDER_AT + 1,
          },
          acceptedEvent: {
            graphId: fixture.graphId,
            attemptId: "work#2",
            submissionId: "submission:current-run",
            planRevision: firstRevision,
            outcomeId: "done",
            acceptedAt: ORDER_AT + 1,
          },
        });
        expect(successor.kind).toBe("committed");
        expect(store.markEffectDone(fixture.graphId, "dispatch:work#2").kind).toBe(
          "transitioned",
        );
      });

      // THE CLOSED RUN IS EXACTLY WHAT IT WAS: its state snapshot, its control
      // fact, its effect and (no) receipts. Only the CURRENT run moved.
      expect(
        withStore(fixture, (store) => store.readGraphStateOf(fixture.graphId, firstRunId)),
      ).toEqual(oldState);
      expect(
        withStore(
          fixture,
          (store) => store.runs.readRunControlOf(fixture.graphId, firstRunId)?.command,
        ),
      ).toBe("cancel");
      expect(withStore(fixture, (store) => store.readGraphState(fixture.graphId)?.runId)).toBe(
        secondRunId,
      );
    } finally {
      fixture.host.close();
    }
  });

  it("refuses a run-scoped retry while the run is STILL EXECUTING, and writes nothing", async () => {
    const fixture = await openReexecFixture();
    try {
      const answer = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "too early",
      });
      expect(answer.kind).toBe("refused");
      expect(answer.refusals?.[0]?.code).toBe("run-not-terminal");
      expect(answer.refusals?.[0]?.message).toContain("node-scoped");
      const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
      expect(runs).toHaveLength(1);
      expect(
        withStore(fixture, (store) =>
          store.runs.readReexecution(fixture.graphId, runs[0]?.runId ?? ""),
        ),
      ).toBeUndefined();
    } finally {
      fixture.host.close();
    }
  });

  it("refuses a run-scoped retry while an external execution's fate is UNKNOWN, and names it", async () => {
    // No cancel port: the trusted cancel is durable but the platform never confirmed
    // it, so the execution it targets may still be live.
    const fixture = await openReexecFixture();
    try {
      const cancelled = await control(fixture, {
        graph_id: fixture.graphId,
        command: "cancel",
        reason: "stop it",
      });
      expect(cancelled.kind).toBe("applied");
      const answer = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "re-run it anyway",
      });
      expect(answer.kind).toBe("refused");
      expect(answer.refusals?.[0]?.code).toBe("run-has-unsettled-effects");
      expect(answer.refusals?.[0]?.message).toContain("dispatch:work#1");
      // NOTHING WAS WRITTEN: no order, no successor run.
      expect(withStore(fixture, (store) => store.runs.runsOf(fixture.graphId))).toHaveLength(1);
      const runId = withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId) ?? "";
      expect(
        withStore(fixture, (store) => store.runs.readReexecution(fixture.graphId, runId)),
      ).toBeUndefined();
    } finally {
      fixture.host.close();
    }
  });
});
