/**
 * OC-P2 join regressions.
 *
 * P2-3: `unsatisfiablePendingNodes` asks the real join strategy about the most
 * optimistic future (already-arrived feeders count as arrived, in-flight or
 * reachable feeders can still arrive) and reports only feeders whose arrival
 * can never come.
 * P2-10: topology indexes and arm resolution preserve the same outputs while
 * stopping the per-call rescans of the graph.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import type { JoinConfig } from "../../../src/graph/domain/join.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import {
  entryNodesOf,
  feederSourcesOf,
  resolveArmSet,
  unsatisfiablePendingNodes,
} from "../../../src/graph/outcome/join-state.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import { createValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const roots: string[] = [];
afterEach(() => {
  removeTempTrees(roots);
});

function fanInDeclaration(
  name: string,
  feeders: readonly string[],
  targetJoin: JoinConfig | undefined,
  target = "join",
): GraphDeclarationV3 {
  return {
    version: 3,
    name,
    nodes: [
      ...feeders.map((id) => ({
        id,
        agent: "agent." + id,
        prompt: "Produce " + id + ".",
        outcomes: [{ id: "done" }, { id: "failed" }],
        completion: { mode: "explicit" as const },
      })),
      {
        id: target,
        agent: "agent.join",
        prompt: "Join.",
        outcomes: [{ id: "done" }],
        completion: { mode: "explicit" as const },
        ...(targetJoin === undefined ? {} : { join: targetJoin }),
      },
    ],
    edges: feeders.map((id) => ({ from: id, to: target, outcome: "done" })),
  };
}

function planOf(declaration: GraphDeclarationV3) {
  return buildDeclaredOutcomeGraph({ declaration }).plan;
}

describe("OC-P2-3 — unsatisfiablePendingNodes judges the real join future", () => {
  it("does not report a join:any node while one feeder is dispatched", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.any", ["a", "b"], { strategy: "any" }),
    );
    expect(
      unsatisfiablePendingNodes(plan, [
        { nodeId: "a", status: "settled" },
        { nodeId: "b", status: "dispatched" },
        { nodeId: "join", status: "pending" },
      ]),
    ).toEqual({});
  });

  it("does not report a quorum join that the dispatched feeders can still satisfy", () => {
    const plan = planOf(
      fanInDeclaration(
        "graph.oc-p2.quorum",
        ["a", "b", "c"],
        { strategy: "quorum", quorum: 2 },
      ),
    );
    expect(
      unsatisfiablePendingNodes(plan, [
        { nodeId: "a", status: "settled" },
        { nodeId: "b", status: "dispatched" },
        { nodeId: "c", status: "dispatched" },
        { nodeId: "join", status: "pending" },
      ]),
    ).toEqual({});
  });

  it("counts an already-recorded arrival and a dispatched feeder for join:all", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.all-live", ["a", "b"], undefined),
    );
    expect(
      unsatisfiablePendingNodes(plan, [
        { nodeId: "a", status: "settled" },
        { nodeId: "b", status: "dispatched" },
        {
          nodeId: "join",
          status: "pending",
          arrivals: [{ from: "a", outcome: "done", attemptId: "a#1" }],
        },
      ]),
    ).toEqual({});
  });

  it("reports only the lost feeder when another feeder already arrived", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.all-strand", ["a", "b"], undefined),
    );
    expect(
      unsatisfiablePendingNodes(plan, [
        { nodeId: "a", status: "settled" },
        { nodeId: "b", status: "settled" },
        {
          nodeId: "join",
          status: "pending",
          arrivals: [{ from: "a", outcome: "done", attemptId: "a#1" }],
        },
      ]),
    ).toEqual({ join: ["b"] });
  });

  it("still reports a settled feeder with no arrival while another is in flight", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.all-lost", ["a", "b"], undefined),
    );
    expect(
      unsatisfiablePendingNodes(plan, [
        { nodeId: "a", status: "settled" },
        { nodeId: "b", status: "dispatched" },
        { nodeId: "join", status: "pending" },
      ]),
    ).toEqual({ join: ["a"] });
  });

  it("end-to-end: a mixed arrival/lost join stops naming only the lost feeder and rereads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-p2-join-stop-"));
    roots.push(dir);
    const graph = buildDeclaredOutcomeGraph({
      declaration: fanInDeclaration(
        "graph.oc-p2.join-stop",
        ["a", "b"],
        { strategy: "all" },
      ),
    });
    const ledger = await SqliteAcceptanceLedger.create(dir);
    const requests: OutcomeDispatchRequest[] = [];
    try {
      const runtime = new OutcomeGraphRuntime({
        plan: graph.plan,
        ledger,
        dispatch: (request) => {
          requests.push(request);
        },
        validators: createValidatorRegistry([]),
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: testHostCredentialIsolation(dir),
      });
      expect(runtime.start(NOW).kind).toBe("started");
      const submit = (nodeId: string, outcomeId: string, at: number) => {
        const state = runtime.state();
        if (state === undefined) throw new Error("fixture: no state");
        const result = runtime.submit(
          {
            nodeId,
            outcomeId,
            credential: credentialOfState(state, nodeId, requests),
          },
          at,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") throw new Error("fixture: refused");
        return result.state;
      };
      submit("a", "done", NOW + 1);
      const stopped = submit("b", "failed", NOW + 2);
      expect(stopped.phase).toBe("stopped");
      const stop = stopped.stop;
      expect(stop?.reason).toBe("unreachable-pending-node");
      if (stop?.reason !== "unreachable-pending-node") return;
      expect(stop.blockedNodes).toEqual({ join: ["b"] });
      const joinEntry = stopped.nodes.find((entry) => entry.nodeId === "join");
      expect(joinEntry?.arrivals).toEqual([
        { from: "a", outcome: "done", attemptId: "a#1" },
      ]);
      // The strict reader corroborates the stop against the recorded arrivals.
      expect(runtime.state()?.stop).toEqual(stop);
    } finally {
      ledger.close();
    }
  });
});

describe("OC-P2-10 — cached topology and arm resolution keep outputs", () => {
  it("returns stable feeder/entry order on repeated reads", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.topology", ["a", "b"], undefined),
    );
    expect(feederSourcesOf(plan, "join")).toEqual(feederSourcesOf(plan, "join"));
    expect(feederSourcesOf(plan, "join")).toEqual(["a", "b"]);
    expect(entryNodesOf(plan).map((node) => node.id)).toEqual(
      entryNodesOf(plan).map((node) => node.id),
    );
    expect(entryNodesOf(plan).map((node) => node.id)).toEqual(["a", "b"]);
  });

  it("arms a join from an already-settled feeder through the incremental resolve", () => {
    const plan = planOf(
      fanInDeclaration("graph.oc-p2.arm", ["a", "b"], { strategy: "any" }),
    );
    const joinNode = plan.nodes.find((node) => node.id === "join");
    if (joinNode === undefined) throw new Error("fixture: no join node");
    const nodes = [
      {
        nodeId: "a",
        status: "settled" as const,
        attemptId: "a#1",
        attemptSeq: 1,
        attemptCredentialDigest: "digest",
        outcomeId: "done",
        arrivals: [],
      },
      {
        nodeId: "b",
        status: "dispatched" as const,
        attemptId: "b#2",
        attemptSeq: 2,
        attemptCredentialDigest: "digest",
        dispatchedAt: NOW,
        arrivals: [],
      },
      {
        nodeId: "join",
        status: "pending" as const,
        arrivals: [],
      },
    ] as unknown as Parameters<typeof resolveArmSet>[1];
    const armed = resolveArmSet(plan, nodes, [joinNode]);
    expect([...armed]).toEqual(["join"]);
  });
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
