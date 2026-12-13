/**
 * Terminal-graph re-execution — a changed plan revision is refused (split from run-reexecution.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  REEXECUTE_AT,
  SOLO,
  cleanupReexecTempDirs,
  control,
  credentialSource,
  openReexecFixture,
  orderReexecution,
  settleWork,
  withStore,
} from "./run-reexecution-fixture.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { SqliteAcceptanceLedger } from "../../src/graph/ledger/sqlite-ledger.ts";
import { queryGraphs, readGraphView } from "../../src/graph/query/graph-query.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";

afterEach(() => {
  cleanupReexecTempDirs();
});

// ── A changed effective plan is refused, not minted as a mixed revision ───

describe("terminal-graph re-execution — a changed plan revision is refused", () => {
  it("leaves the old run readable and recoverable and mints no mixed-revision successor", async () => {
    const fixture = await openReexecFixture();
    try {
      expect(await settleWork(fixture, "work#1")).toBe("accepted");
      const firstRunId = withStore(fixture, (store) => store.runs.readRun(fixture.graphId)?.runId);
      if (firstRunId === undefined) throw new Error("fixture: the run was not minted");
      const firstReceipt = withStore(fixture, (store) =>
        store.lookupReceipt({
          graphId: fixture.graphId,
          attemptId: "work#1",
          submissionId: store.acceptedEvents(fixture.graphId)[0]?.submissionId ?? "",
        }),
      );
      if (firstReceipt === undefined) throw new Error("fixture: no receipt for work#1");
      orderReexecution(fixture);

      const changed = buildDeclaredOutcomeGraph({
        declaration: {
          ...SOLO,
          nodes: [
            {
              id: "work",
              agent: "agent.work",
              prompt: "Do the work, differently.",
              outcomes: [{ id: "done" }],
            },
          ],
        },
      });
      expect(changed.plan.planRevision).not.toBe(firstReceipt.planRevision);

      const ledger = await SqliteAcceptanceLedger.create(fixture.storeRoot);
      try {
        const runtime = new OutcomeGraphRuntime({
          plan: changed.plan,
          ledger,
          dispatch: () => undefined,
          validators: createValidatorRegistry([]),
          artifactRoot: fixture.workspaceDir,
          clock: () => REEXECUTE_AT,
          mintCredential: credentialSource,
          credentialIsolation: fixture.host.credentialIsolation,
        });
        const refusedExecution = runtime.reexecute(REEXECUTE_AT);
        expect(refusedExecution.kind).toBe("refused");
        if (refusedExecution.kind !== "refused") {
          throw new Error("fixture: the changed-plan re-execution was not refused");
        }
        expect(refusedExecution.refusals.map((refusal) => refusal.code)).toEqual([
          "plan-revision-mismatch",
        ]);
        expect(refusedExecution.refusals[0]?.path).toBe("$.planRevision");
      } finally {
        ledger.close();
      }

      // Nothing was minted, the old run/state/receipt are intact, and the order
      // is still owed under the persisted plan revision.
      withStore(fixture, (store) => {
        const runs = store.runs.runsOf(fixture.graphId);
        expect(runs.map((run) => run.runSeq)).toEqual([1]);
        expect(runs[0]?.planRevision).toBe(firstReceipt.planRevision);
        expect(store.readGraphState(fixture.graphId)?.planRevision).toBe(
          firstReceipt.planRevision,
        );
        expect(store.lookupReceipt({
          graphId: fixture.graphId,
          attemptId: firstReceipt.attemptId,
          submissionId: firstReceipt.submissionId,
        })).toEqual(firstReceipt);
        expect(
          store.runs.readReexecution(fixture.graphId, firstRunId)?.successorRunId,
        ).toBeUndefined();
        // readGraphView/queryGraphs still decode the old run cleanly.
        const view = readGraphView(store, fixture.graphId);
        expect(view.runs.map((run) => run.runId)).toEqual([firstRunId]);
        expect(view.current?.runId).toBe(firstRunId);
        // The trusted run-scoped retry already closed this run's control fact.
        expect(view.phase).toBe("stopped");
        expect(view.current?.recordedPhase).toBe("complete");
      });
      const inventory = queryGraphs(fixture.storeRoot);
      expect(inventory.graphs.map((graph) => graph.graphId)).toContain(fixture.graphId);
      expect(inventory.refused).toEqual([]);

      // The owed order is still honoured by the shipped host, using the
      // persisted definition's plan revision (R1), never a mixed revision.
      const recovered = await fixture.host.recoverDeclaredGraphs();
      expect(recovered.reexecuted).toHaveLength(1);
      withStore(fixture, (store) => {
        const runs = store.runs.runsOf(fixture.graphId);
        expect(runs.map((run) => run.runSeq)).toEqual([1, 2]);
        expect(runs[1]?.planRevision).toBe(firstReceipt.planRevision);
        expect(store.readGraphState(fixture.graphId)?.planRevision).toBe(
          firstReceipt.planRevision,
        );
        const view = readGraphView(store, fixture.graphId);
        expect(view.runs).toHaveLength(2);
        expect(view.current?.runId).toBe(runs[1]?.runId);
      });
    } finally {
      fixture.host.close();
    }
  });
});
