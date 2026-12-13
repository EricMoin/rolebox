/**
 * Terminal-graph re-execution — durable order and retry restart continuity (split from run-reexecution.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  ORDER_AT,
  childSessionOf,
  cleanupReexecTempDirs,
  credentialSource,
  openReexecFixture,
  orderReexecution,
  settleWork,
  withStore,
} from "./run-reexecution-fixture.ts";
import { OutcomeHost } from "../../src/graph/host/outcome-host.ts";
import { attemptCredentialDigest } from "../../src/graph/outcome/attempt-credential.ts";
import type { OutcomeDispatchRequest } from "../../src/graph/outcome/dispatch-effects.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { runGraphControlEntry } from "../../src/graph/tools/control-entry.ts";

afterEach(() => {
  cleanupReexecTempDirs();
});


describe("terminal-graph re-execution — the order outlives its process", () => {
  it("replays a repeated order and is honoured by the boot sweep exactly once", async () => {
    const fixture = await openReexecFixture();
    try {
      expect(await settleWork(fixture, "work#1")).toBe("accepted");
      const firstRunId = withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId);
      if (firstRunId === undefined) throw new Error("fixture: the run was not minted");

      // The ORDER only — no host follow-up, which is the crash window a restart
      // leaves behind: the trusted decision is durable and the successor is owed.
      orderReexecution(fixture);
      orderReexecution(fixture);
      expect(withStore(fixture, (store) => store.runs.runsOf(fixture.graphId))).toHaveLength(1);
      const owed = withStore(fixture, (store) =>
        store.runs.readReexecution(fixture.graphId, firstRunId),
      );
      expect(owed).toMatchObject({ reason: "re-run the whole graph" });
      expect(owed?.successorRunId).toBeUndefined();

      // THE SWEEP IS THE WINDOW THAT HONOURS IT — and it says so in its own
      // bucket instead of reporting a re-executed graph as merely resumed.
      const first = await fixture.host.recoverDeclaredGraphs();
      const runs = withStore(fixture, (store) => store.runs.runsOf(fixture.graphId));
      expect(runs).toHaveLength(2);
      expect(first.reexecuted).toEqual([
        fixture.graphId + ":" + firstRunId + "->" + (runs[1]?.runId ?? ""),
      ]);
      expect(first.resumed.some((entry) => entry.startsWith(fixture.graphId + ":"))).toBe(false);
      expect(
        withStore(fixture, (store) => store.runs.readReexecution(fixture.graphId, firstRunId))
          ?.successorRunId,
      ).toBe(runs[1]?.runId);

      // A SECOND SWEEP DOES NOT EXECUTE IT AGAIN: the current run is the successor,
      // which carries no order of its own.
      const second = await fixture.host.recoverDeclaredGraphs();
      expect(second.reexecuted).toEqual([]);
      expect(withStore(fixture, (store) => store.runs.runsOf(fixture.graphId))).toHaveLength(2);
      expect(second.resumed).toEqual([fixture.graphId + ":executing"]);
    } finally {
      fixture.host.close();
    }
  });
});


describe("retry — restart continuity", () => {
  it("hands a pending successor effect to the NEXT host exactly once", async () => {
    const fixture = await openReexecFixture();
    const dir = fixture.workspaceDir;
    const storeRoot = fixture.storeRoot;
    const graphId = fixture.graphId;
    const declarer = fixture.declarer;
    let retried = false;
    try {
      // The ORDER/DECISION and the successor EFFECT are committed by the entry
      // alone; no follow-up runs, which is exactly the crash window a restart
      // leaves behind.
      const answer = runGraphControlEntry(
        {
          storeDirectory: storeRoot,
          now: ORDER_AT,
          credentialIsolation: fixture.host.credentialIsolation,
          mintCredential: credentialSource,
        },
        {
          graph_id: graphId,
          command: "retry",
          node_id: "work",
          reason: "supersede before the crash",
        },
        declarer,
        "agent.declarer",
      );
      expect(answer.kind).toBe("applied");
      expect(fixture.dispatched.map((request) => request.attemptId)).toEqual(["work#1"]);
      retried = true;
    } finally {
      fixture.host.close();
    }
    if (!retried) throw new Error("fixture: the retry was not applied");

    // A NEW host OBJECT over the same store root — one process, and (because the
    // store shares one connection per file in-process) the same connection. The
    // durable retry is what it resumes from, and the successor's effect is
    // launched ONCE. The real process boundary is a separate tracked case:
    // `tests/graph/retry-restart-cross-process.test.ts` spawns actual OS
    // processes, which is what §4 P3's "重启后继续" is measured with.
    const dispatched: OutcomeDispatchRequest[] = [];
    let reopened: OutcomeHost | undefined;
    const second = OutcomeHost.open({
      workspaceDir: dir,
      storeRoot,
      deliver: (request, effect) => {
        dispatched.push(request);
        reopened?.confirmExecution(effect, { executionId: childSessionOf(request.attemptId) });
      },
      validators: createValidatorRegistry([]),
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
    });
    reopened = second;
    try {
      const resumed = await second.startDeclaredGraph(graphId, {
        sessionId: declarer,
        agent: "agent.declarer",
      });
      expect(resumed.kind).toBe("resumed");
      expect(dispatched.map((request) => request.attemptId)).toEqual(["work#2"]);
      // THE VALUE IS THE ONE THE STATE VERIFIES. The shipped vault keeps credential
      // VALUES in memory only, so a restart re-issues a lost one under the create-right
      // fence (§3.3); what matters is that the dispatched value is exactly the value the
      // persisted digest was written for — never a credential the store does not record.
      const deliveredCredential = dispatched[0]?.credential ?? "";
      expect(deliveredCredential.length).toBeGreaterThan(0);
      expect(
        withStore(fixture, (store) => {
          const record = store.readGraphState(graphId);
          const body =
            typeof record?.body === "object" && record.body !== null
              ? (record.body as Record<string, unknown>)
              : {};
          const nodes = Array.isArray(body["nodes"])
            ? (body["nodes"] as readonly Record<string, unknown>[])
            : [];
          return nodes.find((node) => node["attemptId"] === "work#2")?.[
            "attemptCredentialDigest"
          ];
        }),
      ).toBe(attemptCredentialDigest(deliveredCredential));
      // The superseded attempt's effect stays UNSETTLED and is reported: the
      // restart neither re-launches it nor hides it.
      if (resumed.kind !== "resumed") throw new Error("fixture: expected a resume");
      expect(
        resumed.unsettledEffects.map((effect) => effect.effectId).sort(),
      ).toEqual(["dispatch:work#1", "dispatch:work#2"]);
      expect(resumed.armed.map((node) => node.attemptId)).toEqual(["work#2"]);
    } finally {
      second.close();
    }

    const store = GraphStore.openFile(storeRoot);
    try {
      expect(store.runs.controlDecisions(graphId).map((decision) => decision.command)).toEqual([
        "retry",
      ]);
      expect(store.readGraphState(graphId)?.runId).toBeDefined();
    } finally {
      store.close();
    }
  });
});
