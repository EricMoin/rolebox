/**
 * Outcome runtime — join arming, per-round loop joins and cyclic candidate dependencies (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  EMPTY_VALIDATORS,
  NOW,
  TEST_CREDENTIAL_SOURCE,
  attemptIds,
  credentialOf,
  nodeOf,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import {
  DIAMOND_ALL,
  DIAMOND_ANY,
  loopJoinDeclaration,
  joinCycleDeclaration,
  planWithoutInspector,
} from "./outcome-runtime-join-fixture.ts";
import { join } from "node:path";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";

describe("OutcomeGraphRuntime — a convergence node is armed by its join", () => {
  it("arms a join:all node exactly once, when the LAST feeder arrives", async () => {
    await withHarness(DIAMOND_ALL, async ({ runtime, requests, ledger, graphId }) => {
      runtime.start(NOW);
      const split = runtime.submit(
        { nodeId: "arb", outcomeId: "split", credential: credentialOf(requests, "arb#1") },
        NOW + 1,
      );
      expect(split.kind).toBe("accepted");
      if (split.kind !== "accepted") return;
      expect(attemptIds(split.dispatched)).toEqual(["brc#2", "crb#3"]);

      // THE DEFECT: the first branch completing used to arm djoin on its own.
      const first = runtime.submit(
        { nodeId: "brc", outcomeId: "done", credential: credentialOf(requests, "brc#2") },
        NOW + 2,
      );
      expect(first.kind).toBe("accepted");
      if (first.kind !== "accepted") return;
      expect(first.dispatched).toEqual([]);
      // Waiting writes NO attempt state: no attempt id, no credential, no
      // effect — only the durable arrival record of the branch that did answer.
      expect(nodeOf(first.state, "djoin")).toMatchObject({ status: "pending" });
      expect(nodeOf(first.state, "djoin").attemptId).toBeUndefined();
      expect(nodeOf(first.state, "djoin")).not.toHaveProperty("attemptCredential");
      expect(nodeOf(first.state, "djoin").arrivals).toEqual([
        { from: "brc", outcome: "done", attemptId: "brc#2" },
      ]);

      const second = runtime.submit(
        { nodeId: "crb", outcomeId: "done", credential: credentialOf(requests, "crb#3") },
        NOW + 3,
      );
      expect(second.kind).toBe("accepted");
      if (second.kind !== "accepted") return;
      // Exactly ONE arm, on a fresh attempt, and the in-flight attempt can no
      // longer be overwritten by a later arrival.
      expect(attemptIds(second.dispatched)).toEqual(["djoin#4"]);
      expect(nodeOf(second.state, "djoin")).toMatchObject({
        status: "dispatched",
        attemptId: "djoin#4",
      });
      expect(nodeOf(second.state, "djoin").arrivals).toEqual([
        { from: "brc", outcome: "done", attemptId: "brc#2" },
        { from: "crb", outcome: "done", attemptId: "crb#3" },
      ]);

      expect(attemptIds(requests)).toEqual(["arb#1", "brc#2", "crb#3", "djoin#4"]);
      expect(second.state.attemptSeq).toBe(4);
      expect(
        ledger.acceptedEvents(graphId).map((event) => event.attemptId),
      ).toEqual(["arb#1", "brc#2", "crb#3"]);
    });
  });

  it("never overwrites an attempt in flight: a second arrival at join:any leaves it alone", async () => {
    await withHarness(DIAMOND_ANY, async ({ runtime, requests }) => {
      runtime.start(NOW);
      runtime.submit(
        { nodeId: "arb", outcomeId: "split", credential: credentialOf(requests, "arb#1") },
        NOW + 1,
      );
      const armed = runtime.submit(
        { nodeId: "brc", outcomeId: "done", credential: credentialOf(requests, "brc#2") },
        NOW + 2,
      );
      expect(armed.kind).toBe("accepted");
      if (armed.kind !== "accepted") return;
      // join:any — the first branch arms the convergence node.
      expect(attemptIds(armed.dispatched)).toEqual(["djoin#4"]);

      const late = runtime.submit(
        { nodeId: "crb", outcomeId: "done", credential: credentialOf(requests, "crb#3") },
        NOW + 3,
      );
      expect(late.kind).toBe("accepted");
      if (late.kind !== "accepted") return;
      // The arrival is accepted and recorded, but djoin is already running:
      // no second dispatch, and its attempt id is UNCHANGED (the old reducer
      // minted djoin#5 here and overwrote djoin#4).
      expect(late.dispatched).toEqual([]);
      expect(nodeOf(late.state, "djoin")).toMatchObject({
        status: "dispatched",
        attemptId: "djoin#4",
      });
      expect(late.state.attemptSeq).toBe(4);
      expect(nodeOf(late.state, "djoin").arrivals).toEqual([
        { from: "brc", outcome: "done", attemptId: "brc#2" },
        { from: "crb", outcome: "done", attemptId: "crb#3" },
      ]);
      expect(attemptIds(requests)).toEqual(["arb#1", "brc#2", "crb#3", "djoin#4"]);
    });
  });

  it("decides the join from the persisted arrivals after a restart", async () => {
    await withHarness(
      DIAMOND_ALL,
      async ({ runtime, plan, ledger, requests, dir }) => {
        runtime.start(NOW);
        runtime.submit(
          { nodeId: "arb", outcomeId: "split", credential: credentialOf(requests, "arb#1") },
          NOW + 1,
        );
        const first = runtime.submit(
          { nodeId: "brc", outcomeId: "done", credential: credentialOf(requests, "brc#2") },
          NOW + 2,
        );
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;

        // A NEW runtime over the SAME ledger: the arrival is not in memory,
        // only in the persisted state the acceptance transaction wrote.
        const restarted = new OutcomeGraphRuntime({
          plan,
          ledger,
          dispatch: (request) => {
            requests.push(request);
          },
          validators: EMPTY_VALIDATORS,
          artifactRoot: dir,
          credentialIsolation: testHostCredentialIsolation(dir),
          clock: () => NOW,
          mintCredential: TEST_CREDENTIAL_SOURCE,
        });
        const resumed = restarted.resume(NOW + 3);
        expect(resumed.kind).toBe("resumed");
        if (resumed.kind !== "resumed") return;
        // The half-arrived join is NOT armed (only the branch that is still
        // running is), and the arrival it is waiting on is still there.
        expect(resumed.armed.map((node) => node.nodeId)).toEqual(["crb"]);
        expect(nodeOf(resumed.state, "djoin")).toMatchObject({ status: "pending" });
        expect(nodeOf(resumed.state, "djoin").arrivals).toEqual([
          { from: "brc", outcome: "done", attemptId: "brc#2" },
        ]);

        const second = restarted.submit(
          { nodeId: "crb", outcomeId: "done", credential: credentialOf(requests, "crb#3") },
          NOW + 4,
        );
        expect(second.kind).toBe("accepted");
        if (second.kind !== "accepted") return;
        expect(attemptIds(second.dispatched)).toEqual(["djoin#4"]);
      },
    );
  });
});

describe("OutcomeGraphRuntime — a loop join is decided per round", () => {
  it("does not satisfy a new round's join with the previous round's arrival", async () => {
    await withHarness(loopJoinDeclaration(3), async ({ runtime, requests }) => {
      runtime.start(NOW);
      runtime.submit(
        { nodeId: "s", outcomeId: "next", credential: credentialOf(requests, "s#1") },
        NOW + 1,
      );
      // ROUND 1 — the join waits for both branches.
      const a1 = runtime.submit(
        { nodeId: "a", outcomeId: "done", credential: credentialOf(requests, "a#2") },
        NOW + 2,
      );
      expect(a1.kind).toBe("accepted");
      if (a1.kind !== "accepted") return;
      expect(a1.dispatched).toEqual([]);
      const b1 = runtime.submit(
        { nodeId: "b", outcomeId: "done", credential: credentialOf(requests, "b#3") },
        NOW + 3,
      );
      expect(b1.kind).toBe("accepted");
      if (b1.kind !== "accepted") return;
      expect(attemptIds(b1.dispatched)).toEqual(["j#4"]);

      // The continuation re-enters the loop at s, which re-runs BOTH branches.
      const again = runtime.submit(
        { nodeId: "j", outcomeId: "again", credential: credentialOf(requests, "j#4") },
        NOW + 4,
      );
      expect(again.kind).toBe("accepted");
      if (again.kind !== "accepted") return;
      expect(attemptIds(again.dispatched)).toEqual(["s#5"]);
      expect(again.state.loopTraversals["rounds"]).toBe(1);
      const round2 = runtime.submit(
        { nodeId: "s", outcomeId: "next", credential: credentialOf(requests, "s#5") },
        NOW + 5,
      );
      expect(round2.kind).toBe("accepted");
      if (round2.kind !== "accepted") return;
      expect(attemptIds(round2.dispatched)).toEqual(["a#6", "b#7"]);

      // ROUND 2 — a#6 settling alone must NOT satisfy the join: the branch's
      // round-1 arrival is superseded by its new attempt, so j keeps waiting on
      // the attempt that settled it instead of being re-armed.
      const a2 = runtime.submit(
        { nodeId: "a", outcomeId: "done", credential: credentialOf(requests, "a#6") },
        NOW + 6,
      );
      expect(a2.kind).toBe("accepted");
      if (a2.kind !== "accepted") return;
      expect(a2.dispatched).toEqual([]);
      expect(nodeOf(a2.state, "j")).toMatchObject({
        status: "settled",
        attemptId: "j#4",
      });
      expect(nodeOf(a2.state, "j").arrivals).toEqual([
        { from: "a", outcome: "done", attemptId: "a#6" },
      ]);

      // Both round-2 arrivals are in: exactly ONE re-arm.
      const b2 = runtime.submit(
        { nodeId: "b", outcomeId: "done", credential: credentialOf(requests, "b#7") },
        NOW + 7,
      );
      expect(b2.kind).toBe("accepted");
      if (b2.kind !== "accepted") return;
      expect(attemptIds(b2.dispatched)).toEqual(["j#8"]);
      expect(nodeOf(b2.state, "j")).toMatchObject({
        status: "dispatched",
        attemptId: "j#8",
      });
      expect(b2.state.loopTraversals["rounds"]).toBe(1);
      // One arm per round, and no arm between them.
      expect(attemptIds(requests)).toEqual([
        "s#1",
        "a#2",
        "b#3",
        "j#4",
        "s#5",
        "a#6",
        "b#7",
        "j#8",
      ]);
    });
  });
});

describe("OutcomeGraphRuntime — a cyclic candidate dependency does not arm itself", () => {
  it("waits when every candidate's arrival would be superseded by another candidate", async () => {
    await withHarness(joinCycleDeclaration(), async ({ runtime, requests, credentialOf }) => {
      runtime.start(NOW);
      const accept = (nodeId: string, outcomeId: string, attemptId: string, at: number) => {
        const result = runtime.submit(
          { nodeId, outcomeId, credential: credentialOf(attemptId) },
          at,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") throw new Error("fixture: " + attemptId + " was refused");
        return result;
      };

      // ROUND 1 — the outside satisfier z bootstraps c1 (e + z meets the
      // quorum); c2 and c3 then follow one at a time in dependency order.
      accept("a0", "clear", "a0#1", NOW + 1);
      expect(accept("z", "seed", "z#5", NOW + 2).dispatched).toEqual([]);
      accept("v", "boot", "v#3", NOW + 3);
      expect(attemptIds(accept("e", "go", "e#6", NOW + 4).dispatched)).toEqual(["c1#7"]);
      expect(attemptIds(accept("c1", "done", "c1#7", NOW + 5).dispatched)).toEqual(["c2#8"]);
      expect(attemptIds(accept("c2", "done", "c2#8", NOW + 6).dispatched)).toEqual(["c3#9"]);

      // The satisfier is withdrawn and the splitter re-armed, so every settled
      // candidate now depends on ANOTHER candidate still being settled.
      accept("u", "reset", "u#2", NOW + 7);
      accept("w", "clear", "w#4", NOW + 8);
      expect(accept("c3", "done", "c3#9", NOW + 9).dispatched).toEqual([]);

      // THE DEFECT: this advance used to mint c1#12, c2#13 and c3#14 together
      // (an odd number of candidates; an even one armed none), each on a
      // member's attempt that the same advance supersedes — the cross-round
      // mixing the join gate exists to prevent.
      const critical = accept("e", "go", "e#10", NOW + 10);
      expect(critical.dispatched).toEqual([]);
      for (const [nodeId, attemptId] of [
        ["c1", "c1#7"],
        ["c2", "c2#8"],
        ["c3", "c3#9"],
      ] as const) {
        // Waiting is not an arm and not a failure: each candidate keeps the
        // attempt it settled on, and its arrival record is the evidence.
        expect(nodeOf(critical.state, nodeId)).toMatchObject({
          status: "settled",
          attemptId,
        });
      }

      // Waiting is also not a stall: an arrival that is NOT superseded arms the
      // cycle one member at a time, in dependency order.
      expect(attemptIds(accept("z", "seed", "z#11", NOW + 11).dispatched)).toEqual(["c1#12"]);
      expect(attemptIds(accept("c1", "done", "c1#12", NOW + 12).dispatched)).toEqual(["c2#13"]);
      expect(attemptIds(accept("c2", "done", "c2#13", NOW + 13).dispatched)).toEqual(["c3#14"]);
    }, { plan: planWithoutInspector(joinCycleDeclaration()) });
  });
});
