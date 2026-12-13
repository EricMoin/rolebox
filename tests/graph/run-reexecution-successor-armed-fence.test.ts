/**
 * Run fence for a SUCCESSOR-ARMED effect in an A→B chain (split from run-reexecution.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  CHAIN,
  ORDER_AT,
  cleanupReexecTempDirs,
  control,
  openReexecFixture,
  settleWork,
  withStore,
} from "./run-reexecution-fixture.ts";
import { join } from "node:path";

afterEach(() => {
  cleanupReexecTempDirs();
});

// ── The successor-armed effect: every run fence joins its OWN attempt ───────
//
// The three run-scoped fences join an attempt to ITS dispatch effect. In a chain the
// effect that exists for the armed attempt was decided by a DIFFERENT, already settled
// attempt, so a row that carried the feeder's id would be invisible to every one of
// them: the re-execution would proceed over a possibly-live execution and a closed run
// would accept the armed attempt's result. These cases drive the chain shape the solo
// graph cannot produce.

describe("the run fence holds for a SUCCESSOR-ARMED effect (an A→B chain)", () => {
  it("refuses a run-scoped retry while B's first execution is live and unconfirmed, naming its OWN attempt", async () => {
    // No cancel port: the trusted cancel is durable but the platform never confirmed it,
    // so \`review#2\` may still be live.
    const fixture = await openReexecFixture({ declaration: CHAIN });
    try {
      expect(await settleWork(fixture, "work#1")).toBe("accepted");
      // Settling \`work#1\` ARMED \`review#2\` and the host delivered it.
      expect(fixture.dispatched.map((request) => request.attemptId)).toEqual([
        "work#1",
        "review#2",
      ]);
      const runId =
        withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId) ?? "";

      // THE ARMED EFFECT CARRIES THE ARMED ATTEMPT. This is the column every fence
      // joins on, and it must name the execution the effect id names — NOT the settled
      // feeder whose acceptance decided to arm it.
      withStore(fixture, (store) => {
        const armed = store
          .pendingEffects(fixture.graphId, runId)
          .find((effect) => effect.effectId === "dispatch:review#2");
        expect(armed?.attemptId).toBe("review#2");
        expect(armed?.status).toBe("started");
      });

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
      // THE ARMED EXECUTION IS NAMED, by its own effect id and its own attempt.
      expect(answer.refusals?.[0]?.message).toContain("dispatch:review#2");
      expect(answer.refusals?.[0]?.message).toContain("attempt review#2");
      // NOTHING WAS WRITTEN: no order, no successor run, no second dispatch.
      expect(
        withStore(fixture, (store) => store.runs.runsOf(fixture.graphId).map((run) => run.runSeq)),
      ).toEqual([1]);
      expect(
        withStore(fixture, (store) => store.runs.readReexecution(fixture.graphId, runId)),
      ).toBeUndefined();
      expect(fixture.dispatched.map((request) => request.attemptId)).toEqual([
        "work#1",
        "review#2",
      ]);
    } finally {
      fixture.host.close();
    }
  });

  it("refuses the closed run's successor-armed attempt at the STORE, with no receipt and no accepted event", async () => {
    const fixture = await openReexecFixture({ declaration: CHAIN });
    try {
      expect(await settleWork(fixture, "work#1")).toBe("accepted");
      const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
      expect(runs.map((run) => run.runSeq)).toEqual([1]);
      const firstRunId = runs[0]?.runId ?? "";
      const firstRevision = runs[0]?.planRevision ?? "";
      const eventsBefore = withStore(fixture, (store) => store.acceptedEvents(fixture.graphId));
      const stateOfClosedRun = withStore(fixture, (store) =>
        store.readGraphStateOf(fixture.graphId, firstRunId),
      );

      // THE GRAPH MOVES ON through the store's OWN successor-run operation, and the
      // successor run is minted DIRECTLY rather than through the control path on
      // purpose: a platform-confirmed cancel also files a \`cancel:<armed>\` row under
      // the closed run, and the third guard clause would then refuse the batch through
      // THAT row — hiding whether the ARMED DISPATCH row is attributable to the closed
      // run at all. Here the dispatch row is the only row that names \`review#2\`.
      const successorRunId = fixture.graphId + "@successor+2";
      withStore(fixture, (store) => {
        expect(
          store.runs.mintNextRun(
            {
              graphId: fixture.graphId,
              runId: successorRunId,
              startedAt: ORDER_AT,
              planRevision: firstRevision,
            },
            firstRunId,
          )?.runId,
        ).toBe(successorRunId);
        expect(store.runs.readRun(fixture.graphId)?.runId).toBe(successorRunId);
        // The closed run holds the never-settled armed attempt and nothing else: no
        // cancel effect was recorded (the intent was never handed to a platform).
        expect(
          store
            .pendingEffects(fixture.graphId, firstRunId)
            .map((effect) => [effect.effectId, effect.attemptId, effect.status]),
        ).toEqual([["dispatch:review#2", "review#2", "started"]]);

        const verdict = store.commitAccepted({
          receipt: {
            graphId: fixture.graphId,
            attemptId: "review#2",
            submissionId: "submission:late-armed",
            planRevision: firstRevision,
            proposalDigest: "digest:late-armed",
            decision: "accepted",
            committedAt: ORDER_AT,
          },
          acceptedEvent: {
            graphId: fixture.graphId,
            attemptId: "review#2",
            submissionId: "submission:late-armed",
            planRevision: firstRevision,
            outcomeId: "approved",
            acceptedAt: ORDER_AT,
          },
        });
        expect(verdict.kind).toBe("run-superseded");
        if (verdict.kind !== "run-superseded") {
          throw new Error("fixture: expected run-superseded");
        }
        expect(verdict.runId).toBe(firstRunId);
        expect(verdict.reason).toContain(firstRunId);
        // NO RECEIPT, NO ACCEPTED EVENT, NO ACCEPTED RESULT was written.
        expect(
          store.lookupReceipt({
            graphId: fixture.graphId,
            attemptId: "review#2",
            submissionId: "submission:late-armed",
          }),
        ).toBeUndefined();
        expect(stateOfClosedRun).toBeDefined();
        expect(store.readGraphStateOf(fixture.graphId, firstRunId)).toEqual(stateOfClosedRun);
        expect(store.readAcceptedResult(fixture.graphId, "review#2")).toBeUndefined();
        // The armed row is exactly what it was: an abandoned execution stays VISIBLE.
        expect(
          store
            .pendingEffects(fixture.graphId, firstRunId)
            .map((effect) => [effect.effectId, effect.status]),
        ).toEqual([["dispatch:review#2", "started"]]);
      });
      expect(withStore(fixture, (store) => store.acceptedEvents(fixture.graphId))).toEqual(
        eventsBefore,
      );
    } finally {
      fixture.host.close();
    }
  });
});
