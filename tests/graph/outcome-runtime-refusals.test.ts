/**
 * Outcome runtime — refusals leave the graph exactly where it was (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  GATED,
  GATE_ID,
  GATE_VERSION,
  LINEAR,
  NOW,
  TEST_CREDENTIAL_SOURCE,
  attemptIds,
  countTable,
  credentialOf,
  gatedRegistry,
  nodeOf,
  stripAcceptanceRows,
  withHarness,
} from "./outcome-runtime-fixture.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempTree } from "./helpers/temp-dirs.ts";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";
import { SqliteAcceptanceLedger } from "../../src/graph/ledger/sqlite-ledger.ts";
import { OutcomeGraphRuntime, type OutcomeDispatchRequest } from "../../src/graph/outcome/runtime.ts";
import type { ValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { createExecutionProtocolRegistry } from "../../src/graph/protocol/execution-protocol.ts";

describe("OutcomeGraphRuntime — refusals leave the graph exactly where it was", () => {
  it("refuses a credential aimed at a node with no attempt in flight", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      // ship is declared by the plan but has never been dispatched, so the only
      // credential in hand belongs to work — and it is never re-aimed.
      const result = runtime.submit(
        {
          nodeId: "ship",
          outcomeId: "delivered",
          credential: credentialOf(requests, "work#1"),
        },
        NOW + 1,
      );
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-node-mismatch",
      ]);
      expect(result.refusals[0]?.path).toBe("$.credential");
      // A credential that names nothing is refused too — the node's current
      // attempt is never substituted for it.
      const forged = runtime.submit(
        { nodeId: "ship", outcomeId: "delivered", credential: "never-issued" },
        NOW + 2,
      );
      expect(forged.kind).toBe("refused");
      if (forged.kind !== "refused") return;
      expect(forged.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-unknown",
      ]);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(0);
      expect(await countTable(dir, "ledger_receipts")).toBe(0);
    });
  });

  it("refuses a submission before start, writing nothing", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, graphId, dir }) => {
      const result = runtime.submit(
        { nodeId: "work", outcomeId: "done" },
        NOW,
      );
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toContain(
        "graph-not-started",
      );
      expect(ledger.readGraphState(graphId)).toBeUndefined();
      expect(await countTable(dir, "ledger_receipts")).toBe(0);
    });
  });

  it("records a failed gate as a rejected receipt and moves no state", async () => {
    await withHarness(
      GATED,
      async ({ runtime, ledger, requests, graphId, dir }) => {
        runtime.start(NOW);
        const before = runtime.state();
        const result = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        expect(result.kind).toBe("rejected");
        if (result.kind !== "rejected") return;
        expect(result.decision.kind).toBe("rejected");
        expect(
          result.decision.requirements.map((entry) => entry.outcome.kind),
        ).toEqual(["fail"]);
        expect(result.receipt.decision).toBe("rejected");
        // The receipt records the rejection; the attempt stays open and the
        // graph does not move: no event, no successor effect, no state change,
        // no successor dispatched. The only unsettled row is the entry attempt's
        // own dispatch, committed by `start()`.
        expect(ledger.acceptedEvents(graphId)).toHaveLength(0);
        expect(ledger.pendingEffects(graphId).map((effect) => effect.effectId)).toEqual([
          "dispatch:work#1",
        ]);
        expect(runtime.state()).toEqual(before);
        expect(attemptIds(requests)).toEqual(["work#1"]);
        expect(await countTable(dir, "ledger_receipts")).toBe(1);
        // The same content submitted again replays the rejected receipt.
        const again = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 2,
        );
        expect(again.kind).toBe("rejected");
        if (again.kind !== "rejected") return;
        expect(again.replayed).toBe(true);
        expect(again.receipt).toEqual(result.receipt);
        expect(await countTable(dir, "ledger_receipts")).toBe(1);
      },
      {
        validators: gatedRegistry({ kind: "fail", reason: "gate says no" }),
        supportedValidators: [{ validator: GATE_ID, version: GATE_VERSION }],
      },
    );
  });

  it("accepts when the gate passes, so the rejection above is the gate's doing", async () => {
    await withHarness(
      GATED,
      async ({ runtime, ledger, requests, graphId }) => {
        runtime.start(NOW);
        const result = runtime.submit(
          { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
          NOW + 1,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") return;
        expect(ledger.acceptedEvents(graphId)).toHaveLength(1);
        expect(nodeOf(result.state, "ship").status).toBe("dispatched");
      },
      {
        validators: gatedRegistry({ kind: "pass" }),
        supportedValidators: [{ validator: GATE_ID, version: GATE_VERSION }],
      },
    );
  });

  it("lets a passing re-evaluation supersede a rejection while no accepted event exists", async () => {
    // Two runtimes over ONE ledger: a rejected gate is recorded first, then the
    // same content is resubmitted while the gate still fails (a replay), and
    // finally the external gate is repaired and the SAME content is resubmitted
    // again. The acceptance must supersede the stale rejection; once accepted,
    // later identical submissions stay idempotent replays.
    const dir = mkdtempSync(join(tmpdir(), "outcome-runtime-replay-decision-"));
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const declared = buildDeclaredOutcomeGraph({
        declaration: GATED,
        supportedValidators: [{ validator: GATE_ID, version: GATE_VERSION }],
      });
      const requests: OutcomeDispatchRequest[] = [];
      const build = (validators: ValidatorRegistry): OutcomeGraphRuntime =>
        new OutcomeGraphRuntime({
          plan: declared.plan,
          ledger,
          dispatch: (request) => {
            requests.push(request);
          },
          validators,
          artifactRoot: dir,
          credentialIsolation: testHostCredentialIsolation(dir),
          clock: () => NOW,
          mintCredential: TEST_CREDENTIAL_SOURCE,
        });
      const proposal = () => ({
        nodeId: "work",
        outcomeId: "done",
        credential: credentialOf(requests, "work#1"),
      });

      const failing = build(gatedRegistry({ kind: "fail", reason: "not yet" }));
      expect(failing.start(NOW).kind).toBe("started");
      const first = failing.submit(proposal(), NOW + 1);
      expect(first.kind).toBe("rejected");
      if (first.kind !== "rejected") return;
      expect(first.replayed).toBe(false);
      const stateAfterRejection = JSON.stringify(
        ledger.readGraphState(declared.graphId),
      );

      // The gate still fails: identical content replays the persisted rejection.
      const rejectedReplay = failing.submit(proposal(), NOW + 2);
      expect(rejectedReplay.kind).toBe("rejected");
      if (rejectedReplay.kind !== "rejected") return;
      expect(rejectedReplay.replayed).toBe(true);
      expect(rejectedReplay.receipt).toEqual(first.receipt);
      expect(JSON.stringify(ledger.readGraphState(declared.graphId))).toBe(
        stateAfterRejection,
      );
      expect(ledger.acceptedEvents(declared.graphId)).toHaveLength(0);

      // The external condition is repaired: the IDENTICAL proposal is
      // re-evaluated and commits, superseding the rejected receipt.
      const passing = build(gatedRegistry({ kind: "pass" }));
      const accepted = passing.submit(proposal(), NOW + 3);
      expect(accepted.kind).toBe("accepted");
      if (accepted.kind !== "accepted") return;
      expect(accepted.replayed).toBe(false);
      expect(accepted.receipt.decision).toBe("accepted");
      expect(accepted.receipt.submissionId).toBe(first.receipt.submissionId);
      const receipt = ledger.lookupReceipt({
        graphId: declared.graphId,
        attemptId: "work#1",
        submissionId: first.receipt.submissionId,
      });
      expect(receipt?.decision).toBe("accepted");
      expect(ledger.acceptedEvents(declared.graphId)).toHaveLength(1);
      expect(nodeOf(accepted.state, "work").status).toBe("settled");

      // Accepted is final: an identical resubmission replays the acceptance,
      // even if the gate's answer changes later.
      const replayed = build(gatedRegistry({ kind: "fail", reason: "late regression" }))
        .submit(proposal(), NOW + 4);
      expect(replayed.kind).toBe("accepted");
      if (replayed.kind !== "accepted") return;
      expect(replayed.replayed).toBe(true);
      expect(ledger.acceptedEvents(declared.graphId)).toHaveLength(1);
    } finally {
      ledger.close();
      removeTempTree(dir);
    }
  });

  it("rolls the acceptance back when the state and the ledger disagree", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const first = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 1,
      );
      expect(first.kind).toBe("accepted");
      if (first.kind !== "accepted") return;
      const before = runtime.state();

      // FORCED MID-TRANSACTION FAILURE: the state says work settled, but the
      // ledger holds no accepted event to corroborate it. The join refuses
      // inside the acceptance transaction, so the transaction rolls back
      // completely — nothing from this submission survives.
      await stripAcceptanceRows(dir);
      const result = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          credential: credentialOf(requests, "work#1"),
          data: { retry: true },
        },
        NOW + 2,
      );
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toContain(
        "state-ledger-disagreement",
      );
      expect(runtime.state()).toEqual(before);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(0);
      expect(ledger.pendingEffects(graphId)).toHaveLength(0);
      // The only receipt is the one the FIRST submission committed.
      expect(await countTable(dir, "ledger_receipts")).toBe(1);
    });
  });

  it("refuses to run when no outcome-protocol handler is registered", async () => {
    await withHarness(
      LINEAR,
      async ({ runtime, ledger, graphId, dir }) => {
        const started = runtime.start(NOW);
        expect(started.kind).toBe("refused");
        if (started.kind !== "refused") return;
        expect(started.refusals.map((refusal) => refusal.code)).toContain(
          "protocol-unavailable",
        );
        const submitted = runtime.submit(
          { nodeId: "work", outcomeId: "done" },
          NOW + 1,
        );
        expect(submitted.kind).toBe("refused");
        expect(ledger.readGraphState(graphId)).toBeUndefined();
        expect(await countTable(dir, "ledger_receipts")).toBe(0);
      },
      { protocols: createExecutionProtocolRegistry({ handlers: [] }) },
    );
  });
});
