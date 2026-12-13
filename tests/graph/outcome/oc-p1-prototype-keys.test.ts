/**
 * OC-P1-1 regressions: plan-controlled identifiers used as record keys.
 *
 * Node ids and loop-group ids are arbitrary non-empty strings (the compiler
 * itself guards `__proto__` when it builds its node binding index), so every
 * state record keyed by those ids must be built as a data-property record and
 * read through own-property checks. A plain `record[id] = value` for
 * `id === "__proto__"` mutates the prototype instead of creating an own entry,
 * losing the traversal counter (hard cap failure), the progress baseline, or
 * the stranded-node stop record.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import { initialLoopProgressOf } from "../../../src/graph/outcome/runtime-run-mint.ts";
import { unsatisfiablePendingNodes } from "../../../src/graph/outcome/join-state.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTree } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const VALIDATORS = createValidatorRegistry([]);

interface Harness {
  readonly runtime: OutcomeGraphRuntime;
  readonly ledger: SqliteAcceptanceLedger;
  readonly requests: OutcomeDispatchRequest[];
}

async function withRuntime<T>(
  declaration: GraphDeclarationV3,
  fn: (harness: Harness) => T | Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "oc-p1-prototype-"));
  const declared = buildDeclaredOutcomeGraph({ declaration });
  const ledger = await SqliteAcceptanceLedger.create(dir);
  const requests: OutcomeDispatchRequest[] = [];
  try {
    const runtime = new OutcomeGraphRuntime({
      plan: declared.plan,
      ledger,
      dispatch: (request) => {
        requests.push(request);
      },
      validators: VALIDATORS,
      artifactRoot: dir,
      clock: () => NOW,
      credentialIsolation: testHostCredentialIsolation(dir),
    });
    return await fn({ runtime, ledger, requests });
  } finally {
    ledger.close();
    removeTempTree(dir);
  }
}

function loopDeclaration(loopGroupId: string, withProgress: boolean): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.proto-loop-" + loopGroupId,
    nodes: [
      { id: "work", agent: "agent.work", prompt: "Work.", outcomes: [{ id: "done" }] },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: loopGroupId,
        nodes: ["work", "review"],
        max_traversals: 1,
        continuation_outcome: "revise",
        exit_outcome: "approve",
        ...(withProgress
          ? {
            progress: {
              evaluator: "revision-token",
              version: 1,
              subject: "revision",
              max_unchanged: 2,
            },
          }
          : {}),
      },
    ],
  };
}

describe("OC-P1-1 prototype-safe plan-id records", () => {
  it("keeps own entries for __proto__ and constructor in initial loop progress", () => {
    const plan = {
      loopGroups: [
        {
          id: "__proto__",
          progress: { evaluator: "revision-token", version: 1, subject: "revision", maxUnchanged: 2 },
        },
        {
          id: "constructor",
          progress: { evaluator: "revision-token", version: 1, subject: "revision", maxUnchanged: 2 },
        },
      ],
    } as unknown as Parameters<typeof initialLoopProgressOf>[0];
    const progress = initialLoopProgressOf(plan);
    expect(Object.hasOwn(progress, "__proto__")).toBe(true);
    expect(Object.hasOwn(progress, "constructor")).toBe(true);
    expect(Object.keys(progress)).toEqual(["__proto__", "constructor"]);
    expect(progress["__proto__"]).toMatchObject({ loopGroupId: "__proto__", unchanged: 0 });
    expect(progress["constructor"]).toMatchObject({ loopGroupId: "constructor", unchanged: 0 });
  });

  it.each(["__proto__", "constructor"] as const)(
    "counts traversals and enforces the hard cap for loop group %s",
    async (loopGroupId) => {
      await withRuntime(loopDeclaration(loopGroupId, false), ({ runtime, requests }) => {
        const started = runtime.start(NOW);
        expect(started.kind).toBe("started");
        if (started.kind !== "started") return;
        const accept = (nodeId: string, outcomeId: string, at: number) => {
          const state = runtime.state();
          if (state === undefined) throw new Error("fixture: no state");
          const result = runtime.submit(
            { nodeId, outcomeId, credential: credentialOfState(state, nodeId, requests) },
            at,
          );
          expect(result.kind).toBe("accepted");
          if (result.kind !== "accepted") throw new Error("fixture: submission refused");
          return result.state;
        };

        let state = accept("work", "done", NOW + 1);
        state = accept("review", "revise", NOW + 2);
        expect(Object.hasOwn(state.loopTraversals, loopGroupId)).toBe(true);
        expect(state.loopTraversals[loopGroupId]).toBe(1);
        // The persisted snapshot must read back with the same own entry.
        expect(runtime.state()?.loopTraversals[loopGroupId]).toBe(1);

        state = accept("work", "done", NOW + 3);
        state = accept("review", "revise", NOW + 4);
        expect(state.phase).toBe("stopped");
        expect(state.stop).toMatchObject({
          reason: "loop-exhausted",
          loopGroupId,
          traversals: 1,
          maxTraversals: 1,
        });
        const reread = runtime.state();
        expect(reread?.phase).toBe("stopped");
        expect(reread?.stop).toMatchObject({
          reason: "loop-exhausted",
          loopGroupId,
        });
      });
    },
  );

  it("persists and advances loop progress for loop group __proto__", async () => {
    await withRuntime(loopDeclaration("__proto__", true), ({ runtime, requests }) => {
      const started = runtime.start(NOW);
      expect(started.kind).toBe("started");
      if (started.kind !== "started") return;
      expect(Object.hasOwn(started.state.loopProgress, "__proto__")).toBe(true);
      const persisted = runtime.state();
      expect(persisted).toBeDefined();
      expect(Object.hasOwn(persisted!.loopProgress, "__proto__")).toBe(true);
      expect(persisted!.loopProgress["__proto__"]).toMatchObject({
        loopGroupId: "__proto__",
        evaluator: "revision-token",
        version: 1,
        subject: "revision",
        unchanged: 0,
      });

      const work = runtime.submit(
        {
          nodeId: "work",
          outcomeId: "done",
          credential: credentialOfState(persisted!, "work", requests),
        },
        NOW + 1,
      );
      expect(work.kind).toBe("accepted");
      const beforeReview = runtime.state();
      if (beforeReview === undefined) throw new Error("fixture: no state");
      const review = runtime.submit(
        {
          nodeId: "review",
          outcomeId: "revise",
          credential: credentialOfState(beforeReview, "review", requests),
          data: { revision: "r1" },
        },
        NOW + 2,
      );
      expect(review.kind).toBe("accepted");
      if (review.kind !== "accepted") return;
      expect(Object.hasOwn(review.state.loopProgress, "__proto__")).toBe(true);
      expect(review.state.loopProgress["__proto__"]).toMatchObject({
        loopGroupId: "__proto__",
        unchanged: 0,
      });
      const reread = runtime.state();
      expect(Object.hasOwn(reread!.loopProgress, "__proto__")).toBe(true);
      expect(reread!.loopTraversals["__proto__"]).toBe(1);
    });
  });

  it.each(["__proto__", "constructor"] as const)(
    "records stranded pending node %s as an own blockedNodes entry",
    async (nodeId) => {
      const declaration: GraphDeclarationV3 = {
        version: 3,
        name: "graph.proto-node-" + nodeId,
        nodes: [
          { id: nodeId, agent: "agent.proto", prompt: "Proto.", outcomes: [{ id: "x" }] },
          {
            id: "a",
            agent: "agent.a",
            prompt: "A.",
            outcomes: [{ id: "done" }, { id: "skip" }],
          },
        ],
        edges: [{ from: "a", to: nodeId, outcome: "done" }],
      };
      await withRuntime(declaration, ({ runtime, requests }) => {
        const declared = buildDeclaredOutcomeGraph({ declaration });
        const started = runtime.start(NOW);
        expect(started.kind).toBe("started");
        if (started.kind !== "started") return;
        const state = runtime.state();
        if (state === undefined) throw new Error("fixture: no state");
        const result = runtime.submit(
          {
            nodeId: "a",
            outcomeId: "skip",
            credential: credentialOfState(state, "a", requests),
          },
          NOW + 1,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") return;
        expect(result.state.phase).toBe("stopped");
        const stop = result.state.stop;
        expect(stop?.reason).toBe("unreachable-pending-node");
        if (stop?.reason !== "unreachable-pending-node") return;
        expect(Object.hasOwn(stop.blockedNodes, nodeId)).toBe(true);
        expect(stop.blockedNodes[nodeId]).toEqual(["a"]);
        expect(Object.keys(stop.blockedNodes)).toEqual([nodeId]);
        // The pure helper produces the same own-keyed record.
        const expected = unsatisfiablePendingNodes(declared.plan, result.state.nodes);
        expect(Object.hasOwn(expected, nodeId)).toBe(true);
        // The persisted snapshot validates against the codec and keeps the key.
        const reread = runtime.state();
        expect(reread?.phase).toBe("stopped");
        const rereadStop = reread?.stop;
        expect(rereadStop?.reason).toBe("unreachable-pending-node");
        if (rereadStop?.reason !== "unreachable-pending-node") return;
        expect(Object.hasOwn(rereadStop.blockedNodes, nodeId)).toBe(true);
        expect(rereadStop.blockedNodes[nodeId]).toEqual(["a"]);
      });
    },
  );
});

function credentialOfState(
  state: OutcomeGraphState,
  nodeId: string,
  requests: readonly OutcomeDispatchRequest[],
): string {
  const node = state.nodes.find((entry) => entry.nodeId === nodeId);
  if (node === undefined || node.status === "pending" || node.attemptId === undefined) {
    throw new Error("fixture: node " + nodeId + " has no dispatched attempt");
  }
  const request = requests.find((entry) => entry.attemptId === node.attemptId);
  if (request === undefined) {
    throw new Error("fixture: no dispatch request for attempt " + node.attemptId);
  }
  return request.credential;
}
