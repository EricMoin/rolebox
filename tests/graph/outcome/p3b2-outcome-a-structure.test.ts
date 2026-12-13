/**
 * Phase 3B2 outcome runtime structure refactor — equivalence coverage:
 *   - the public runtime facade keeps its entry surface and delegates
 *     start/resume/submit/state/budget through the split modules;
 *   - restart reconciliation evaluates every strategy branch in effect order
 *     and preserves refusals/reconciliations/divergences/launches;
 *   - join-state consumes the join vocabulary directly from domain/join.ts and
 *     the retired join-strategy compatibility shell is gone.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import type { AcceptanceLedger, PendingEffectRecord } from "../../../src/graph/ledger/types.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import {
  dispatchEffectIdOf,
  normalizeOutcomeDispatch,
} from "../../../src/graph/outcome/dispatch-effects.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import * as runtimeFacade from "../../../src/graph/outcome/runtime.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import type {
  CredentialIsolationStore,
} from "../../../src/graph/outcome/credential-isolation.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const DIGEST = "sha256:" + "a".repeat(64);

const tmpDirs: string[] = [];
afterEach(() => {
  removeTempTrees(tmpDirs);
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function declarationFor(graphId: string, nodeIds: readonly string[]): GraphDeclarationV3 {
  return {
    version: 3,
    name: graphId,
    nodes: nodeIds.map((id) => ({
      id,
      agent: "agent." + id,
      prompt: "Work " + id + ".",
      outcomes: [{ id: "done" }],
    })),
    edges: [],
  };
}

describe("P3B2 outcome runtime facade", () => {
  it("keeps the class entry and its prototype surface on runtime.ts", () => {
    expect(Object.keys(runtimeFacade)).toEqual(["OutcomeGraphRuntime"]);
    for (const method of [
      "start",
      "reexecute",
      "submit",
      "settleNatural",
      "settleHostCompletion",
      "settleHostDerivedCompletion",
      "resume",
      "state",
      "recordUsage",
      "budgetReport",
    ]) {
      expect(typeof (OutcomeGraphRuntime.prototype as unknown as Record<string, unknown>)[method])
        .toBe("function");
    }
  });

  it("drives start, resume and submit through the split operation modules", async () => {
    const dir = makeTmpDir("p3b2-outcome-facade-");
    const declared = buildDeclaredOutcomeGraph({
      declaration: declarationFor("graph.p3b2.outcome.facade", ["work"]),
    });
    const ledger = await SqliteAcceptanceLedger.create(dir);
    const requests: OutcomeDispatchRequest[] = [];
    try {
      const runtime = new OutcomeGraphRuntime({
        plan: declared.plan,
        ledger,
        dispatch: {
          create: (request) => {
            requests.push(request);
          },
          lookup: () => ({ kind: "unknown" as const, reason: "no host script" }),
        },
        validators: createValidatorRegistry([]),
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: testHostCredentialIsolation(dir),
        mintCredential: () => "credential:facade",
      });
      expect(runtime.graphId).toBe(declared.plan.graphId);
      expect(runtime.planRevision).toBe(declared.plan.planRevision);

      const started = runtime.start(NOW);
      expect(started.kind).toBe("started");
      expect(runtime.state()?.phase).toBe("executing");
      expect(requests.map((request) => request.attemptId)).toEqual(["work#1"]);

      const resumed = runtime.resume(NOW + 1);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;
      expect(resumed.refusals).toEqual([]);
      expect(resumed.dispatched).toEqual([]);
      expect(resumed.reconciled.map((entry) => entry.reason)).toEqual(["recorded-started"]);

      const submitted = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: "credential:facade" },
        NOW + 2,
      );
      expect(submitted.kind).toBe("accepted");
      expect(runtime.state()?.phase).toBe("complete");
    } finally {
      ledger.close();
    }
  });
});

describe("P3B2 dispatch recovery reconcile strategies", () => {
  function dispatchEffect(
    planGraphId: string,
    attemptId: string,
    payload: unknown,
    status: "pending" | "started" = "pending",
  ): PendingEffectRecord {
    return {
      graphId: planGraphId,
      effectId: dispatchEffectIdOf(attemptId),
      attemptId,
      kind: "dispatch",
      payload,
      createdAt: NOW,
      status,
    };
  }

  it("evaluates every branch in effect order with equivalent dispositions", () => {
    const nodeIds = [
      "settled",
      "drifted",
      "badagent",
      "nodigest",
      "started",
      "unknown",
      "created",
      "stopped",
      "launched",
      "failure",
      "lost",
    ];
    const graphId = "graph.p3b2.outcome.reconcile";
    const plan = buildDeclaredOutcomeGraph({
      declaration: declarationFor(graphId, nodeIds),
    }).plan;
    const payload = (nodeId: string, attemptId = nodeId + "#1", agent = "agent." + nodeId) => ({
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      nodeId,
      attemptId,
      agent,
      prompt: "Work " + nodeId + ".",
    });
    const state = {
      nodes: [
        { nodeId: "settled", status: "settled", attemptId: "settled#1" },
        { nodeId: "drifted", status: "dispatched", attemptId: "drifted#1", attemptCredentialDigest: DIGEST },
        { nodeId: "badagent", status: "dispatched", attemptId: "badagent#1", attemptCredentialDigest: DIGEST },
        { nodeId: "nodigest", status: "dispatched", attemptId: "nodigest#1" },
        { nodeId: "started", status: "dispatched", attemptId: "started#1", attemptCredentialDigest: DIGEST },
        { nodeId: "unknown", status: "dispatched", attemptId: "unknown#1", attemptCredentialDigest: DIGEST },
        { nodeId: "created", status: "dispatched", attemptId: "created#1", attemptCredentialDigest: DIGEST },
        { nodeId: "stopped", status: "dispatched", attemptId: "stopped#1", attemptCredentialDigest: DIGEST },
        { nodeId: "launched", status: "dispatched", attemptId: "launched#1", attemptCredentialDigest: DIGEST },
        { nodeId: "failure", status: "dispatched", attemptId: "failure#1", attemptCredentialDigest: DIGEST },
        { nodeId: "lost", status: "dispatched", attemptId: "lost#1", attemptCredentialDigest: DIGEST },
      ],
    } as unknown as OutcomeGraphState;

    const effects: PendingEffectRecord[] = [
      dispatchEffect(graphId, "malformed#1", null),
      dispatchEffect(graphId, "settled#1", payload("settled")),
      dispatchEffect(graphId, "drifted#2", payload("drifted", "drifted#2")),
      dispatchEffect(graphId, "unarmed#1", payload("unarmed")),
      dispatchEffect(graphId, "badagent#1", payload("badagent", "badagent#1", "agent.wrong")),
      dispatchEffect(graphId, "nodigest#1", payload("nodigest")),
      dispatchEffect(graphId, "started#1", payload("started"), "started"),
      dispatchEffect(graphId, "unknown#1", payload("unknown")),
      dispatchEffect(graphId, "created#1", payload("created")),
      dispatchEffect(graphId, "stopped#1", payload("stopped")),
      dispatchEffect(graphId, "launched#1", payload("launched")),
      dispatchEffect(graphId, "failure#1", payload("failure")),
      dispatchEffect(graphId, "lost#1", payload("lost")),
    ];

    const order: string[] = [];
    const markedDone: string[] = [];
    const markedStarted: string[] = [];
    const lookups: string[] = [];
    const resolves: string[] = [];
    const creates: string[] = [];
    const credentials = new Map([
      ["unknown#1", "credential:unknown-secret"],
      ["launched#1", "credential:launch"],
      ["failure#1", "credential:failure"],
    ]);
    const lookupAnswers = new Map<string, ReturnType<typeof lookupOf>>([
      ["started#1", lookupOf("absent")],
      ["unknown#1", lookupOf("unknown", "host lookup echoed credential:unknown-secret")],
      ["created#1", lookupOf("created")],
      ["stopped#1", lookupOf("absent")],
      ["launched#1", lookupOf("absent")],
      ["failure#1", lookupOf("absent")],
      ["lost#1", lookupOf("absent")],
    ]);
    function lookupOf(
      kind: "absent" | "created" | "unknown",
      reason?: string,
    ): { kind: "absent" } | { kind: "created" } | { kind: "unknown"; reason: string } {
      if (kind === "unknown") return { kind, reason: reason ?? "unknown" };
      return { kind };
    }
    const stopDecision = {
      graphId,
      runId: "run-1",
      nodeId: "stopped",
      attemptId: "stopped#1",
      command: "failure" as const,
      reason: "worker died",
      decidedAt: NOW + 1,
    };
    const ledger = {
      pendingEffects: () => effects,
      markEffectDone: (_graphId: string, effectId: string) => {
        markedDone.push(effectId);
        return { kind: "unchanged", effect: effects[0] };
      },
      markEffectStarted: (_graphId: string, effectId: string) => {
        markedStarted.push(effectId);
        return { kind: "transitioned", effect: effects[0] };
      },
      runs: {
        controlDecisions: () => [stopDecision],
        readRunControl: () => undefined,
      },
    } as unknown as AcceptanceLedger;
    const store: CredentialIsolationStore = {
      remember: () => undefined,
      resolve: (identity) => {
        resolves.push(identity.attemptId);
        return credentials.get(identity.attemptId);
      },
    };
    const recovery = new OutcomeDispatchRecovery({
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      plan,
      ledger,
      dispatch: normalizeOutcomeDispatch({
        create: (request) => {
          order.push("create:" + request.attemptId);
          creates.push(request.attemptId);
          if (request.attemptId === "failure#1") {
            throw new Error("create echoed " + request.credential);
          }
        },
        lookup: (key) => {
          order.push("lookup:" + key.attemptId);
          lookups.push(key.attemptId);
          const answer = lookupAnswers.get(key.attemptId);
          if (answer === undefined) throw new Error("unexpected lookup " + key.attemptId);
          return answer;
        },
      }),
      reissueFence: undefined,
      credentialStore: store,
      credentialSource: () => "credential:reissued",
    });

    const result = recovery.reconcile(state, NOW + 5);
    if ("refusal" in result) throw new Error("expected a reconcile report");

    expect(result.refusals.map((refusal) => refusal.code)).toEqual([
      "malformed-effect",
      "state-ledger-disagreement",
      "state-ledger-disagreement",
      "malformed-effect",
      "credential-missing",
      "dispatch-unreconciled",
      "dispatch-unreconciled",
      "attempt-stopped",
      "dispatch-failed",
      "credential-reissue-forbidden",
    ]);
    expect(result.reconciled).toEqual([
      { effectId: dispatchEffectIdOf("settled#1"), attemptId: "settled#1", reason: "attempt-settled" },
      { effectId: dispatchEffectIdOf("created#1"), attemptId: "created#1", reason: "host-reported-created" },
    ]);
    expect(result.divergences).toEqual([
      {
        effectId: dispatchEffectIdOf("started#1"),
        attemptId: "started#1",
        local: "started",
        host: "absent",
        resolution: "reported-unreconciled",
      },
      {
        effectId: dispatchEffectIdOf("created#1"),
        attemptId: "created#1",
        local: "pending",
        host: "created",
        resolution: "reconciled-started",
      },
    ]);
    expect(result.launched.map((request) => request.attemptId)).toEqual(["launched#1"]);
    expect(result.reissued).toBe(false);
    for (const field of [
      result.launched,
      result.reconciled,
      result.divergences,
      result.refusals,
    ]) {
      expect(Object.isFrozen(field)).toBe(true);
    }
    expect(markedDone).toEqual([dispatchEffectIdOf("settled#1")]);
    expect(markedStarted).toEqual([dispatchEffectIdOf("created#1"), dispatchEffectIdOf("launched#1")]);
    expect(lookups).toEqual([
      "started#1",
      "unknown#1",
      "created#1",
      "stopped#1",
      "launched#1",
      "failure#1",
      "lost#1",
    ]);
    expect(resolves).toEqual(["unknown#1", "launched#1", "failure#1", "lost#1"]);
    expect(creates).toEqual(["launched#1", "failure#1"]);
    expect(order).toEqual([
      "lookup:started#1",
      "lookup:unknown#1",
      "lookup:created#1",
      "lookup:stopped#1",
      "lookup:launched#1",
      "create:launched#1",
      "lookup:failure#1",
      "create:failure#1",
      "lookup:lost#1",
    ]);
    const unknownRefusal = result.refusals.find(
      (refusal) => refusal.code === "dispatch-unreconciled" &&
        refusal.message.includes("was committed but its execution cannot be established"),
    );
    expect(unknownRefusal?.message).toContain("[redacted attempt credential]");
    expect(unknownRefusal?.message).not.toContain("credential:unknown-secret");
    const failedRefusal = result.refusals.find((refusal) => refusal.code === "dispatch-failed");
    expect(failedRefusal?.message).toContain("[redacted attempt credential]");
    expect(failedRefusal?.message).not.toContain("credential:failure");
    expect(result.refusals.find((refusal) => refusal.code === "attempt-stopped")?.message)
      .toContain('failure');
  });
});

describe("P3B2 join-strategy retirement", () => {
  it("reads the join vocabulary directly from domain/join without the compatibility shell", () => {
    const joinState = readFileSync(
      join(REPO_ROOT, "src/graph/outcome/join-state.ts"),
      "utf8",
    );
    expect(joinState).toContain('from "../domain/join.ts"');
    expect(joinState).not.toContain("join-strategy");
    expect(existsSync(join(REPO_ROOT, "src/graph/join-strategy.ts"))).toBe(false);
  });
});
