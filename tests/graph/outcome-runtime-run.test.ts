/**
 * Outcome runtime — a declared graph runs its plan (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  GATE_ID,
  GATE_VERSION,
  LINEAR,
  NOW,
  attemptIds,
  countTable,
  credentialOf,
  fieldOf,
  gatedRegistry,
  nodeOf,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";

describe("OutcomeGraphRuntime — a declared graph runs its plan", () => {
  it("dispatches only the current node's pinned outcome and data contract", async () => {
    const declaration: GraphDeclarationV3 = {
      ...LINEAR,
      nodes: LINEAR.nodes.map((node) => ({
        ...node,
        completion: { mode: "explicit" },
        outcomes: node.outcomes.map((outcome) => ({
          ...outcome,
          data: { schema: node.id + "-report", version: 2 },
          acceptance: [{ validator: GATE_ID, version: GATE_VERSION }],
        })),
      })),
    };
    await withHarness(declaration, ({ runtime, requests, plan }) => {
      expect(runtime.start(NOW).kind).toBe("started");
      expect(requests[0]?.outcomes).toEqual(plan.nodes.find((node) => node.id === "work")?.outcomes);
      expect(requests[0]?.completion).toEqual({ mode: "explicit" });
      expect(JSON.stringify(requests[0]?.outcomes)).not.toContain("ship-report");
      expect(runtime.submit({
        nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1"),
        data: { summary: "Completed." },
      }, NOW + 1).kind).toBe("accepted");
      expect(requests[1]?.outcomes).toEqual(plan.nodes.find((node) => node.id === "ship")?.outcomes);
      expect(requests[1]?.completion).toEqual({ mode: "explicit" });
      expect(JSON.stringify(requests[1]?.outcomes)).not.toContain("work-report");
    }, {
      supportedValidators: [{ validator: GATE_ID, version: GATE_VERSION }],
      validators: gatedRegistry({ kind: "pass" }),
    });
  });

  it("dispatches the entry node, accepts an outcome and settles at the terminal", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId }) => {
      const started = runtime.start(NOW);
      expect(started.kind).toBe("started");
      if (started.kind !== "started") return;
      expect(started.dispatched.map((request) => request.nodeId)).toEqual(["work"]);
      expect(attemptIds(started.dispatched)).toEqual(["work#1"]);
      // Provenance comes from the plan, not from a caller.
      expect(started.dispatched[0]?.graphId).toBe(graphId);
      expect(started.dispatched[0]?.planRevision).toBe(runtime.planRevision);
      expect(started.dispatched[0]?.agent).toBe("agent.work");
      expect(started.dispatched[0]?.prompt).toBe("Do the work.");

      const first = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      expect(first.kind).toBe("accepted");
      if (first.kind !== "accepted") return;
      expect(first.replayed).toBe(false);
      expect(first.decision.kind).toBe("accepted");
      expect(first.decision.planRevision).toBe(runtime.planRevision);
      expect(nodeOf(first.state, "work")).toMatchObject({
        status: "settled",
        outcomeId: "done",
        attemptId: "work#1",
      });
      expect(nodeOf(first.state, "ship")).toMatchObject({
        status: "dispatched",
        attemptId: "ship#2",
      });
      expect(first.state.phase).toBe("executing");
      // The successor is dispatched AFTER the commit, through the seam.
      expect(attemptIds(first.dispatched)).toEqual(["ship#2"]);
      expect(attemptIds(requests)).toEqual(["work#1", "ship#2"]);

      // The ledger holds the receipt, the event, the effect and the state.
      const receipt = ledger.lookupReceipt({
        graphId,
        attemptId: "work#1",
        submissionId: first.receipt.submissionId,
      });
      expect(receipt).toEqual(first.receipt);
      expect(receipt?.decision).toBe("accepted");
      const events = ledger.acceptedEvents(graphId);
      expect(events).toHaveLength(1);
      expect(events[0]?.outcomeId).toBe("done");
      expect(events[0]?.attemptId).toBe("work#1");
      // ONE unsettled effect: `start()` committed the entry attempt's intent
      // and this acceptance settled that attempt (its effect is DONE) while
      // committing the successor's. The successor's row is the D8 intent.
      const effects = ledger.pendingEffects(graphId);
      expect(effects).toHaveLength(1);
      expect(effects[0]?.effectId).toBe("dispatch:ship#2");
      const successorEffect = effects[0];
      expect(successorEffect?.kind).toBe("dispatch");
      // The effect row records the attempt it DISPATCHES — the one its effect id
      // names — not the settled feeder whose acceptance decided to arm it, so an
      // attempt-scoped reader joins the row to the execution it describes.
      expect(successorEffect?.attemptId).toBe("ship#2");
      expect(fieldOf(successorEffect?.payload, "nodeId")).toBe("ship");
      expect(fieldOf(successorEffect?.payload, "attemptId")).toBe("ship#2");
      expect(runtime.state()).toEqual(first.state);
      expect(ledger.readGraphState(graphId)?.planRevision).toBe(
        runtime.planRevision,
      );

      // The terminal outcome settles the graph.
      const last = runtime.submit(
        { nodeId: "ship", outcomeId: "delivered", credential: credentialOf(requests, "ship#2") },
        NOW + 2,
      );
      expect(last.kind).toBe("accepted");
      if (last.kind !== "accepted") return;
      expect(last.state.phase).toBe("complete");
      expect(last.dispatched).toHaveLength(0);
      expect(nodeOf(last.state, "ship")).toMatchObject({
        status: "settled",
        outcomeId: "delivered",
      });
      expect(ledger.acceptedEvents(graphId)).toHaveLength(2);
      // EVERY dispatch effect is settled once its attempt settled (D8): a
      // terminal graph holds no unsettled row for a recovery to act on.
      expect(ledger.pendingEffects(graphId)).toEqual([]);
      expect(runtime.state()?.phase).toBe("complete");
      // One dispatch per node attempt — nothing was re-dispatched.
      expect(attemptIds(requests)).toEqual(["work#1", "ship#2"]);
    });
  });

  it("start is idempotent: an already-started graph is never re-dispatched", async () => {
    await withHarness(LINEAR, async ({ runtime, requests }) => {
      const first = runtime.start(NOW);
      expect(first.kind).toBe("started");
      const second = runtime.start(NOW + 1);
      expect(second.kind).toBe("already-started");
      if (second.kind !== "already-started") return;
      expect(attemptIds(requests)).toEqual(["work#1"]);
      expect(nodeOf(second.state, "work")).toMatchObject({
        status: "dispatched",
        attemptId: "work#1",
      });
    });
  });

  it("derives the execution identity itself: a worker cannot supply one", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, graphId, dir }) => {
      runtime.start(NOW);
      const before = runtime.state();

      // graphId / attemptId / submissionId / planRevision are not proposal
      // fields, so naming them is an unknown key and nothing is written.
      const result = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          graphId: "some-other-graph",
          attemptId: "attempt-forged",
          submissionId: "submission-forged",
        },
        NOW + 1,
      );
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toContain(
        "malformed-proposal",
      );
      expect(runtime.state()).toEqual(before);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(0);
      // The refusal wrote nothing: the only unsettled effect is the one
      // `start()` committed with the starting snapshot, not a successor's.
      expect(ledger.pendingEffects(graphId).map((effect) => effect.effectId)).toEqual([
        "dispatch:work#1",
      ]);
      expect(await countTable(dir, "ledger_receipts")).toBe(0);
    });
  });

  it("replays a duplicate submission without advancing the state twice", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const proposal = {
        nodeId: "work",
        outcomeId: "done",
        credential: credentialOf(requests, "work#1"),
      };
      const first = runtime.submit(proposal, NOW + 1);
      expect(first.kind).toBe("accepted");
      if (first.kind !== "accepted") return;
      expect(first.replayed).toBe(false);
      const stateAfterFirst = runtime.state();
      if (stateAfterFirst === undefined) {
        throw new Error("fixture: graph " + graphId + " wrote no state");
      }
      const dispatchesAfterFirst = attemptIds(requests);

      const second = runtime.submit(proposal, NOW + 2);
      expect(second.kind).toBe("accepted");
      if (second.kind !== "accepted") return;
      expect(second.replayed).toBe(true);
      // The PERSISTED receipt is returned, exactly as first committed.
      expect(second.receipt).toEqual(first.receipt);
      expect(second.state).toEqual(stateAfterFirst);
      expect(second.dispatched).toHaveLength(0);
      expect(attemptIds(requests)).toEqual(dispatchesAfterFirst);
      // No second row anywhere: one receipt, one event, one effect.
      expect(ledger.acceptedEvents(graphId)).toHaveLength(1);
      expect(ledger.pendingEffects(graphId)).toHaveLength(1);
      expect(await countTable(dir, "ledger_receipts")).toBe(1);
      expect(await countTable(dir, "ledger_graph_state")).toBe(1);
    });
  });

  it("settles at most once: a distinct submission for a settled attempt is not committed", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const first = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          credential: credentialOf(requests, "work#1"),
          data: { round: 1 },
        },
        NOW + 1,
      );
      expect(first.kind).toBe("accepted");
      if (first.kind !== "accepted") return;
      const before = runtime.state();
      const dispatchesBefore = attemptIds(requests);

      const distinct = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          credential: credentialOf(requests, "work#1"),
          data: { round: 2 },
        },
        NOW + 2,
      );
      expect(distinct.kind).toBe("not-committed");
      if (distinct.kind !== "not-committed") return;
      expect(distinct.verdict.kind).toBe("settled");
      // Nothing moved: the settled result is never overwritten.
      expect(runtime.state()).toEqual(before);
      expect(attemptIds(requests)).toEqual(dispatchesBefore);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(1);
      expect(ledger.pendingEffects(graphId)).toHaveLength(1);
      expect(await countTable(dir, "ledger_receipts")).toBe(1);
    });
  });
});
