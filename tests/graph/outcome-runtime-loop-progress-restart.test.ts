/**
 * Outcome runtime — loop-progress restart continuity, version gate and multi-group policies (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  EMPTY_VALIDATORS,
  NOW,
  TEST_CREDENTIAL_SOURCE,
  credentialOf,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import {
  progressLoopDeclaration,
  twoPolicyProgressDeclaration,
  workStep,
  reviseRound,
  onlyProgress,
  progressEntry,
  recordOf,
} from "./outcome-runtime-progress-fixture.ts";
import { join } from "node:path";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";
import { CURRENT_OUTCOME_STATE_BODY, OUTCOME_STATE_BODY_V5 } from "../../src/graph/outcome/graph-state.ts";
import { attemptCredentialDigest } from "../../src/graph/outcome/attempt-credential.ts";

describe("OutcomeGraphRuntime — loop progress is compared across rounds", () => {
  it("answers unknown when the persisted baseline was recorded under another evaluator version", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2 }),
      async ({ runtime, ledger, requests, graphId }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(onlyProgress(same.progress).unchanged).toBe(1);

        // ANOTHER BUILD recorded the baseline under evaluator version 2. The
        // reader accepts the record — a version is the compatibility FACT the
        // comparison judges, not a shape it can refuse — so the comparison is
        // what answers.
        const stored = ledger.readGraphState(graphId);
        if (stored === undefined) throw new Error("fixture: the state row is missing");
        const body = recordOf(stored.body, "the state body");
        const entries = recordOf(body.loopProgress, "loopProgress");
        const entry = recordOf(entries["revise-loop"], "the progress entry");
        ledger.writeGraphState({
          ...stored,
          body: {
            ...body,
            loopProgress: {
              ...entries,
              "revise-loop": { ...entry, version: 2 },
            },
          },
          updatedAt: NOW + 10,
        });
        const seeded = runtime.state();
        expect(progressEntry(seeded ?? same.state, "revise-loop").version).toBe(2);

        // The same revision as the baseline, under different comparison
        // semantics: unknown, never "unchanged" (nor "progressed"). The recorded
        // identity and the baseline are kept, so a restart still compares against
        // the same token, while the count is CLEARED — the streak cannot span a
        // round this comparison could not judge.
        const changed = reviseRound(runtime, requests, "work#5", "review#6", "r1", NOW + 11);
        expect(changed.kind).toBe("accepted");
        if (changed.kind !== "accepted") return;
        expect(onlyProgress(changed.progress)).toMatchObject({
          verdict: "unknown",
          unknownReason: "evaluator-identity-mismatch",
          version: 2,
          unchanged: 0,
          baseline: "r1",
          stalled: false,
        });
        expect(progressEntry(changed.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 2,
          subject: "revision",
          unchanged: 0,
          baseline: "r1",
        });
        expect(changed.state.phase).toBe("executing");
      },
    );
  });

  it("refuses a version-5 body instead of advancing it, leaving the counter it cannot trust", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2 }),
      async ({ runtime, ledger, requests, graphId }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(progressEntry(same.state, "revise-loop").unchanged).toBe(1);

        // An OLDER BUILD wrote this body: body version 5, whose counter did NOT
        // clear on an unknown, so "unchanged: 1" may stand for a streak an
        // unjudged round interrupted. It cannot be told apart from a trustworthy
        // one, so this build never advances it: recomputing the count would be
        // fabricating a comparison the run never made, and carrying it forward
        // would let a declared stopping policy fire on repetitions nobody
        // observed back to back.
        const stored = ledger.readGraphState(graphId);
        if (stored === undefined) throw new Error("fixture: the state row is missing");
        const body = recordOf(stored.body, "the state body");
        expect(body.bodyVersion).toBe(CURRENT_OUTCOME_STATE_BODY);
        const rawNodes = body.nodes;
        if (!Array.isArray(rawNodes)) throw new Error("fixture: the body carries no nodes");
        // Version 5 persisted the credential itself, never its digest, so the
        // entries are re-spelled in that layout: a body handed to the reader is
        // exactly what that version's writer would have written.
        const v5Nodes = rawNodes.map((node) => {
          const entry = recordOf(node, "a node entry");
          // Version 5 defines neither the bound input view nor the refusals of
          // version 9, so both are stripped with the digest: a body handed to the
          // reader is exactly what that version's writer would have written.
          const {
            attemptCredentialDigest: _digest,
            inputs: _inputs,
            inputRefusals: _refusals,
            ...rest
          } = entry;
          return { ...rest, attemptCredential: "fixture-credential:" + String(entry.nodeId) };
        });
        ledger.writeGraphState({
          ...stored,
          body: { ...body, bodyVersion: OUTCOME_STATE_BODY_V5, nodes: v5Nodes },
          updatedAt: NOW + 10,
        });
        expect(() => runtime.state()).toThrow("has no reader");

        const before = ledger.readGraphState(graphId);
        const workedAgain = runtime.submit(
          {
            nodeId: "work",
            outcomeId: "done",
            credential: credentialOf(requests, "work#5"),
          },
          NOW + 11,
        );
        // The attempt CANNOT BE SETTLED AT ALL: a version-5 entry carries the
        // credential itself, and this build verifies against a digest, so the
        // presented credential resolves to no attempt. Nothing is advanced and
        // nothing is granted in the body's place.
        expect(workedAgain.kind).toBe("refused");
        if (workedAgain.kind !== "refused") return;
        expect(workedAgain.refusals.map((refusal) => refusal.code)).toEqual([
          "unsupported-state-version",
        ]);

        // NOTHING was written: the older body keeps the counter it recorded, so
        // an operator can still read what the run actually measured.
        expect(ledger.readGraphState(graphId)).toEqual(before);
      },
    );
  });
  it("replays a continuation without counting it twice", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 3 }),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(progressEntry(same.state, "revise-loop").unchanged).toBe(1);

        // The SAME logical submission again: the ledger replays its receipt, the
        // join contributes no state write, and the counter does not move.
        const replay = runtime.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#4"),
            data: { revision: "r1" },
          },
          NOW + 5,
        );
        expect(replay.kind).toBe("accepted");
        if (replay.kind !== "accepted") return;
        expect(replay.replayed).toBe(true);
        expect(replay.progress).toBeUndefined();
        expect(progressEntry(replay.state, "revise-loop").unchanged).toBe(1);

        // One more comparable unchanged round counts ONCE: with the threshold at
        // three, a double-counted replay would have stopped the run here.
        const next = reviseRound(runtime, requests, "work#5", "review#6", "r1", NOW + 6);
        expect(next.kind).toBe("accepted");
        if (next.kind !== "accepted") return;
        expect(onlyProgress(next.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 2,
          stalled: false,
        });
        expect(next.state.phase).toBe("executing");
        expect(next.stop).toBeUndefined();
      },
    );
  });

  it("keeps the hard cap binding while every comparison is unknown", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 1, maxUnchanged: 3 }),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        // The first continuation is INCOMPARABLE: unknown, so it neither
        // establishes a baseline nor reaches a threshold — and the round is
        // still taken, because the soft stop is the only answer unknown can
        // never produce.
        const unknown = reviseRound(runtime, requests, "work#1", "review#2", [], NOW + 1);
        expect(unknown.kind).toBe("accepted");
        if (unknown.kind !== "accepted") return;
        expect(onlyProgress(unknown.progress)).toMatchObject({
          verdict: "unknown",
          unknownReason: "incomparable-value",
        });
        expect(unknown.state.loopTraversals["revise-loop"]).toBe(1);
        expect(progressEntry(unknown.state, "revise-loop").baseline).toBeUndefined();
        expect(progressEntry(unknown.state, "revise-loop").unchanged).toBe(0);

        // The next one exceeds the declared HARD cap: unknown progress remains
        // subject to hard limits, and the hard limit is the outer bound — the
        // run stops with loop-exhausted, and no comparison is recorded for a
        // round that is not taken.
        const capped = reviseRound(runtime, requests, "work#3", "review#4", [], NOW + 3);
        expect(capped.kind).toBe("accepted");
        if (capped.kind !== "accepted") return;
        expect(capped.state.phase).toBe("stopped");
        expect(capped.stop?.reason).toBe("loop-exhausted");
        expect(capped.progress).toBeUndefined();
        expect(progressEntry(capped.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
        });
      },
    );
  });

  it("never measures the outcome that leaves the loop", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 1 }),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;
        const worked = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#3") },
          NOW + 3,
        );
        expect(worked.kind).toBe("accepted");

        // The EXIT outcome carries NO data at all. It is not a continuation, so
        // no comparison is made and no declared subject is required: a run that
        // finishes does not enter the revision-staleness path.
        const approved = runtime.submit(
          { nodeId: "review", outcomeId: "approve", credential: credentialOf(requests, "review#4") },
          NOW + 4,
        );
        expect(approved.kind).toBe("accepted");
        if (approved.kind !== "accepted") return;
        expect(approved.progress).toBeUndefined();
        expect(approved.state.phase).toBe("complete");
        // The loop progress it does not compare is left exactly as it was.
        expect(progressEntry(approved.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 0,
          baseline: "r1",
        });
      },
    );
  });

  it("continues the same comparison after a restart: same baseline, same version", async () => {
    await withHarness(
      progressLoopDeclaration({ maxTraversals: 20, maxUnchanged: 2 }),
      async ({ runtime, plan, ledger, requests, dir }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        const same = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(same.kind).toBe("accepted");
        if (same.kind !== "accepted") return;
        expect(progressEntry(same.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 1,
          baseline: "r1",
        });

        // A NEW runtime over the SAME ledger: the baseline exists only in the
        // store, so recovery has to continue the comparison from it rather than
        // restart the counters.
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
        const resumed = restarted.resume(NOW + 5);
        expect(resumed.kind).toBe("resumed");
        if (resumed.kind !== "resumed") return;
        expect(resumed.armed.map((node) => node.nodeId)).toEqual(["work"]);
        expect(progressEntry(resumed.state, "revise-loop")).toEqual({
          loopGroupId: "revise-loop",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 1,
          baseline: "r1",
        });

        // The next round compares against that same baseline under that same
        // evaluator version, so the declared threshold is reached exactly once.
        const workedAgain = workStep(restarted, requests, "work#5", NOW + 6);
        expect(workedAgain.kind).toBe("accepted");
        const stalled = restarted.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: credentialOf(requests, "review#6"),
            data: { revision: "r1" },
          },
          NOW + 7,
        );
        expect(stalled.kind).toBe("accepted");
        if (stalled.kind !== "accepted") return;
        expect(onlyProgress(stalled.progress)).toMatchObject({
          verdict: "unchanged",
          unchanged: 2,
          baseline: "r1",
          stalled: true,
        });
        expect(stalled.stop).toMatchObject({
          reason: "progress-stalled",
          attemptId: "review#6",
          unchanged: 2,
          maxUnchanged: 2,
          evaluatorVersion: 1,
          baseline: "r1",
        });
      },
    );
  });

  it("compares every policy group that governs one continuation, and stops on the first", async () => {
    await withHarness(
      twoPolicyProgressDeclaration(1, 1),
      async ({ runtime, plan, ledger, requests, dir }) => {
        runtime.start(NOW);
        const first = reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        expect(first.kind).toBe("accepted");
        if (first.kind !== "accepted") return;
        // ONE comparison is a fact about the accepted outcome for EVERY group
        // that declares it as its continuation: both baselines are established
        // and persisted by the same commit.
        expect(
          first.progress?.map((report) => [report.loopGroupId, report.verdict, report.baseline]),
        ).toEqual([
          ["a-first", "progressed", "r1"],
          ["b-second", "progressed", "r1"],
        ]);
        expect(progressEntry(first.state, "a-first").unchanged).toBe(0);
        expect(progressEntry(first.state, "b-second").unchanged).toBe(0);

        const stopping = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(stopping.kind).toBe("accepted");
        if (stopping.kind !== "accepted") return;
        // Both groups stand ON their own threshold; the stop names the FIRST in
        // plan order, and the second counter is persisted beside it.
        expect(
          stopping.progress?.map((report) => [
            report.loopGroupId,
            report.verdict,
            report.unchanged,
            report.stalled,
          ]),
        ).toEqual([
          ["a-first", "unchanged", 1, true],
          ["b-second", "unchanged", 1, true],
        ]);
        expect(stopping.stop).toMatchObject({
          reason: "progress-stalled",
          loopGroupId: "a-first",
          unchanged: 1,
          maxUnchanged: 1,
        });

        // A NEW runtime over the SAME ledger must READ that body back: a second
        // group standing on its threshold is legal precisely because the body IS
        // stopped by the policy. The stop is reported, nothing is armed, and the
        // stopping submission's own credential still replays its receipt.
        const stoppingCredential = credentialOf(requests, "review#4");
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
        const resumed = restarted.resume(NOW + 5);
        expect(resumed.kind).toBe("resumed");
        if (resumed.kind !== "resumed") return;
        expect(resumed.stop).toMatchObject({
          reason: "progress-stalled",
          loopGroupId: "a-first",
        });
        expect(progressEntry(resumed.state, "b-second")).toEqual({
          loopGroupId: "b-second",
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          unchanged: 1,
          baseline: "r1",
        });
        expect(resumed.armed).toEqual([]);

        const replay = restarted.submit(
          {
            nodeId: "review",
            outcomeId: "revise",
            credential: stoppingCredential,
            data: { revision: "r1" },
          },
          NOW + 6,
        );
        expect(replay.kind).toBe("accepted");
        if (replay.kind !== "accepted") return;
        expect(replay.replayed).toBe(true);
        // The replay is not counted a second time.
        expect(progressEntry(replay.state, "a-first").unchanged).toBe(1);
        expect(restarted.resume(NOW + 7)).toMatchObject({ kind: "resumed" });
      },
    );
  });

  it("stops on the only group that reached its threshold when the two policies differ", async () => {
    await withHarness(
      twoPolicyProgressDeclaration(2, 1),
      async ({ runtime, requests }) => {
        runtime.start(NOW);
        reviseRound(runtime, requests, "work#1", "review#2", "r1", NOW + 1);
        const stopping = reviseRound(runtime, requests, "work#3", "review#4", "r1", NOW + 3);
        expect(stopping.kind).toBe("accepted");
        if (stopping.kind !== "accepted") return;
        expect(
          stopping.progress?.map((report) => [
            report.loopGroupId,
            report.unchanged,
            report.stalled,
          ]),
        ).toEqual([
          ["a-first", 1, false],
          ["b-second", 1, true],
        ]);
        expect(stopping.stop).toMatchObject({
          reason: "progress-stalled",
          loopGroupId: "b-second",
          maxUnchanged: 1,
        });
        // The group below its threshold keeps its own counter.
        expect(progressEntry(stopping.state, "a-first").unchanged).toBe(1);
      },
    );
  });
});
