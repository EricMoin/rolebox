import { afterEach, describe, expect, expectTypeOf, it } from "vitest";

import * as facade from "../../../src/graph/store/graph-store.ts";
import {
  GraphStore,
  isWorkerChannelSessionId,
  type BorrowedConnection,
  type GraphStoreTransactionObserver,
  type GraphStoreTx,
  type PendingNotificationEffect,
  type TerminalExecutionObservation,
  type WorkerChannelRecord,
} from "../../../src/graph/store/graph-store.ts";
import { GraphStoreClosedError } from "../../../src/graph/store/errors.ts";

const stores: GraphStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const NOW = 1_700_000_000_000;
const GRAPH = "facade.graph";
const RUN = "facade.graph@run-1";
const EFFECT = Object.freeze({
  graphId: GRAPH,
  effectId: "dispatch:work#1",
  attemptId: "work#1",
});
const CREDENTIAL_IDENTITY = Object.freeze({
  graphId: GRAPH,
  nodeId: "work",
  attemptId: "work#1",
});

function memory(): GraphStore {
  const store = GraphStore.openMemory();
  stores.push(store);
  return store;
}

describe("graph-store facade compatibility", () => {
  it("preserves the historical runtime exports", () => {
    expect(Object.keys(facade).sort()).toEqual([
      "APPROVAL_DEADLINE_REASON",
      "GraphStore",
      "isWorkerChannelSessionId",
    ]);
    expect(typeof facade.APPROVAL_DEADLINE_REASON).toBe("string");
    expect(facade.APPROVAL_DEADLINE_REASON.length).toBeGreaterThan(0);
    expect(facade.GraphStore).toBe(GraphStore);
    expect(facade.isWorkerChannelSessionId).toBe(isWorkerChannelSessionId);
    expect(isWorkerChannelSessionId("worker.session_1")).toBe(true);
    expect(isWorkerChannelSessionId("../worker")).toBe(false);
    expect(isWorkerChannelSessionId("")).toBe(false);
  });

  it("preserves the facade type surface", () => {
    expectTypeOf<GraphStoreTx["writeDefinition"]>().toEqualTypeOf<GraphStore["writeDefinition"]>();
    expectTypeOf<GraphStoreTx["claimExecution"]>().toEqualTypeOf<GraphStore["claimExecution"]>();
    expectTypeOf<GraphStoreTx["confirmExecution"]>().toEqualTypeOf<GraphStore["confirmExecution"]>();
    expectTypeOf<GraphStoreTx["recordInvocationOrigin"]>().toEqualTypeOf<GraphStore["recordInvocationOrigin"]>();
    expectTypeOf<GraphStore["readPendingNotificationEffects"]>()
      .toEqualTypeOf<(kind: string) => readonly PendingNotificationEffect[]>();
    expectTypeOf<GraphStore["rememberExecutionObservation"]>()
      .toEqualTypeOf<(executionId: string, observation: TerminalExecutionObservation) => void>();
    expectTypeOf<GraphStore["rememberWorkerChannel"]>()
      .toEqualTypeOf<(record: WorkerChannelRecord) => void>();
    expectTypeOf<BorrowedConnection["key"]>().toEqualTypeOf<string>();
    expectTypeOf<GraphStoreTransactionObserver["beforeCommit"]>()
      .toEqualTypeOf<(graphIds: readonly string[]) => void>();
  });

  it("routes the split modules through one transaction and shares the ledger views", () => {
    const store = memory();
    const committed = store.transaction((tx) => {
      expect(tx.runs).toBe(store.runs);
      expect(tx.approvals).toBe(store.approvals);
      expect(tx.budget).toBe(store.budget);

      expect(tx.writeDefinition({
        graphId: GRAPH,
        declarationDigest: "decl-digest",
        planRevision: "plan-rev",
        declaration: { version: 3, name: GRAPH },
        plan: { planRevision: "plan-rev" },
        recordedAt: NOW,
      })).toEqual({ kind: "recorded" });
      expect(tx.runs?.mintRun({
        graphId: GRAPH,
        runId: RUN,
        planRevision: "plan-rev",
        startedAt: NOW,
      })).toMatchObject({ graphId: GRAPH, runId: RUN, runSeq: 1 });
      expect(tx.recordInvocationOrigin(GRAPH, { sessionId: "parent", agent: "lead" }, NOW)).toBe(true);
      expect(tx.claimExecution(EFFECT, "owner-a", NOW, 1_000)).toEqual({
        kind: "claimed",
        ownerId: "owner-a",
        generation: 1,
      });
      tx.rememberExecutionObservation("exec-1", {
        kind: "completed",
        reason: "done",
        observedAt: NOW,
      });
      tx.rememberCredential(CREDENTIAL_IDENTITY, "retained", "secret-value", NOW);
      expect(tx.rememberWorkerChannel({
        tokenDigest: "a".repeat(64),
        sessionId: "worker-session",
        agent: "worker",
      })).toBeUndefined();
      return tx.readDefinition(GRAPH)?.graphId;
    });

    expect(committed).toBe(GRAPH);
    expect(store.readDefinitionFingerprint(GRAPH)).toMatchObject({
      graphId: GRAPH,
      declarationDigest: "decl-digest",
      planRevision: "plan-rev",
    });
    expect(store.definitionGraphIds()).toEqual([GRAPH]);
    expect(store.runs.runsOf(GRAPH).map((run) => run.runId)).toEqual([RUN]);
    expect(store.runs.readRun(GRAPH)?.runId).toBe(RUN);
    expect(store.readRunControl(GRAPH)).toBeUndefined();
    expect(store.readInvocationOrigin(GRAPH)).toEqual({ sessionId: "parent", agent: "lead" });
    expect(store.invocationOriginGraphIds()).toEqual([GRAPH]);
    expect(store.readExecution(EFFECT)).toMatchObject({
      graphId: GRAPH,
      effectId: EFFECT.effectId,
      state: "pending",
      ownerId: "owner-a",
      generation: 1,
    });
    expect(store.countExecutions()).toBe(1);
    expect(store.readExecutionObservation("exec-1")).toEqual({
      kind: "completed",
      reason: "done",
      observedAt: NOW,
    });
    expect(store.readCredentialRetention(CREDENTIAL_IDENTITY)).toBe("retained");
    expect(store.retainedCredentials()).toEqual([
      { identity: CREDENTIAL_IDENTITY, credential: "secret-value" },
    ]);
    expect(store.workerChannels()).toEqual([
      { tokenDigest: "a".repeat(64), sessionId: "worker-session", agent: "worker" },
    ]);
    expect(store.readPendingNotificationEffects("graph-notification")).toEqual([]);
    expect(store.approvals.blockingApproval(GRAPH, "work#1")).toBeUndefined();
    expect(store.budget.reservationsOf(GRAPH)).toEqual([]);
  });

  it("keeps cross-module writes atomic and rolls back together", () => {
    const store = memory();
    const rollback = new Error("rollback fixture");
    expect(() => store.transaction(() => {
      store.writeDefinition({
        graphId: GRAPH,
        declarationDigest: "decl-digest",
        planRevision: "plan-rev",
        declaration: { version: 3, name: GRAPH },
        plan: { planRevision: "plan-rev" },
        recordedAt: NOW,
      });
      store.recordInvocationOrigin(GRAPH, { sessionId: "parent" }, NOW);
      store.rememberExecutionObservation("exec-1", {
        kind: "completed",
        reason: "done",
        observedAt: NOW,
      });
      throw rollback;
    })).toThrow(rollback);
    expect(store.definitionGraphIds()).toEqual([]);
    expect(store.invocationOriginGraphIds()).toEqual([]);
    expect(store.readExecutionObservation("exec-1")).toBeUndefined();
  });


  it("preserves closed-store refusals with their operation names across split modules", () => {
    const store = GraphStore.openMemory();
    store.close();
    for (const [operation, run] of [
      ["readDefinition", () => store.readDefinition(GRAPH)],
      ["recordInvocationOrigin", () => store.recordInvocationOrigin(GRAPH, { sessionId: "parent" }, NOW)],
      ["readApprovalRequest", () => store.readApprovalRequest(GRAPH, "work#1")],
      ["readExecution", () => store.readExecution(EFFECT)],
    ] as const) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GraphStoreClosedError);
      if (caught instanceof GraphStoreClosedError) {
        expect(caught.operation).toBe(operation);
      }
    }
  });
});
