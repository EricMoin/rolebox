/**
 * Outcome runtime — loop continuation and its hard cap (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  EMPTY_VALIDATORS,
  NOW,
  TEST_CREDENTIAL_SOURCE,
  attemptIds,
  countTable,
  credentialOf,
  fieldOf,
  ledgerRefusingStateWrites,
  loopDeclaration,
  nodeOf,
  overlappingLoopDeclaration,
  sharedContinuationDeclaration,
  sideBranchLoopDeclaration,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";

describe("OutcomeGraphRuntime — loop continuation and its hard cap", () => {
  it("re-enters the loop on the continuation outcome and exits on the terminal", async () => {
    await withHarness(loopDeclaration(2), async ({ runtime, requests }) => {
      runtime.start(NOW);
      expect(attemptIds(requests)).toEqual(["work#1"]);

      const worked = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      expect(worked.kind).toBe("accepted");
      if (worked.kind !== "accepted") return;
      expect(attemptIds(worked.dispatched)).toEqual(["review#2"]);

      const revised = runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      expect(revised.kind).toBe("accepted");
      if (revised.kind !== "accepted") return;
      // The continuation re-enters the loop at the settled entry node with a
      // FRESH attempt, and the traversal counter advanced.
      expect(attemptIds(revised.dispatched)).toEqual(["work#3"]);
      expect(nodeOf(revised.state, "work")).toMatchObject({
        status: "dispatched",
        attemptId: "work#3",
      });
      expect(revised.state.loopTraversals["revise-loop"]).toBe(1);

      const workedAgain = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
        NOW + 3,
      );
      expect(workedAgain.kind).toBe("accepted");
      if (workedAgain.kind !== "accepted") return;
      expect(attemptIds(workedAgain.dispatched)).toEqual(["review#4"]);

      const approved = runtime.submit(
        { nodeId: "review", outcomeId: "approve", credential: credentialOf(requests, "review#4") },
        NOW + 4,
      );
      expect(approved.kind).toBe("accepted");
      if (approved.kind !== "accepted") return;
      expect(approved.state.phase).toBe("complete");
      expect(approved.dispatched).toHaveLength(0);
      expect(approved.state.loopTraversals["revise-loop"]).toBe(1);
      expect(attemptIds(requests)).toEqual([
        "work#1",
        "review#2",
        "work#3",
        "review#4",
      ]);
    });
  });

  it("stops the run at the hard cap: the outcome is accepted, the stop is durable and no round past the limit runs", async () => {
    await withHarness(loopDeclaration(1), async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      const firstRevision = runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      expect(firstRevision.kind).toBe("accepted");
      if (firstRevision.kind !== "accepted") return;
      expect(firstRevision.state.loopTraversals["revise-loop"]).toBe(1);
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
        NOW + 3,
      );
      const before = runtime.state();
      const receiptsBefore = await countTable(dir, "ledger_receipts");
      const eventsBefore = ledger.acceptedEvents(graphId).length;
      const dispatchesBefore = attemptIds(requests);

      const overCap = runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#4") },
        NOW + 4,
      );
      // CHANGED (defect 3): this used to be `refused` with the whole acceptance
      // rolled back, which left the graph executing forever with no durable
      // record of why. The outcome that asks for an over-cap round is a real,
      // ACCEPTED result; what the cap refuses is the CONTINUATION.
      expect(overCap.kind).toBe("accepted");
      if (overCap.kind !== "accepted") return;
      expect(overCap.replayed).toBe(false);
      expect(overCap.decision.kind).toBe("accepted");
      expect(overCap.receipt.decision).toBe("accepted");
      // The refused round is NOT taken: the counter stays on the cap and no
      // attempt is minted, so nothing runs one round past the limit.
      expect(overCap.state.loopTraversals["revise-loop"]).toBe(1);
      expect(overCap.dispatched).toEqual([]);
      expect(attemptIds(requests)).toEqual(dispatchesBefore);
      // CHANGED: the durable stop replaces "the graph is still where it was".
      // The reason is from the closed vocabulary, the round and cap are the
      // declared numbers, and the trigger is the attempt that asked to continue.
      expect(overCap.state.phase).toBe("stopped");
      expect(overCap.stop).toEqual({
        reason: "loop-exhausted",
        loopGroupId: "revise-loop",
        nodeId: "review",
        outcomeId: "revise",
        attemptId: "review#4",
        traversals: 1,
        maxTraversals: 1,
        stoppedAt: NOW + 4,
      });
      // The accepted outcome settled its own node — that is the acceptance, and
      // the stop fabricates nothing beyond it.
      expect(nodeOf(overCap.state, "review")).toMatchObject({
        status: "settled",
        outcomeId: "revise",
        attemptId: "review#4",
      });
      // CHANGED: one receipt and one accepted event ARE committed now, in the
      // SAME transaction as the state that carries the stop — the crash window
      // cannot separate "the continuation was refused" from "the stop is
      // recorded". The counts used to be asserted unchanged.
      expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore + 1);
      const events = ledger.acceptedEvents(graphId);
      expect(events).toHaveLength(eventsBefore + 1);
      expect(events[events.length - 1]?.attemptId).toBe("review#4");
      expect(events[events.length - 1]?.outcomeId).toBe("revise");
      // The committed state IS the state a reader gets back: the stop survives
      // the store, and the graph no longer reports executing.
      const reread = runtime.state();
      expect(reread).toEqual(overCap.state);
      expect(reread?.phase).toBe("stopped");
      expect(before?.phase).toBe("executing");
    });
  });

  it("commits the stop and the acceptance in ONE transaction: a state write that fails takes both sides with it", async () => {
    await withHarness(
      loopDeclaration(1),
      async ({ runtime, plan, ledger, graphId, dir, credentialOf }) => {
        runtime.start(NOW);
        runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf("work#1") },
          NOW + 1,
        );
        runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf("review#2") },
          NOW + 2,
        );
        runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf("work#3") },
          NOW + 3,
        );
        const before = runtime.state();
        expect(before?.phase).toBe("executing");
        const receiptsBefore = await countTable(dir, "ledger_receipts");
        const eventsBefore = ledger.acceptedEvents(graphId).length;
        const effectsBefore = ledger.pendingEffects(graphId).length;

        // THE STOP'S CRASH WINDOW. The stopping submission goes through a ledger
        // whose graph-state write is refused for the stop body. The acceptance
        // batch — receipt, accepted event and effects — has ALREADY been written
        // inside the same transaction when that write throws, so only one shared
        // atomic boundary keeps the window from leaving "the continuation was
        // refused but no stop was recorded", or a stop whose state never moved.
        // `refusedWrites` proves the failure landed ON that write, after the
        // batch: a batch that failed first would never reach it.
        const refusedWrites: string[] = [];
        const guarded = new OutcomeGraphRuntime({
          plan,
          ledger: ledgerRefusingStateWrites(ledger, (record) => {
            const phase = fieldOf(record.body, "phase");
            if (phase === "stopped") {
              refusedWrites.push(String(phase));
              return true;
            }
            return false;
          }),
          dispatch: () => {},
          validators: EMPTY_VALIDATORS,
          artifactRoot: dir,
          credentialIsolation: testHostCredentialIsolation(dir),
          clock: () => NOW,
          mintCredential: TEST_CREDENTIAL_SOURCE,
        });
        expect(() =>
          guarded.submit(
            { nodeId: "review", outcomeId: "revise", credential: credentialOf("review#4") },
            NOW + 4,
          ),
        ).toThrow("the graph-state write was refused");
        expect(refusedWrites).toEqual(["stopped"]);

        // Nothing from the refused transaction survives — no stop, no moved
        // phase, no receipt, no accepted event, no effect. The store is exactly
        // the state it held before the submission.
        expect(runtime.state()).toEqual(before);
        expect(runtime.state()?.stop).toBeUndefined();
        expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore);
        expect(ledger.pendingEffects(graphId)).toHaveLength(effectsBefore);
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore);

        // ...and the rollback left no poisoned replay key: the SAME submission
        // over the real store commits both halves together.
        const stopped = runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf("review#4") },
          NOW + 5,
        );
        expect(stopped.kind).toBe("accepted");
        if (stopped.kind !== "accepted") return;
        expect(stopped.state.phase).toBe("stopped");
        expect(stopped.stop?.reason).toBe("loop-exhausted");
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore + 1);
      },
    );
  });

  it("refuses an overlapping loop group whose non-continuation subgraph still contains a cycle", () => {
    // The earlier-declared a-outer declares continuation "redo", while the
    // repeating cycle work --done--> review --revise--> work never traverses
    // "redo"; a-outer's max_traversals could not bound it. GE-01 refuses the
    // declaration with its dedicated code before any plan exists.
    expect(() =>
      buildDeclaredOutcomeGraph({ declaration: overlappingLoopDeclaration(1) }),
    ).toThrow(/loop-cycle-without-continuation/);
  });

  it("advances every group that declares the continuation and binds the tightest cap", async () => {
    await withHarness(
      sharedContinuationDeclaration(1),
      async ({ runtime, ledger, requests, graphId, dir }) => {
        runtime.start(NOW);
        runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        const firstRevision = runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
          NOW + 2,
        );
        expect(firstRevision.kind).toBe("accepted");
        if (firstRevision.kind !== "accepted") return;
        // One traversal re-enters BOTH declared loops, so both counters move.
        expect(firstRevision.state.loopTraversals).toEqual({
          "a-tight": 1,
          "b-loose": 1,
        });

        runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
          NOW + 3,
        );
        const receiptsBefore = await countTable(dir, "ledger_receipts");
        const eventsBefore = ledger.acceptedEvents(graphId).length;
        const dispatchesBefore = attemptIds(requests);
        const overCap = runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#4") },
          NOW + 4,
        );
        // CHANGED (defect 3): accepted with a stop, not a refusal. b-loose alone
        // would still admit this round; a-tight's cap is what binds, and it binds
        // for the WHOLE continuation — the stop names a-tight and NEITHER counter
        // advances, which is what "the round was not taken" means for a
        // continuation that re-enters two groups at once.
        expect(overCap.kind).toBe("accepted");
        if (overCap.kind !== "accepted") return;
        if (overCap.stop?.reason !== "loop-exhausted") {
          throw new Error("fixture: expected a loop-exhausted stop");
        }
        expect(overCap.stop?.loopGroupId).toBe("a-tight");
        expect(overCap.stop.maxTraversals).toBe(1);
        expect(overCap.state.loopTraversals).toEqual({
          "a-tight": 1,
          "b-loose": 1,
        });
        expect(overCap.dispatched).toEqual([]);
        expect(attemptIds(requests)).toEqual(dispatchesBefore);
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore + 1);
        expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore + 1);
      },
    );
  });

  it("stops the WHOLE run: a branch still in flight is refused, never settled", async () => {
    await withHarness(
      sideBranchLoopDeclaration(1),
      async ({ runtime, ledger, requests, graphId, dir }) => {
        runtime.start(NOW);
        // work -> {review, side}: the side branch is in flight from here on.
        const worked = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        expect(worked.kind).toBe("accepted");
        if (worked.kind !== "accepted") return;
        expect(attemptIds(worked.dispatched)).toEqual(["review#2", "side#3"]);

        const revised = runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
          NOW + 2,
        );
        expect(revised.kind).toBe("accepted");
        if (revised.kind !== "accepted") return;
        expect(attemptIds(revised.dispatched)).toEqual(["work#4"]);

        const workedAgain = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#4") },
          NOW + 3,
        );
        expect(workedAgain.kind).toBe("accepted");
        if (workedAgain.kind !== "accepted") return;
        // The loop re-enters review on a fresh attempt; side stays in flight.
        expect(attemptIds(workedAgain.dispatched)).toEqual(["review#5"]);

        const receiptsBefore = await countTable(dir, "ledger_receipts");
        const eventsBefore = ledger.acceptedEvents(graphId).length;
        const dispatchesBefore = attemptIds(requests);

        const stopped = runtime.submit(
          { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#5") },
          NOW + 4,
        );
        expect(stopped.kind).toBe("accepted");
        if (stopped.kind !== "accepted") return;
        expect(stopped.state.phase).toBe("stopped");
        // The stop union is discriminated by reason: narrow before reading the
        // fields a loop-exhausted stop alone defines.
        if (stopped.stop?.reason !== "loop-exhausted") {
          throw new Error("fixture: expected a loop-exhausted stop");
        }
        expect(stopped.stop?.loopGroupId).toBe("revise-loop");
        expect(stopped.stop?.attemptId).toBe("review#5");
        // THE CHOICE, OBSERVED: the independent branch is exactly where it was —
        // in flight on the attempt it was dispatched with, NOT settled by an
        // outcome nobody submitted, and NOT re-armed.
        expect(nodeOf(stopped.state, "side")).toMatchObject({
          status: "dispatched",
          attemptId: "side#3",
        });
        expect(stopped.dispatched).toEqual([]);
        expect(attemptIds(requests)).toEqual(dispatchesBefore);

        // Its worker's outcome is refused BY NAME — the run has ended, so the
        // outcome is not accepted into a graph that cannot carry it.
        const late = runtime.submit(
          { nodeId: "side", outcomeId: "finish", credential: credentialOf(requests, "side#3") },
          NOW + 5,
        );
        expect(late.kind).toBe("refused");
        if (late.kind !== "refused") return;
        expect(late.refusals.map((refusal) => refusal.code)).toEqual(["graph-stopped"]);
        expect(late.refusals[0]?.message).toContain("loop-exhausted");
        // Nothing was written: the branch is still in flight, the stop is intact,
        // and only the stopping submission added a receipt and an event.
        expect(runtime.state()).toEqual(stopped.state);
        expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore + 1);
        expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore + 1);
        expect(attemptIds(requests)).toEqual(dispatchesBefore);
      },
    );
  });

  it("replays the stopping submission and clears nothing", async () => {
    await withHarness(loopDeclaration(1), async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
        NOW + 3,
      );
      const proposal = {
        nodeId: "review",
        outcomeId: "revise",
        credential: credentialOf(requests, "review#4"),
      };
      const stopping = runtime.submit(proposal, NOW + 4);
      expect(stopping.kind).toBe("accepted");
      if (stopping.kind !== "accepted") return;
      const receiptsAfter = await countTable(dir, "ledger_receipts");
      const eventsAfter = ledger.acceptedEvents(graphId).length;

      // The SAME logical submission again: the ledger replays the persisted
      // receipt, the state does not move and the stop is not cleared or
      // re-decided — a stopped run is not resumed by repeating its last message.
      const replay = runtime.submit(proposal, NOW + 5);
      expect(replay.kind).toBe("accepted");
      if (replay.kind !== "accepted") return;
      expect(replay.replayed).toBe(true);
      expect(replay.decision.identity.submissionId).toBe(
        stopping.decision.identity.submissionId,
      );
      expect(replay.dispatched).toEqual([]);
      expect(replay.state).toEqual(stopping.state);
      expect(replay.stop).toEqual(stopping.stop);
      expect(await countTable(dir, "ledger_receipts")).toBe(receiptsAfter);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsAfter);
      expect(attemptIds(requests)).toEqual(["work#1", "review#2", "work#3", "review#4"]);
    });
  });

  it("fabricates no accepted event: every settlement is one a worker submitted", async () => {
    await withHarness(loopDeclaration(1), async ({ runtime, ledger, requests, graphId }) => {
      runtime.start(NOW);
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
        NOW + 3,
      );
      const stopping = runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#4") },
        NOW + 4,
      );
      expect(stopping.kind).toBe("accepted");
      if (stopping.kind !== "accepted") return;
      expect(stopping.state.phase).toBe("stopped");

      // The accepted-event stream is the WORKERS' answers, in order, and nothing
      // else: the stop substitutes no outcome (the loop's exit "approve" is never
      // written), invents no attempt, and settles no node that did not answer.
      const events = ledger.acceptedEvents(graphId);
      expect(events.map((event) => event.attemptId + ":" + event.outcomeId)).toEqual([
        "work#1:done",
        "review#2:revise",
        "work#3:done",
        "review#4:revise",
      ]);
      expect(events.some((event) => event.outcomeId === "approve")).toBe(false);

      // Every settled node is corroborated by EXACTLY its own event, with the
      // outcome and attempt the state records — the state cannot settle anything
      // the event stream does not account for.
      const settled = stopping.state.nodes.filter((node) => node.status === "settled");
      expect(settled.map((node) => node.nodeId).sort()).toEqual(["review", "work"]);
      expect(
        settled.map((node) => {
          const own = events.filter((event) => event.attemptId === node.attemptId);
          expect(own).toHaveLength(1);
          return {
            node: node.nodeId,
            recorded: node.outcomeId,
            accepted: own[0]?.outcomeId,
            attempt: node.attemptId,
          };
        }),
      ).toEqual([
        { node: "review", recorded: "revise", accepted: "revise", attempt: "review#4" },
        { node: "work", recorded: "done", accepted: "done", attempt: "work#3" },
      ]);
      // The loop never advanced past its cap either.
      expect(stopping.state.loopTraversals["revise-loop"]).toBe(1);
    });
  });
});
