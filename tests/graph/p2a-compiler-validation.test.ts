import { describe, expect, it } from "vitest";

import { compileGraph } from "../../src/graph/compiler/compile.ts";
import { parseGraphDeclarationV3 } from "../../src/graph/compiler/parse-declaration-v3.ts";
import {
  createPersistedCompiledPlan,
  inspectCompiledTopology,
} from "../../src/graph/compiler/plan.ts";
import {
  readPersistedCompiledPlan,
  verifyPersistedCompiledPlan,
  verifyPersistedPlan,
} from "../../src/graph/compiler/verify-plan.ts";
import { contractDigest } from "../../src/graph/contracts/contract-definition.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rehashMutation(
  plan: unknown,
  mutate: (copy: Record<string, unknown>) => void,
): Record<string, unknown> {
  const copy = structuredClone(plan) as Record<string, unknown>;
  mutate(copy);
  const body = Object.fromEntries(
    Object.entries(copy).filter(
      ([key]) => key !== "nodeBindings" && key !== "planRevision",
    ),
  );
  const planRevision = contractDigest(body);
  copy.planRevision = planRevision;
  return copy;
}

function firstNodeOf(copy: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(copy.nodes)) throw new Error("fixture: plan has no nodes array");
  const node: unknown = copy.nodes[0];
  if (!isRecord(node)) throw new Error("fixture: plan has no first node record");
  return node;
}

function simpleDeclaration(name: string, nodeExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 3,
    name,
    nodes: [
      {
        id: "a",
        agent: "agent.a",
        prompt: "Do a.",
        outcomes: [{ id: "done" }],
        ...nodeExtra,
      },
    ],
    edges: [],
  };
}

describe("P2-4 — catch blocks format untrusted thrown values safely", () => {
  it("compiles with diagnostics instead of escaping when a thrown value has no string form", () => {
    const hostileThrown = (): object =>
      new Proxy(
        {},
        {
          ownKeys() {
            throw Object.create(null);
          },
        },
      );
    const result = compileGraph({
      version: 3,
      name: "p2a.hostile-tool-presentation",
      budget: hostileThrown(),
      nodes: [
        {
          id: "a",
          agent: "agent.a",
          prompt: "Do a.",
          outcomes: [{ id: "done" }],
          budget: { max_retries: 1 },
          toolPresentation: hostileThrown(),
        },
      ],
      edges: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("compiler accepted hostile input");
    const byPath = new Map(result.errors.map((error) => [error.path, error]));
    expect(byPath.get("$.budget")?.message).toContain("<unprintable thrown value>");
    expect(byPath.get("nodes.a.budget")?.code).toBe("malformed-declaration");
    expect(byPath.get("nodes.a.toolPresentation")?.message).toContain(
      "<unprintable thrown value>",
    );
    expect(result.errors.some((error) => error.path === "$")).toBe(false);
  });

  it("parses with accumulated diagnostics instead of losing them to an unsafe catch", () => {
    const hostileToolPresentation = new Proxy(
      {},
      {
        ownKeys() {
          throw Object.create(null);
        },
      },
    );
    const result = parseGraphDeclarationV3({
      version: 3,
      name: "p2a.hostile-parse",
      nodes: [
        {
          id: "a",
          agent: "agent.a",
          prompt: "Do a.",
          outcomes: [{ id: "done" }],
          toolPresentation: hostileToolPresentation,
        },
        {
          id: "b",
          agent: "agent.b",
          prompt: "Do b.",
          outcomes: "not-an-array",
        },
      ],
      edges: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("parser accepted hostile input");
    const toolIssue = result.errors.find(
      (issue) => issue.path === "$.nodes[0].toolPresentation",
    );
    expect(toolIssue?.code).toBe("invalid-value");
    expect(toolIssue?.message).toContain("<unprintable thrown value>");
    expect(result.errors.some((issue) => issue.path === "$.nodes[1].outcomes")).toBe(
      true,
    );
    expect(
      result.errors.some((issue) => issue.path === "$" && issue.code === "unreadable"),
    ).toBe(false);
  });
});

describe("P2-5 — topology inspection checks duplicate loop groups and missing indexes", () => {
  function loopPlan() {
    const compiled = compileGraph({
      version: 3,
      name: "p2a.loop-plan",
      nodes: [
        {
          id: "a",
          agent: "agent.a",
          prompt: "Do a.",
          outcomes: [{ id: "again" }, { id: "done" }],
        },
      ],
      edges: [{ from: "a", to: "a", outcome: "again" }],
      loop_groups: [
        {
          id: "L",
          nodes: ["a"],
          max_traversals: 2,
          continuation_outcome: "again",
          exit_outcome: "done",
        },
      ],
    });
    if (!compiled.ok) {
      throw new Error(
        "fixture must compile: " + compiled.errors.map((error) => error.code).join(", "),
      );
    }
    return compiled.plan;
  }

  it("reports a duplicate loop group id in the inspector and rejects it at the load gate", () => {
    const plan = loopPlan();
    const group = plan.loopGroups[0];
    if (group === undefined) throw new Error("fixture: plan has no loop group");
    const inspection = inspectCompiledTopology(
      plan.nodes,
      plan.edges,
      [group, group],
      plan.terminalOutcomes,
      plan.executability,
      {
        authorizations: plan.completionAuthorizations,
        snapshots: plan.completionPolicySnapshots,
        identities: plan.completionPolicyIdentities,
      },
    );
    expect(inspection.issues.map((issue) => issue.code)).toEqual([
      "duplicate-loop-group-id",
    ]);

    const record = createPersistedCompiledPlan(plan);
    const duplicated = rehashMutation(record, (copy) => {
      if (!Array.isArray(copy.loopGroups)) {
        throw new Error("fixture: plan has no loopGroups array");
      }
      copy.loopGroups.push(structuredClone(copy.loopGroups[0]));
    });
    const verdict = verifyPersistedCompiledPlan(
      duplicated,
      plan.graphId,
      new Set(["a"]),
    );
    expect(verdict.kind).toBe("corrupt");
    if (verdict.kind !== "corrupt") throw new Error("expected a corrupt verdict");
    expect(verdict.reason).toContain("duplicate-loop-group-id");
  });

  it("treats missing completion index fields as malformed when a completion object is passed", () => {
    const plan = loopPlan();
    const args = [
      plan.nodes,
      plan.edges,
      plan.loopGroups,
      plan.terminalOutcomes,
      plan.executability,
    ] as const;

    // Omitting the whole completion object is the documented default.
    expect(inspectCompiledTopology(...args).issues).toEqual([]);

    const missingAuthorizations = inspectCompiledTopology(...args, {
      authorizations: undefined,
      snapshots: plan.completionPolicySnapshots,
      identities: plan.completionPolicyIdentities,
    });
    expect(missingAuthorizations.issues.map((issue) => issue.code)).toEqual([
      "malformed-topology",
    ]);
    expect(missingAuthorizations.issues[0]?.message).toContain(
      "completionAuthorizations",
    );

    const missingSnapshots = inspectCompiledTopology(...args, {
      authorizations: plan.completionAuthorizations,
      snapshots: undefined,
      identities: plan.completionPolicyIdentities,
    });
    expect(
      missingSnapshots.issues.some(
        (issue) =>
          issue.code === "malformed-topology" &&
          issue.message.includes("completionPolicySnapshots"),
      ),
    ).toBe(true);

    const missingIdentities = inspectCompiledTopology(...args, {
      authorizations: plan.completionAuthorizations,
      snapshots: plan.completionPolicySnapshots,
      identities: undefined,
    });
    expect(
      missingIdentities.issues.some(
        (issue) =>
          issue.code === "malformed-topology" &&
          issue.message.includes("completionPolicyIdentities"),
      ),
    ).toBe(true);
  });

  it("rejects a content-addressed persisted plan whose completion index field is missing", () => {
    const plan = loopPlan();
    const record = createPersistedCompiledPlan(plan);
    const missing = rehashMutation(record, (copy) => {
      delete copy.completionPolicySnapshots;
    });
    const verdict = verifyPersistedCompiledPlan(missing, plan.graphId, new Set(["a"]));
    expect(verdict.kind).toBe("corrupt");
    if (verdict.kind !== "corrupt") throw new Error("expected a corrupt verdict");
    expect(verdict.reason).toContain("malformed-topology");
    expect(verdict.reason).toContain("completionPolicySnapshots");
  });
});

describe("P2-6 — the load gate reads the persisted node budget shape", () => {
  function budgetPlan() {
    const compiled = compileGraph(
      simpleDeclaration("p2a.persisted-budget", {
        budget: { max_input_tokens: 10, timeout_ms: 0 },
      }),
    );
    if (!compiled.ok) {
      throw new Error(
        "fixture must compile: " + compiled.errors.map((error) => error.code).join(", "),
      );
    }
    return compiled.plan;
  }

  it("accepts the budget plan this build compiled and persisted", () => {
    const plan = budgetPlan();
    const record = createPersistedCompiledPlan(plan);
    const nodeIds = new Set(["a"]);
    expect(verifyPersistedCompiledPlan(record, plan.graphId, nodeIds).kind).toBe(
      "verified",
    );
    expect(verifyPersistedPlan(record, plan.graphId, nodeIds).kind).toBe("verified");
    expect(readPersistedCompiledPlan(record, nodeIds)).toBeDefined();
  });

  it("refuses mutated budgets only at the consumer-shape gate, with a named reason", () => {
    const plan = budgetPlan();
    const record = createPersistedCompiledPlan(plan);
    const nodeIds = new Set(["a"]);
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly budget: unknown;
      readonly expectedFragment: string;
    }> = [
      { label: "non-object budget", budget: "oops", expectedFragment: "budget" },
      { label: "array budget", budget: [], expectedFragment: "budget" },
      { label: "null budget", budget: null, expectedFragment: "budget" },
      {
        label: "retired max_retries",
        budget: { max_retries: 1 },
        expectedFragment: "max_retries",
      },
      {
        label: "unknown key",
        budget: { cost_ceiling: 1 },
        expectedFragment: "cost_ceiling",
      },
      {
        label: "negative ceiling",
        budget: { timeout_ms: -5 },
        expectedFragment: "non-negative",
      },
      {
        label: "non-numeric ceiling",
        budget: { max_input_tokens: "10" },
        expectedFragment: "number",
      },
    ];

    for (const testCase of cases) {
      const mutated = rehashMutation(record, (copy) => {
        firstNodeOf(copy).budget = testCase.budget;
      });
      expect(
        verifyPersistedCompiledPlan(mutated, plan.graphId, nodeIds).kind,
        testCase.label,
      ).toBe("verified");
      const verdict = verifyPersistedPlan(mutated, plan.graphId, nodeIds);
      expect(verdict.kind, testCase.label).toBe("corrupt");
      if (verdict.kind !== "corrupt") throw new Error("expected a corrupt verdict");
      expect(verdict.reason, testCase.label).toContain(testCase.expectedFragment);
      expect(readPersistedCompiledPlan(mutated, nodeIds), testCase.label).toBeUndefined();
    }

    // The compiler's own budget shape still passes after re-addressing.
    const valid = rehashMutation(record, (copy) => {
      firstNodeOf(copy).budget = {
        max_input_tokens: 0,
        max_output_tokens: 5,
        max_cost_usd: 1,
        timeout_ms: 0,
      };
    });
    expect(verifyPersistedPlan(valid, plan.graphId, nodeIds).kind).toBe("verified");
  });
});
