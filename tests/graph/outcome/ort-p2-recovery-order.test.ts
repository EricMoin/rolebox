/**
 * Phase 2A — outcome runtime P2 regressions (P2-2, P2-5, P2-6, P2-7).
 *
 * These pin the order/unblocking rules of dispatch recovery:
 *   - a stopped attempt is refused BEFORE a lost credential is resolved or
 *     re-issued (no state rewrite, no fence claim, no store write);
 *   - started / host-created / host-unknown dispositions never depend on a
 *     credential that the host store can no longer produce;
 *   - a storage/programming failure while re-issuing is thrown instead of being
 *     disguised as `credential-missing`;
 *   - `resume` checks the effect inventory before its side effects and throws
 *     (never returns `refused`) when a post-commit inventory read fails.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import type { AcceptanceLedger, PendingEffectRecord } from "../../../src/graph/ledger/types.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import { normalizeOutcomeDispatch } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import {
  OutcomeGraphRuntime,
  type AttemptCredentialReissueFence,
  type OutcomeDispatchAdapter,
} from "../../../src/graph/outcome/runtime.ts";
import type {
  CredentialIsolationAdapterV3,
  CredentialIsolationStore,
} from "../../../src/graph/outcome/credential-isolation.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;

const DECLARATION: GraphDeclarationV3 = {
  version: 3,
  name: "p2.recovery-order",
  nodes: [
    { id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] },
  ],
  edges: [],
};

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  removeTempTrees(tmpDirs);
});

function planOf() {
  return buildDeclaredOutcomeGraph({ declaration: DECLARATION }).plan;
}

interface StoreFixture {
  readonly capability: CredentialIsolationAdapterV3;
  readonly calls: { remember: number; resolve: number };
  readonly values: Map<string, string>;
}

function credentialStore(dir: string, values = new Map<string, string>()): StoreFixture {
  const calls = { remember: 0, resolve: 0 };
  const store: CredentialIsolationStore = {
    remember: (identity, credential) => {
      calls.remember += 1;
      values.set(identity.attemptId, credential);
      return undefined;
    },
    resolve: (identity) => {
      calls.resolve += 1;
      return values.get(identity.attemptId);
    },
  };
  const capability: CredentialIsolationAdapterV3 = {
    version: 3,
    id: "test:recovery-order",
    credentialStoreRoot: dir,
    guarantees: { digestOnlyPersistedState: true, perAttemptDelivery: true },
    durableCredentialStore: "none",
    store,
  };
  return { capability, calls, values };
}

function baseRuntimeOptions(dir: string, ledger: AcceptanceLedger) {
  return {
    plan: planOf(),
    ledger,
    validators: createValidatorRegistry([]),
    artifactRoot: dir,
    clock: () => NOW,
  } as const;
}

function nodeOf(runtime: OutcomeGraphRuntime) {
  const state = runtime.state();
  if (state === undefined) throw new Error("fixture: no persisted state");
  const node = state.nodes.find((entry) => entry.nodeId === "work");
  if (node === undefined) throw new Error("fixture: no work node");
  return node;
}

/**
 * Commit a START whose delivery throws synchronously: the effect row is left
 * durable `pending` with a recorded credential digest, exactly the crash window
 * recovery reconciles.
 */
function leavePendingEffect(
  dir: string,
  ledger: AcceptanceLedger,
): { store: StoreFixture; attemptId: string; digest: string } {
  const store = credentialStore(dir);
  const plan = planOf();
  const runtime = new OutcomeGraphRuntime({
    ...baseRuntimeOptions(dir, ledger),
    dispatch: {
      create: () => {
        throw new Error("fixture: platform refused the delivery");
      },
      lookup: () => ({ kind: "absent" as const }),
    },
    mintCredential: () => "credential:initial",
    credentialIsolation: store.capability,
  });
  expect(() => runtime.start(NOW)).toThrow();
  const node = nodeOf(runtime);
  if (node.status !== "dispatched") {
    throw new Error("fixture: work node is not dispatched");
  }
  expect(plan.graphId).toBe(DECLARATION.name);
  return { store, attemptId: node.attemptId, digest: node.attemptCredentialDigest };
}

describe("P2-2 — a stopped attempt is refused before any credential re-issue", () => {
  it("does not resolve, re-issue, claim the fence or rewrite state for a stopped pending effect", async () => {
    const dir = makeTmpDir("ort-p2-2-stop-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const { attemptId } = leavePendingEffect(dir, ledger);
      const run = ledger.runs.readRun(plan.graphId);
      if (run === undefined) throw new Error("fixture: start minted no run");
      const written = ledger.runs.writeControlDecision({
        decision: Object.freeze({
          graphId: plan.graphId,
          runId: run.runId,
          nodeId: "work",
          attemptId,
          command: "failure" as const,
          reason: "the worker died",
          decidedAt: NOW + 1,
        }),
      });
      expect(written.kind).toBe("recorded");

      const lost = credentialStore(dir);
      let mintCalls = 0;
      let claimCalls = 0;
      const fence: AttemptCredentialReissueFence = {
        claim: () => {
          claimCalls += 1;
          return { kind: "claimed" as const, ownerId: "test-owner" };
        },
        abandon: () => {},
      };
      const creates: string[] = [];
      const runtime = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, ledger),
        dispatch: {
          create: (request) => {
            creates.push(request.attemptId);
          },
          lookup: () => ({ kind: "absent" as const }),
        },
        mintCredential: () => {
          mintCalls += 1;
          return "credential:reissued";
        },
        credentialIsolation: lost.capability,
        reissueFence: fence,
      });
      const recordBefore = ledger.readGraphState(plan.graphId);
      const stateBefore = runtime.state();
      const resumed = runtime.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;

      expect(resumed.refusals.map((refusal) => refusal.code)).toEqual(["attempt-stopped"]);
      expect(resumed.dispatched).toEqual([]);
      expect(resumed.reconciled).toEqual([]);
      expect(resumed.divergences).toEqual([]);

      // NO SIDE EFFECT HAPPENED: no state rewrite, no credential mint/claim/write.
      expect(ledger.readGraphState(plan.graphId)).toEqual(recordBefore);
      expect(runtime.state()).toEqual(stateBefore);
      expect(claimCalls).toBe(0);
      expect(mintCalls).toBe(0);
      expect(lost.calls.remember).toBe(0);
      expect(lost.calls.resolve).toBe(0);
      expect(creates).toEqual([]);
      expect(ledger.pendingEffects(plan.graphId).map((effect) => effect.status)).toEqual([
        "pending",
      ]);
    } finally {
      ledger.close();
    }
  });
});

describe("P2-7 — no-credential dispositions do not wait on credential resolution", () => {
  it("reconciles a pending effect the host reports created even when its credential is lost", async () => {
    const dir = makeTmpDir("ort-p2-7-created-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const { attemptId, digest } = leavePendingEffect(dir, ledger);
      const lost = credentialStore(dir);
      let mintCalls = 0;
      let creates = 0;
      const runtime = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, ledger),
        dispatch: {
          create: () => {
            creates += 1;
          },
          lookup: () => ({ kind: "created" as const }),
        },
        mintCredential: () => {
          mintCalls += 1;
          return "credential:reissued";
        },
        credentialIsolation: lost.capability,
      });
      const recordBefore = ledger.readGraphState(plan.graphId);
      const resumed = runtime.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;

      const effectId = "dispatch:" + attemptId;
      expect(resumed.refusals).toEqual([]);
      expect(resumed.dispatched).toEqual([]);
      expect(resumed.reconciled).toEqual([
        { effectId, attemptId, reason: "host-reported-created" },
      ]);
      expect(resumed.divergences).toEqual([
        {
          effectId,
          attemptId,
          local: "pending",
          host: "created",
          resolution: "reconciled-started",
        },
      ]);
      expect(ledger.pendingEffects(plan.graphId).map((effect) => effect.status)).toEqual([
        "started",
      ]);
      expect(creates).toBe(0);
      expect(mintCalls).toBe(0);
      expect(lost.calls.remember).toBe(0);
      expect(lost.calls.resolve).toBe(0);
      expect(ledger.readGraphState(plan.graphId)).toEqual(recordBefore);
      expect(nodeOf(runtime)).toMatchObject({
        status: "dispatched",
        attemptId,
        attemptCredentialDigest: digest,
      });
    } finally {
      ledger.close();
    }
  });

  it("reports a pending effect the host cannot decide as dispatch-unreconciled with the host reason", async () => {
    const dir = makeTmpDir("ort-p2-7-unknown-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const { attemptId, digest } = leavePendingEffect(dir, ledger);
      const lost = credentialStore(dir);
      let mintCalls = 0;
      let creates = 0;
      const runtime = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, ledger),
        dispatch: {
          create: () => {
            creates += 1;
          },
          lookup: () => ({
            kind: "unknown" as const,
            reason: "the platform execution index did not answer",
          }),
        },
        mintCredential: () => {
          mintCalls += 1;
          return "credential:reissued";
        },
        credentialIsolation: lost.capability,
      });
      const recordBefore = ledger.readGraphState(plan.graphId);
      const resumed = runtime.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;

      expect(resumed.refusals.map((refusal) => refusal.code)).toEqual([
        "dispatch-unreconciled",
      ]);
      expect(resumed.refusals[0]?.message).toContain(
        "the platform execution index did not answer",
      );
      expect(resumed.dispatched).toEqual([]);
      expect(resumed.reconciled).toEqual([]);
      expect(resumed.divergences).toEqual([]);
      expect(creates).toBe(0);
      expect(mintCalls).toBe(0);
      expect(lost.calls.remember).toBe(0);
      expect(ledger.pendingEffects(plan.graphId).map((effect) => effect.status)).toEqual([
        "pending",
      ]);
      expect(ledger.readGraphState(plan.graphId)).toEqual(recordBefore);
      expect(nodeOf(runtime)).toMatchObject({ attemptCredentialDigest: digest });
      expect(attemptId).toBeTruthy();
    } finally {
      ledger.close();
    }
  });

  it("reconciles a started effect as recorded-started without needing its lost credential", async () => {
    const dir = makeTmpDir("ort-p2-7-started-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const store = credentialStore(dir);
      const first = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, ledger),
        dispatch: {
          create: () => {},
          lookup: () => ({ kind: "unknown" as const, reason: "no script" }),
        },
        mintCredential: () => "credential:initial",
        credentialIsolation: store.capability,
      });
      const started = first.start(NOW);
      expect(started.kind).toBe("started");
      const node = nodeOf(first);
      if (node.status !== "dispatched") throw new Error("fixture: work not dispatched");
      expect(ledger.pendingEffects(plan.graphId).map((effect) => effect.status)).toEqual([
        "started",
      ]);

      const lost = credentialStore(dir);
      let mintCalls = 0;
      let creates = 0;
      const second = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, ledger),
        dispatch: {
          create: () => {
            creates += 1;
          },
          lookup: () => ({ kind: "unknown" as const, reason: "host cannot see its old row" }),
        },
        mintCredential: () => {
          mintCalls += 1;
          return "credential:reissued";
        },
        credentialIsolation: lost.capability,
      });
      const resumed = second.resume(NOW + 2);
      expect(resumed.kind).toBe("resumed");
      if (resumed.kind !== "resumed") return;
      expect(resumed.refusals).toEqual([]);
      expect(resumed.reconciled).toEqual([
        {
          effectId: "dispatch:" + node.attemptId,
          attemptId: node.attemptId,
          reason: "recorded-started",
        },
      ]);
      expect(resumed.dispatched).toEqual([]);
      expect(creates).toBe(0);
      expect(mintCalls).toBe(0);
      expect(lost.calls.remember).toBe(0);
      expect(lost.calls.resolve).toBe(0);
    } finally {
      ledger.close();
    }
  });
});

describe("P2-5 — credential re-issue does not swallow unexpected errors", () => {
  it("rethrows a storage failure instead of returning a refusal", () => {
    const plan = planOf();
    const digest = "sha256:" + "0".repeat(64);
    const effect: PendingEffectRecord = {
      graphId: plan.graphId,
      effectId: "dispatch:work#1",
      attemptId: "work#1",
      kind: "dispatch",
      payload: {
        graphId: plan.graphId,
        planRevision: plan.planRevision,
        nodeId: "work",
        attemptId: "work#1",
        agent: "agent.work",
        prompt: "Do the work.",
      },
      createdAt: NOW,
      status: "pending",
    };
    const state = {
      nodes: [{
        nodeId: "work",
        status: "dispatched",
        attemptId: "work#1",
        attemptCredentialDigest: digest,
      }],
    } as unknown as OutcomeGraphState;
    const sentinel = new Error("ledger write exploded");
    const ledger = {
      pendingEffects: () => [effect],
      runInTransaction: () => {
        throw sentinel;
      },
    } as unknown as AcceptanceLedger;
    let abandonCalls = 0;
    const recovery = new OutcomeDispatchRecovery({
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      plan,
      ledger,
      dispatch: normalizeOutcomeDispatch({
        create: () => {},
        lookup: () => ({ kind: "absent" as const }),
      }),
      reissueFence: {
        claim: () => ({ kind: "claimed" as const, ownerId: "test-owner" }),
        abandon: () => {
          abandonCalls += 1;
        },
      },
      credentialStore: {
        remember: () => undefined,
        resolve: () => undefined,
      },
      credentialSource: () => "credential:new",
    });
    let thrown: unknown;
    try {
      recovery.reconcile(state, NOW);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(sentinel);
    expect(abandonCalls).toBe(1);
  });
});

describe("P2-6 — resume does not report refused after side effects", () => {
  function withFailingPendingEffects(
    ledger: SqliteAcceptanceLedger,
    pendingEffects: (graphId: string) => readonly PendingEffectRecord[],
  ): AcceptanceLedger {
    return new Proxy(ledger, {
      get(target, property) {
        if (property === "pendingEffects") return pendingEffects;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as AcceptanceLedger;
  }

  it("refuses a first execution before start commits or dispatches when the inventory is unreadable", async () => {
    const dir = makeTmpDir("ort-p2-6-first-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const store = credentialStore(dir);
      let creates = 0;
      const dispatch: OutcomeDispatchAdapter = {
        create: () => {
          creates += 1;
        },
        lookup: () => ({ kind: "absent" as const }),
      };
      const broken = withFailingPendingEffects(ledger, () => {
        throw new Error("inventory unavailable");
      });
      const runtime = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, broken),
        dispatch,
        mintCredential: () => "credential:initial",
        credentialIsolation: store.capability,
      });
      const result = runtime.resume(NOW);
      expect(result.kind).toBe("refused");
      if (result.kind !== "refused") return;
      expect(result.refusals.map((refusal) => refusal.code)).toEqual(["unreadable-state"]);
      expect(creates).toBe(0);
      expect(ledger.readGraphState(plan.graphId)).toBeUndefined();
      expect(store.calls.remember).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it("throws (not refused) when the inventory read fails after reconcile launched an effect", async () => {
    const dir = makeTmpDir("ort-p2-6-post-");
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const plan = planOf();
      const values = new Map<string, string>();
      const { attemptId } = leavePendingEffect(dir, ledger);
      values.set(attemptId, "credential:initial");
      const store = credentialStore(dir, values);
      const creates: string[] = [];
      let calls = 0;
      const flaky = withFailingPendingEffects(ledger, (graphId) => {
        calls += 1;
        if (calls >= 3) throw new Error("inventory read failed after commit");
        return ledger.pendingEffects(graphId);
      });
      const runtime = new OutcomeGraphRuntime({
        ...baseRuntimeOptions(dir, flaky),
        dispatch: {
          create: (request) => {
            creates.push(request.attemptId);
          },
          lookup: () => ({ kind: "absent" as const }),
        },
        mintCredential: () => "credential:reissued",
        credentialIsolation: store.capability,
      });
      let thrown: unknown;
      try {
        runtime.resume(NOW + 2);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("already advanced");
      expect(creates).toEqual([attemptId]);
      expect(ledger.pendingEffects(plan.graphId).map((effect) => effect.status)).toEqual([
        "started",
      ]);
    } finally {
      ledger.close();
    }
  });
});
