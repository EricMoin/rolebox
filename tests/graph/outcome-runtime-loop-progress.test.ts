/**
 * Outcome runtime — declared loop-progress comparison and stopping policy (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  NOW,
  attemptIds,
  countTable,
  credentialOf,
  nodeOf,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import {
  progressLoopDeclaration,
  progressInputLoopDeclaration,
  progressSideBranchDeclaration,
  workStep,
  reviseRound,
  onlyProgress,
  progressEntry,
} from "./outcome-runtime-progress-fixture.ts";
import { OutcomeGraphRuntime, type OutcomeSubmissionResult } from "../../src/graph/outcome/runtime.ts";

describe("OutcomeGraphRuntime — loop progress is compared across rounds", () => {
  it("answers progressed, unchanged and unknown for the declared comparison object", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 3 }),
      async ({ runtime, requests }) => {
        runtime.start(NOW);

        // A FIRST comparable token establishes the baseline: there was no
        // earlier value to stand still against, so the run has not been
        // observed to repeat itself.
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;
        expect(onlyProgress(first.progress)).toEqual({
          loopGroupId: "revise-loop",
          verdict: "progressed",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
          baseline: "r1",
          stalled: false,
        });
        // The baseline is PERSISTED in the same acceptance that produced it.
        expect(progressEntry(first.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
          baseline: "r1",
        });

        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(onlyProgress(same.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 1,
          baseline: "r1",
          stalled: false,
        });

        const moved = reviseRound(runtime, requests, "work#5", "review#6", "r2", NOW + 5);
        expect(moved.kind).toBe("accepted");
        if (moved.kind !== "accepted") return;
        expect(onlyProgress(moved.progress)).toMatchObject({
          verdict: "progressed",
          unchanged: 0,
          baseline: "r2",
        });

        // A value longer than the bound is TRUNCATED and never compared by
        // prefix: this one starts with the baseline it would otherwise match.
        const truncated = reviseRound(
          runtime,
          requests,
          "work#7",
          "review#8",
          "r2" + "x".repeat(300),
          NOW + 7,
        );
        expect(truncated.kind).toBe("accepted");
        if (truncated.kind !== "accepted") return;
        expect(onlyProgress(truncated.progress)).toEqual({
          loopGroupId: "revise-loop",
          verdict: "unknown",
          unknownReason: "truncated-value",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
          baseline: "r2",
          stalled: false,
        });
        expect(progressEntry(truncated.state, "revise-loop").baseline).toBe("r2");

        // A present but non-token value is legal payload this evaluator cannot
        // compare: unknown, never an invented "unchanged".
        const incomparable = reviseRound(
          runtime,
          requests,
          "work#9",
          "review#10",
          { nested: true },
          NOW + 9,
        );
        expect(incomparable.kind).toBe("accepted");
        if (incomparable.kind !== "accepted") return;
        expect(onlyProgress(incomparable.progress)).toMatchObject({
          verdict: "unknown",
          unknownReason: "incomparable-value",
          unchanged: 0,
          baseline: "r2",
        });
        expect(progressEntry(incomparable.state, "revise-loop").unchanged).toBe(0);
        // The run is still executing: an unknown never reaches the threshold.
        expect(incomparable.state.phase).toBe("executing");
      },
    );
  });

  it("is not moved by a payload field that is not the declared progress subject (R1)", async () => {
    await withHarness(
      progressInputLoopDeclaration({ maxTraversals: 20, maxUnchanged: 3 }),
      async ({ runtime, requests, graphId, ledger }) => {
        runtime.start(NOW);
        // One round: work settles with its own free text, then review submits
        // the payload under test.
        const round = (
          workAttempt: string,
          reviewAttempt: string,
          report: string,
          review: Record<string, unknown>,
          at: number,
        ): OutcomeSubmissionResult => {
          const worked = runtime.submit(
            {
              nodeId: "work",
              outcomeId: "done",
              credential: credentialOf(requests, workAttempt),
              data: { report },
            },
            at,
          );
          expect(worked.kind).toBe("accepted");
          return runtime.submit(
            {
              nodeId: "review",
              outcomeId: "revise",
              credential: credentialOf(requests, reviewAttempt),
              data: review,
            },
            at + 1,
          );
        };

        // ROUND 1 — the first comparable token establishes the baseline, and
        // the declared continuation arms the next round's producer.
        const first = round(
          "work#1",
          "review#2",
          "W1",
          { revision: "r1", findings: ["f1"], reason: "first pass", severity: "low" },
          NOW + 1,
        );
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;
        expect(onlyProgress(first.progress)).toMatchObject({
          verdict: "progressed",
          unchanged: 0,
          baseline: "r1",
        });
        expect(attemptIds(first.dispatched)).toEqual(["work#3"]);

        // ROUND 2 — the SAME declared revision with every undeclared field
        // rewritten: findings, reason and severity are free text a worker may
        // replace on every pass. They are not the declared subject, so the
        // streak must stand still and the SAME successor must be armed; a reset
        // to "progressed" here is the defect R1 forbids.
        const second = round(
          "work#3",
          "review#4",
          "W2",
          {
            revision: "r1",
            findings: ["totally", "different"],
            reason: "another pass",
            severity: "critical",
          },
          NOW + 3,
        );
        expect(second.kind).toBe("accepted");
        if (second.kind !== "accepted") return;
        expect(onlyProgress(second.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 1,
          baseline: "r1",
          stalled: false,
        });
        expect(second.stop).toBeUndefined();
        expect(attemptIds(second.dispatched)).toEqual(["work#5"]);

        // ROUND 3 — the DECLARED subject moves, with the same free text shape.
        // A declared progress input IS allowed to move the declared policy.
        const third = round(
          "work#5",
          "review#6",
          "W3",
          { revision: "r2", findings: ["moved on"], reason: "third pass", severity: "high" },
          NOW + 5,
        );
        expect(third.kind).toBe("accepted");
        if (third.kind !== "accepted") return;
        expect(onlyProgress(third.progress)).toMatchObject({
          verdict: "progressed",
          unchanged: 0,
          baseline: "r2",
        });
        expect(attemptIds(third.dispatched)).toEqual(["work#7"]);

        // THE PERSISTED RECORD IS THE DECLARED COMPARISON AND NOTHING ELSE: the
        // six declared fields, with no payload digest a later round could be
        // judged against.
        expect(Object.keys(progressEntry(third.state, "revise-loop")).sort()).toEqual([
          "baseline",
          "evaluator",
          "loopGroupId",
          "subject",
          "unchanged",
          "version",
        ]);
        expect(JSON.stringify(progressEntry(third.state, "revise-loop"))).not.toContain(
          "critical",
        );
        // Nothing above reached the threshold, so the run keeps executing.
        expect(third.state.phase).toBe("executing");
        expect(ledger.acceptedEvents(graphId).map((event) => event.attemptId)).toEqual([
          "work#1",
          "review#2",
          "work#3",
          "review#4",
          "work#5",
          "review#6",
        ]);
      },
    );
  });

  it("clears the streak on an unknown, and never stops on it", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2 }),
      async ({ runtime, ledger, requests, graphId, dir }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(onlyProgress(same.progress)).toMatchObject({ verdict: "unchanged", unchanged: 1 });

        // UNKNOWN: the streak is CLEARED. The round could not be compared, so it
        // is not a round in which the run was observed to stand still, and the
        // streak must not span it. The baseline is kept for the next comparison.
        const unknown = reviseRound(
          runtime,
          requests,
          "work#5",
          "review#6",
          ["not", "a", "token"],
          NOW + 5,
        );
        expect(unknown.kind).toBe("accepted");
        if (unknown.kind !== "accepted") return;
        expect(onlyProgress(unknown.progress)).toMatchObject({
          verdict: "unknown",
          unknownReason: "incomparable-value",
          unchanged: 0,
          baseline: "r1",
          stalled: false,
        });
        expect(unknown.state.phase).toBe("executing");
        expect(unknown.stop).toBeUndefined();
        expect(progressEntry(unknown.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
          baseline: "r1",
        });

        // The next COMPARABLE unchanged token counts ONE, not two: it does not
        // reach the declared threshold, so the run continues. A counter that had
        // carried the interrupted streak would have stopped the run here, on a
        // repetition nobody observed twice.
        const restarted = reviseRound(runtime, requests, "work#7", "review#8", "r1", NOW + 7);
        expect(restarted.kind).toBe("accepted");
        if (restarted.kind !== "accepted") return;
        expect(onlyProgress(restarted.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 1,
          baseline: "r1",
          stalled: false,
        });
        expect(restarted.state.phase).toBe("executing");
        expect(restarted.stop).toBeUndefined();

        // Only the SECOND consecutive comparable unchanged token reaches the
        // declared threshold: the outcome is still accepted, the refused round
        // is not taken, and the run ends on the closed stop vocabulary.
        const workedAgain = workStep(runtime, requests, "work#9", NOW + 9);
        expect(workedAgain.kind).toBe("accepted");
        const receiptsBefore = await countTable(dir, "ledger_receipts");
        const eventsBefore = ledger.acceptedEvents(graphId).length;
        // The ONE submission below commits exactly one receipt, one accepted
        // event and the stopped state, in the same transaction.
        const stalled = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#10"),
            data: { revision: "r1" },
          },
          NOW + 10,
        );
        expect(stalled.kind).toBe("accepted");
        if (stalled.kind !== "accepted") return;
        expect(onlyProgress(stalled.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 2,
          baseline: "r1",
          stalled: true,
        });
        expect(stalled.state.phase).toBe("stopped");
        expect(stalled.dispatched).toEqual([]);
        expect(stalled.stop).toEqual({
          reason: "progress-stalled",
          loopGroupId: "revise-loop",
          nodeId: "review",
          outcomeId: "revise",
          attemptId: "review#10",
          unchanged: 2,
          maxUnchanged: 2,
          evaluator: "revision-token",
          evaluatorVersion: 1,
          subject: "revision",
          baseline: "r1",
          stoppedAt: NOW + 10,
        });
        // The accepted outcome settled its own node and nothing else, and the
        // receipt/event/state committed together as for any other acceptance.
        expect(nodeOf(stalled.state, "review")).toMatchObject({
          status: "settled",
          outcomeId: "revise",
          attemptId: "review#10",
        });
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore + 1);
        expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore + 1);
        // The committed state IS the state a reader gets back.
        const reread = runtime.state();
        expect(reread).toEqual(stalled.state);
        expect(reread?.stop?.reason).toBe("progress-stalled");

        // A restart REPORTS the stop and continues nothing.
        const resumed = runtime.resume(NOW + 100);
        expect(resumed.kind).toBe("resumed");
        if (resumed.kind !== "resumed") return;
        expect(resumed.stop).toEqual(stalled.stop);
        expect(resumed.dispatched).toEqual([]);
        expect(resumed.armed).toEqual([]);
      },
    );
  });

  it("stops the whole run in the persisted path and refuses a branch still in flight", async () => {
    await withHarness(
      progressSideBranchDeclaration(1),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        const worked = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        expect(worked.kind).toBe("accepted");
        if (worked.kind !== "accepted") return;
        expect(attemptIds(worked.dispatched)).toEqual(["review#2", "side#3"]);
        const first = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#2"),
            data: { revision: "r1" },
          },
          NOW + 2,
        );
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;
        expect(onlyProgress(first.progress).verdict).toBe("progressed");
        const workedAgain = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#4") },
          NOW + 3,
        );
        expect(workedAgain.kind).toBe("accepted");
        if (workedAgain.kind !== "accepted") return;
        expect(attemptIds(workedAgain.dispatched)).toEqual(["review#5"]);

        const stopped = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#5"),
            data: { revision: "r1" },
          },
          NOW + 4,
        );
        expect(stopped.kind).toBe("accepted");
        if (stopped.kind !== "accepted") return;
        expect(stopped.state.phase).toBe("stopped");
        expect(stopped.stop?.reason).toBe("progress-stalled");
        // The stop union is discriminated by reason: narrow before reading the
        // fields a progress-stalled stop alone defines.
        if (stopped.stop?.reason !== "progress-stalled") {
          throw new Error("fixture: expected a progress-stalled stop");
        }
        expect(stopped.stop?.attemptId).toBe("review#5");
        // The independent branch is exactly where it was: in flight on the
        // attempt it was dispatched with, never settled by an outcome nobody
        // submitted.
        expect(nodeOf(stopped.state, "side")).toMatchObject({
          status: "dispatched",
          attemptId: "side#3",
        });
        expect(stopped.dispatched).toEqual([]);

        // Its worker outcome is refused BY NAME: a stopped run takes no further
        // step, and the refusal names the reason the run ended.
        const late = runtime.submit(
          { nodeId: "side", outcomeId: "finish", credential: credentialOf(requests, "side#3") },
          NOW + 5,
        );
        expect(late.kind).toBe("refused");
        if (late.kind !== "refused") return;
        expect(late.refusals.map((refusal) => refusal.code)).toEqual(["graph-stopped"]);
        expect(late.refusals[0]?.message).toContain("progress-stalled");
        expect(runtime.state()).toEqual(stopped.state);
      },
    );
  });

  it("refuses a continuation that omits the declared comparison object, writing nothing", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2 }),
      async ({ runtime, ledger, requests, graphId, dir }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        // The next round has to be armed before its continuation can be claimed.
        const worked = workStep(runtime, requests, "work#3", NOW + 3);
        expect(worked.kind).toBe("accepted");
        const before = runtime.state();
        const receiptsBefore = await countTable(dir, "ledger_receipts");
        const eventsBefore = ledger.acceptedEvents(graphId).length;

        // The declared subject is REQUIRED: a submission without it is refused
        // for repair, with nothing written and the attempt left open.
        const missing = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#4"),
          },
          NOW + 4,
        );
        expect(missing.kind).toBe("refused");
        if (missing.kind !== "refused") return;
        expect(missing.refusals.map((refusal) => refusal.code)).toEqual([
          "progress-subject-missing",
        ]);
        expect(missing.refusals[0]?.path).toBe("$.data.revision");
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore);
        expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore);
        expect(runtime.state()).toEqual(before);

        // The same attempt then settles on a repaired submission.
        const repaired = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#4"),
            data: { revision: "r1" },
          },
          NOW + 5,
        );
        expect(repaired.kind).toBe("accepted");
      },
    );
  });

  it("refuses a plan whose declared comparison semantics this build does not implement", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2, evaluator: "cosine-similarity" }),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        const worked = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        expect(worked.kind).toBe("accepted");
        const claimed = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#2"),
            data: { revision: "r1" },
          },
          NOW + 2,
        );
        expect(claimed.kind).toBe("refused");
        if (claimed.kind !== "refused") return;
        expect(claimed.refusals.map((refusal) => refusal.code)).toEqual([
          "progress-evaluator-unavailable",
        ]);
        expect(claimed.refusals[0]?.message).toContain("cosine-similarity");
      },
    );
  });
});
