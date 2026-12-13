import { describe, expect, it } from "vitest";

import { compileGraph } from "../../src/graph/compiler/compile.ts";
import { parseGraphDeclarationV3 } from "../../src/graph/compiler/parse-declaration-v3.ts";
import { inspectCompiledTopology } from "../../src/graph/compiler/plan.ts";
import {
  isCompletionPolicyRef,
  loadCompletionPolicies,
  readCompletionPolicyBody,
} from "../../src/graph/policy/completion-policy.ts";
import {
  COMPLETION_POLICY_AUTHORIZATION_ENV,
  loadGraphCompletionPolicies,
} from "../../src/graph/policy/declarations.ts";
import { readTrustedCommandPolicy } from "../../src/graph/policy/acceptance-primitives.ts";

const NUL = "\u0000";

function baseDeclaration(): Record<string, unknown> {
  return {
    version: 3,
    name: "p2a.nul",
    nodes: [
      {
        id: "a",
        agent: "agent.a",
        prompt: "Do a.",
        outcomes: [{ id: "done" }],
      },
    ],
    edges: [],
  };
}

function nodesOf(declaration: Record<string, unknown>): Array<Record<string, unknown>> {
  return declaration.nodes as Array<Record<string, unknown>>;
}

function outcomesOf(node: Record<string, unknown>): Array<Record<string, unknown>> {
  return node.outcomes as Array<Record<string, unknown>>;
}

function authorizationEnv(document: unknown): Record<string, string> {
  return { [COMPLETION_POLICY_AUTHORIZATION_ENV]: JSON.stringify(document) };
}

describe("P2-1 — declarations refuse NUL in identifiers", () => {
  it("reports the exact field path for every NUL-bearing identifier in the parser", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly build: () => Record<string, unknown>;
      readonly path: string;
    }> = [
      {
        label: "graph name",
        build: () => ({ ...baseDeclaration(), name: `graph${NUL}x` }),
        path: "$.name",
      },
      {
        label: "node id",
        build: () => {
          const declaration = baseDeclaration();
          nodesOf(declaration)[0]!.id = `a${NUL}b`;
          return declaration;
        },
        path: "$.nodes[0].id",
      },
      {
        label: "outcome id",
        build: () => {
          const declaration = baseDeclaration();
          outcomesOf(nodesOf(declaration)[0]!)[0]!.id = `done${NUL}x`;
          return declaration;
        },
        path: "$.nodes[0].outcomes[0].id",
      },
      {
        label: "input from",
        build: () => {
          const declaration = baseDeclaration();
          nodesOf(declaration)[0]!.inputs = [{ from: `a${NUL}b`, outcome: "done" }];
          return declaration;
        },
        path: "$.nodes[0].inputs[0].from",
      },
      {
        label: "edge outcome",
        build: () => ({
          ...baseDeclaration(),
          edges: [{ from: "a", to: "a", outcome: `done${NUL}` }],
        }),
        path: "$.edges[0].outcome",
      },
      {
        label: "outcome data schema",
        build: () => {
          const declaration = baseDeclaration();
          outcomesOf(nodesOf(declaration)[0]!)[0]!.data = { schema: `schema${NUL}x` };
          return declaration;
        },
        path: "$.nodes[0].outcomes[0].data.schema",
      },
      {
        label: "acceptance validator",
        build: () => {
          const declaration = baseDeclaration();
          outcomesOf(nodesOf(declaration)[0]!)[0]!.acceptance = [
            { validator: `validator${NUL}x` },
          ];
          return declaration;
        },
        path: "$.nodes[0].outcomes[0].acceptance[0].validator",
      },
      {
        label: "completion policy request id",
        build: () => ({
          ...baseDeclaration(),
          completion_policy: { id: `policy${NUL}x`, revision: "1" },
        }),
        path: "$.completion_policy.id",
      },
      {
        label: "contract reference digest",
        build: () => {
          const declaration = baseDeclaration();
          nodesOf(declaration)[0]!.contractRef = {
            id: "contract",
            revision: "1",
            digest: `digest${NUL}x`,
          };
          return declaration;
        },
        path: "$.nodes[0].contractRef.digest",
      },
      {
        label: "natural completion outcome",
        build: () => {
          const declaration = baseDeclaration();
          nodesOf(declaration)[0]!.completion = {
            mode: "natural",
            outcome: `done${NUL}`,
          };
          return declaration;
        },
        path: "$.nodes[0].completion.outcome",
      },
      {
        label: "loop group id",
        build: () => ({
          ...baseDeclaration(),
          loop_groups: [
            {
              id: `L${NUL}`,
              nodes: ["a"],
              max_traversals: 1,
              continuation_outcome: "done",
              exit_outcome: "done",
            },
          ],
        }),
        path: "$.loop_groups[0].id",
      },
      {
        label: "loop group route",
        build: () => ({
          ...baseDeclaration(),
          loop_groups: [
            {
              id: "L",
              nodes: ["a"],
              max_traversals: 1,
              continuation_outcome: `done${NUL}`,
              exit_outcome: "done",
            },
          ],
        }),
        path: "$.loop_groups[0].continuation_outcome",
      },
      {
        label: "loop group member",
        build: () => ({
          ...baseDeclaration(),
          loop_groups: [
            {
              id: "L",
              nodes: [`a${NUL}`],
              max_traversals: 1,
              continuation_outcome: "done",
              exit_outcome: "done",
            },
          ],
        }),
        path: "$.loop_groups[0].nodes[0]",
      },
      {
        label: "progress evaluator",
        build: () => ({
          ...baseDeclaration(),
          loop_groups: [
            {
              id: "L",
              nodes: ["a"],
              max_traversals: 1,
              continuation_outcome: "done",
              exit_outcome: "done",
              progress: {
                evaluator: `eval${NUL}`,
                version: 1,
                subject: "artifact",
                max_unchanged: 1,
              },
            },
          ],
        }),
        path: "$.loop_groups[0].progress.evaluator",
      },
    ];

    for (const testCase of cases) {
      const result = parseGraphDeclarationV3(testCase.build());
      expect(result.ok, testCase.label).toBe(false);
      if (result.ok) throw new Error(`expected ${testCase.label} to be refused`);
      const issue = result.errors.find((entry) => entry.path === testCase.path);
      expect(issue, testCase.label).toBeDefined();
      expect(issue?.code, testCase.label).toBe("invalid-value");
      expect(issue?.message, testCase.label).toContain("NUL");
    }
  });

  it("refuses the formerly colliding terminal pair at both declaration entries", () => {
    const raw = {
      version: 3,
      name: "p2a.nul.terminal-collision",
      nodes: [
        { id: `a${NUL}b`, agent: "agent", prompt: "p", outcomes: [{ id: "c" }] },
        { id: "a", agent: "agent", prompt: "p", outcomes: [{ id: `b${NUL}c` }] },
      ],
      edges: [],
    };
    const parsed = parseGraphDeclarationV3(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("parser accepted a NUL-bearing declaration");
    expect(parsed.errors.some((issue) => issue.path === "$.nodes[0].id")).toBe(true);
    expect(parsed.errors.some((issue) => issue.path === "$.nodes[1].outcomes[0].id")).toBe(true);

    const compiled = compileGraph(raw);
    expect(compiled.ok).toBe(false);
  });

  it("refuses NUL identifiers handed straight to compileGraph", () => {
    const outcomeNul = baseDeclaration();
    outcomesOf(nodesOf(outcomeNul)[0]!)[0]!.id = `done${NUL}`;
    const outcomeResult = compileGraph(outcomeNul);
    expect(outcomeResult.ok).toBe(false);
    if (outcomeResult.ok) throw new Error("compiler accepted a NUL outcome id");
    expect(
      outcomeResult.errors.some((error) => error.path === "nodes.a.outcomes[0]"),
    ).toBe(true);

    const requestNul = {
      ...baseDeclaration(),
      completion_policy: { id: `policy${NUL}`, revision: "1" },
    };
    expect(compileGraph(requestNul).ok).toBe(false);

    const loopRouteNul = {
      ...baseDeclaration(),
      loop_groups: [
        {
          id: "L",
          nodes: ["a"],
          max_traversals: 1,
          continuation_outcome: `done${NUL}`,
          exit_outcome: "done",
        },
      ],
    };
    expect(compileGraph(loopRouteNul).ok).toBe(false);
  });

  it("refuses NUL policy identifiers and mapping rules in the policy layer", () => {
    const validBody = {
      version: 1,
      default: "ungranted",
      rules: [{ graphId: "g", nodeId: "n", outcome: "o", decision: "allow" }],
    };
    expect(readCompletionPolicyBody(validBody)).toBeDefined();
    expect(
      readCompletionPolicyBody({
        ...validBody,
        rules: [{ graphId: "g", nodeId: `n${NUL}o`, outcome: "o", decision: "allow" }],
      }),
    ).toBeUndefined();

    expect(
      isCompletionPolicyRef({ id: `p${NUL}`, revision: "1", digest: "d" }),
    ).toBe(false);
    expect(isCompletionPolicyRef({ id: "p", revision: "1", digest: "d" })).toBe(true);

    const loaded = loadCompletionPolicies({
      catalog: [{ id: `p${NUL}`, revision: "1", body: validBody }],
      authorized: [],
    });
    expect(loaded.registry.policies).toEqual([]);
    expect(loaded.issues.some((issue) => issue.kind === "malformed-catalog-entry")).toBe(
      true,
    );

    const authorized = loadCompletionPolicies({
      catalog: [{ id: "p", revision: "1", body: validBody }],
      authorized: [{ id: `p${NUL}`, revision: "1", digest: "d" }],
    });
    expect(authorized.registry.policies).toEqual([]);
    expect(authorized.issues.some((issue) => issue.kind === "malformed-authorization")).toBe(
      true,
    );

    const configured = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: [{ id: "host.policy", revision: "1", body: validBody }],
        authorize: [`host.policy${NUL}@1`],
      }),
    );
    expect(configured.registry.policies).toEqual([]);
    expect(configured.authorized).toEqual([]);
    expect(
      configured.issues.some(
        (issue) => issue.kind === "malformed-authorization" && issue.message.includes("NUL"),
      ),
    ).toBe(true);
  });

  it("refuses NUL identifiers in trusted command policies and plan topology", () => {
    const policy = readTrustedCommandPolicy(
      JSON.stringify([
        {
          graph: `g${NUL}`,
          node: "n",
          outcome: "o",
          argv: ["true"],
          cwd: "/tmp",
          timeout_ms: 1000,
          expect_exit_code: 0,
          artifact_refs: ["artifact"],
        },
      ]),
    );
    expect(policy.bindings).toEqual([]);
    expect(policy.issues).toHaveLength(1);

    const inspection = inspectCompiledTopology(
      [{ id: `a${NUL}b`, outcomes: [{ id: "c", acceptance: [] }] }],
      [],
      [],
      [{ nodeId: `a${NUL}b`, outcome: "c" }],
      { kind: "executable" },
    );
    expect(inspection.issues.map((issue) => issue.code)).toContain("malformed-topology");
  });
});
