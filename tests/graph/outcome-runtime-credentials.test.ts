/**
 * Outcome runtime — attempts are named by the credential they were issued (split from outcome-runtime.test.ts).
 */
import { describe, expect, it } from "vitest";

import {
  EMPTY_VALIDATORS,
  LINEAR,
  NOW,
  countTable,
  credentialOf,
  fieldOf,
  loopDeclaration,
  nodeOf,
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
import { attemptCredentialDigest } from "../../src/graph/outcome/attempt-credential.ts";

describe("OutcomeGraphRuntime — an attempt is named by the credential it was issued", () => {
  it("persists only the credential DIGEST on the attempt entry, and the value itself nowhere", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId }) => {
      const started = runtime.start(NOW);
      expect(started.kind).toBe("started");
      if (started.kind !== "started") return;
      const request = requests[0];
      if (request === undefined) throw new Error("fixture: work was not dispatched");
      // Issued by the runtime and DELIVERED over the dispatch channel: the
      // request carries the credential, while the attempt's own persisted entry
      // records only its digest.
      expect(request.credential).toBe(credentialOf(requests, "work#1"));
      expect(nodeOf(started.state, "work").attemptCredentialDigest).toBe(
        attemptCredentialDigest(request.credential),
      );
      expect(nodeOf(started.state, "work")).not.toHaveProperty("attemptCredential");

      const accepted = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: request.credential },
        NOW + 1,
      );
      expect(accepted.kind).toBe("accepted");
      if (accepted.kind !== "accepted") return;
      const shipCredential = credentialOf(requests, "ship#2");
      // The SETTLED entry keeps the settling attempt's DIGEST, which is what
      // lets a repeat resolve to the same attempt and replay its receipt.
      expect(nodeOf(accepted.state, "work").attemptCredentialDigest).toBe(
        attemptCredentialDigest(request.credential),
      );
      expect(nodeOf(accepted.state, "ship").attemptCredentialDigest).toBe(
        attemptCredentialDigest(shipCredential),
      );

      // The credential VALUE travels over the dispatch seam and is in no durable
      // record at all: not the state row, not an effect payload, not a receipt
      // and not an accepted event. A read-only reader of the store therefore
      // holds nothing it could present.
      const effects = ledger.pendingEffects(graphId);
      expect(effects).toHaveLength(1);
      expect(fieldOf(effects[0]?.payload, "credential")).toBeUndefined();
      const receipt = ledger.lookupReceipt({
        graphId,
        attemptId: "work#1",
        submissionId: accepted.receipt.submissionId,
      });
      for (const record of [
        JSON.stringify(effects[0]?.payload),
        JSON.stringify(receipt),
        JSON.stringify(ledger.acceptedEvents(graphId)),
        JSON.stringify(ledger.readGraphState(graphId)?.body),
      ]) {
        expect(record).not.toContain(request.credential);
        expect(record).not.toContain(shipCredential);
        expect(record).not.toContain(credentialOf(requests, "work#1"));
      }
      // The VERIFIER is there, though: the digest is what a submission is
      // checked against, and it is not the credential.
      expect(JSON.stringify(ledger.readGraphState(graphId)?.body)).toContain(
        attemptCredentialDigest(request.credential),
      );

      // A recovery report names the armed attempt but never its capability.
      const resumed = runtime.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;
      expect(resumed.armed.map((node) => node.attemptId)).toEqual(["ship#2"]);
      expect(JSON.stringify(resumed.armed)).not.toContain(request.credential);
      expect(JSON.stringify(resumed.refusals)).not.toContain(request.credential);
    });
  });

  it("refuses a late submission for a superseded attempt instead of re-binding it", async () => {
    await withHarness(loopDeclaration(3), async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const firstCredential = credentialOf(requests, "work#1");
      const accepted = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: firstCredential },
        NOW + 1,
      );
      expect(accepted.kind).toBe("accepted");
      if (accepted.kind !== "accepted") return;
      const revised = runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      expect(revised.kind).toBe("accepted");
      if (revised.kind !== "accepted") return;
      // The loop re-armed work on a NEW attempt with a NEW credential.
      expect(nodeOf(revised.state, "work")).toMatchObject({
        status: "dispatched",
        attemptId: "work#3",
      });
      const current = nodeOf(revised.state, "work").attemptCredentialDigest;
      expect(current).toBeDefined();
      expect(current).not.toBe(attemptCredentialDigest(firstCredential));
      expect(nodeOf(revised.state, "work")).not.toHaveProperty("attemptCredential");

      const before = runtime.state();
      const receiptsBefore = await countTable(dir, "ledger_receipts");
      const eventsBefore = ledger.acceptedEvents(graphId).length;

      // THE DEFECT: the same late message that was accepted for work#1 (same
      // node, same outcome, same content) arrives after the loop re-armed work.
      const late = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: firstCredential },
        NOW + 3,
      );
      expect(late.kind).toBe("refused");
      if (late.kind !== "refused") return;
      expect(late.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-unknown",
      ]);
      expect(late.refusals[0]?.path).toBe("$.credential");

      // Nothing moved: work#3 is still the attempt in flight and unsettled, no
      // new receipt exists, and work#1's own settlement was not rewound either.
      expect(runtime.state()).toEqual(before);
      const after = runtime.state();
      if (after === undefined) throw new Error("fixture: the state row is missing");
      expect(nodeOf(after, "work")).toMatchObject({
        status: "dispatched",
        attemptId: "work#3",
      });
      expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(eventsBefore);
      expect(
        ledger
          .acceptedEvents(graphId)
          .map((event) => event.attemptId)
          .sort(),
      ).toEqual(["review#2", "work#1"]);
    });
  });

  it("refuses a missing, tampered or otherwise node's credential without writing", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const workCredential = credentialOf(requests, "work#1");
      const before = runtime.state();
      const receiptsBefore = await countTable(dir, "ledger_receipts");

      // (a) no credential at all: the refusal names the missing field, and the
      // runtime never derives one from the node id.
      const missing = runtime.submit({ nodeId: "work", outcomeId: "done" }, NOW + 1);
      expect(missing.kind).toBe("refused");
      if (missing.kind !== "refused") return;
      expect(missing.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-missing",
      ]);
      expect(missing.refusals[0]?.path).toBe("$.credential");

      // (b) a tampered credential names no recorded attempt.
      const last = workCredential.slice(-1);
      const tampered =
        workCredential.slice(0, -1) + (last === "a" ? "b" : "a");
      const bad = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: tampered },
        NOW + 2,
      );
      expect(bad.kind).toBe("refused");
      if (bad.kind !== "refused") return;
      expect(bad.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-unknown",
      ]);

      // (c) another node's credential is never re-aimed at this one.
      const crossNode = runtime.submit(
        { nodeId: "ship", outcomeId: "delivered", credential: workCredential },
        NOW + 3,
      );
      expect(crossNode.kind).toBe("refused");
      if (crossNode.kind !== "refused") return;
      expect(crossNode.refusals.map((refusal) => refusal.code)).toEqual([
        "credential-node-mismatch",
      ]);
      expect(crossNode.refusals[0]?.path).toBe("$.credential");

      expect(runtime.state()).toEqual(before);
      expect(ledger.acceptedEvents(graphId)).toHaveLength(0);
      expect(await countTable(dir, "ledger_receipts")).toBe(receiptsBefore);
    });
  });

  it("still refuses an attempt id the caller supplies beside a valid credential", async () => {
    await withHarness(LINEAR, async ({ runtime, requests }) => {
      runtime.start(NOW);
      // The credential is accepted as a field; the attempt it belongs to is
      // still resolved by the runtime, so naming one is an unknown key.
      const named = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          credential: credentialOf(requests, "work#1"),
          attemptId: "work#3",
        },
        NOW + 1,
      );
      expect(named.kind).toBe("refused");
      if (named.kind !== "refused") return;
      expect(named.refusals.map((refusal) => refusal.code)).toContain(
        "malformed-proposal",
      );
      expect(
        named.refusals.some((refusal) => refusal.path === "$.attemptId"),
      ).toBe(true);
    });
  });

  it("mints an opaque high-entropy credential per attempt with the default source", async () => {
    // NO injected source: this is the runtime's own platform-CSPRNG minting.
    const dir = mkdtempSync(join(tmpdir(), "outcome-runtime-credential-"));
    let ledger: SqliteAcceptanceLedger | undefined;
    try {
      ledger = await SqliteAcceptanceLedger.create(dir);
      const declared = buildDeclaredOutcomeGraph({ declaration: loopDeclaration(3) });
      const requests: OutcomeDispatchRequest[] = [];
      const runtime = new OutcomeGraphRuntime({
        plan: declared.plan,
        ledger,
        dispatch: (request) => {
          requests.push(request);
        },
        validators: EMPTY_VALIDATORS,
        artifactRoot: dir,
        credentialIsolation: testHostCredentialIsolation(dir),
        clock: () => NOW,
      });
      runtime.start(NOW);
      const first = credentialOf(requests, "work#1");
      runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: first },
        NOW + 1,
      );
      runtime.submit(
        { nodeId: "review", outcomeId: "revise", credential: credentialOf(requests, "review#2") },
        NOW + 2,
      );
      const second = credentialOf(requests, "work#3");
      // 32 random bytes, hex-encoded: not derivable from the attempt id (the
      // value is opaque), and two attempts never share one.
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(second).toMatch(/^[0-9a-f]{64}$/);
      expect(first).not.toBe(second);
    } finally {
      ledger?.close();
      removeTempTree(dir);
    }
  });

  it("replays a duplicate submission after a restart and never re-binds the credential", async () => {
    await withHarness(LINEAR, async ({ runtime, plan, ledger, requests, graphId, dir }) => {
      runtime.start(NOW);
      const credential = credentialOf(requests, "work#1");
      const accepted = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential },
        NOW + 1,
      );
      expect(accepted.kind).toBe("accepted");
      if (accepted.kind !== "accepted") return;

      // RESTART: a fresh runtime over the same durable rows — exactly what a
      // new process constructs. Nothing about the attempt is re-minted or
      // re-bound; the credential comes from the persisted state.
      const restarted = new OutcomeGraphRuntime({
        plan,
        ledger,
        dispatch: () => undefined,
        validators: EMPTY_VALIDATORS,
        artifactRoot: dir,
        credentialIsolation: testHostCredentialIsolation(dir),
        clock: () => NOW,
      });
      const resumed = restarted.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;
      expect(resumed.armed.map((node) => node.attemptId)).toEqual(["ship#2"]);
      expect(JSON.stringify(resumed.armed)).not.toContain(credential);
      expect(nodeOf(resumed.state, "work")).toMatchObject({
        status: "settled",
        attemptId: "work#1",
      });

      const replay = restarted.submit(
        { nodeId: "work", outcomeId: "done", credential },
        NOW + 3,
      );
      expect(replay.kind).toBe("accepted");
      if (replay.kind !== "accepted") return;
      expect(replay.replayed).toBe(true);
      expect(replay.receipt).toEqual(accepted.receipt);
      // One settlement, on the original attempt: the duplicate wrote no second
      // receipt and settled no new attempt.
      expect(ledger.acceptedEvents(graphId)).toHaveLength(1);
      expect(ledger.acceptedEvents(graphId)[0]?.attemptId).toBe("work#1");
    });
  });

  it("refuses a version-1 body's in-flight attempt on resume and on submit", async () => {
    await withHarness(LINEAR, async ({ runtime, ledger, requests, graphId }) => {
      runtime.start(NOW);
      const record = ledger.readGraphState(graphId);
      if (record === undefined) throw new Error("fixture: the state row is missing");
      const body = record.body;
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new Error("fixture: the state body is not a record");
      }
      const rawNodes = (body as Record<string, unknown>).nodes;
      if (!Array.isArray(rawNodes)) throw new Error("fixture: the body carries no nodes");
      // A body exactly as the build BEFORE credentials wrote it: version 1, no
      // credential on any attempt and no arrival list (version 1 defines
      // neither).
      const v1Nodes = rawNodes.map((node) => {
        if (typeof node !== "object" || node === null) {
          throw new Error("fixture: a node entry is not a record");
        }
        const {
          attemptCredentialDigest: _digest,
          attemptCredential: _credential,
          arrivals: _arrivals,
          // Version 1 defines neither the bound input view nor the refusals of
          // version 9, so both are stripped with the rest.
          inputs: _inputs,
          inputRefusals: _refusals,
          ...rest
        } = node as Record<string, unknown>;
        return rest;
      });
      // Version 1 defines neither the credential, the arrival list NOR the
      // progress record, so all three are stripped: a body carrying a field its
      // version does not define is a shape this writer never produced.
      const { loopProgress: _progress, ...v1Body } = body as Record<string, unknown>;
      ledger.writeGraphState({
        ...record,
        body: { ...v1Body, bodyVersion: 1, nodes: v1Nodes },
        updatedAt: NOW + 1,
      });
      const before = ledger.readGraphState(graphId);

      const resumed = runtime.resume(NOW + 2);
      expect(resumed.kind).toBe("refused");
      if (resumed.kind !== "refused") throw new Error("older state resumed");
      expect(resumed.refusals.map((refusal) => refusal.code)).toEqual(["unsupported-state-version"]);

      // SUBMISSION: the credential the worker holds names no recorded attempt,
      // and the credential-less attempt is never settled in its place.
      const submitted = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, "work#1") },
        NOW + 3,
      );
      expect(submitted.kind).toBe("refused");
      if (submitted.kind !== "refused") return;
      expect(submitted.refusals.map((refusal) => refusal.code)).toEqual([
        "unsupported-state-version",
      ]);

      // The version-1 row was neither rewritten nor downgraded nor advanced.
      expect(ledger.readGraphState(graphId)).toEqual(before);
    });
  });
});
