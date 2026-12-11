/**
 * Loop-group topology soundness (GE-01 / GE-02).
 *
 * - The compiler refuses a loop group whose in-group non-continuation
 *   subgraph still contains a directed cycle (`loop-cycle-without-continuation`).
 * - The compiler refuses a cyclic SCC split across two loop groups (the
 *   inspector requires containment in ONE group, matching the runtime's
 *   single-shared-group re-entry rule).
 * - A legacy/hand-built plan that bypasses the compiler still has its
 *   member→member re-entry cycles counted by the runtime and measured by the
 *   group's progress policy.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTempTrees } from "./helpers/temp-dirs.ts";
import { compileGraph } from "../../src/graph/compiler/compile.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import {
  createCompiledPlan,
  inspectCompiledTopology,
  type CompiledPlan,
} from "../../src/graph/compiler/plan.ts";
import { SqliteAcceptanceLedger } from "../../src/graph/ledger/sqlite-ledger.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";
import type { AttemptCredentialSource } from "../../src/graph/outcome/attempt-credential.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";

const NOW = 1_700_000_000_000;
const EMPTY_VALIDATORS = createValidatorRegistry([]);
const CREDENTIAL_SOURCE: AttemptCredentialSource = (binding) =>
  "credential:" + binding.attemptId;

const tempDirs: string[] = [];
afterEach(() => removeTempTrees(tempDirs));

/**
 * Build the plan a declaration describes WITHOUT running the plan inspector.
 * The runtime still enforces its own capped re-entry/progress rules on such a
 * legacy plan; the compiler simply never produces it any more.
 */
function legacyPlan(declaration: GraphDeclarationV3): CompiledPlan {
  const nodes = [...declaration.nodes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((node) => ({
      id: node.id,
      agent: node.agent,
      prompt: node.prompt,
      outcomes: [...node.outcomes]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((outcome) => ({ id: outcome.id, acceptance: [] as { validator: string; version?: number }[] })),
      ...(node.join === undefined ? {} : { join: node.join }),
    }));
  const edges = [...declaration.edges]
    .map((edge) => ({ from: edge.from, to: edge.to, outcome: edge.outcome }))
    .sort((a, b) =>
      a.from < b.from ? -1 : a.from > b.from ? 1
        : a.to < b.to ? -1 : a.to > b.to ? 1
          : a.outcome < b.outcome ? -1 : a.outcome > b.outcome ? 1 : 0);
  const loopGroups = [...(declaration.loop_groups ?? [])]
    .map((group) => ({
      id: group.id,
      nodes: [...group.nodes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      maxTraversals: group.max_traversals,
      continuationOutcome: group.continuation_outcome,
      exitOutcome: group.exit_outcome,
      ...(group.progress === undefined
        ? {}
        : {
          progress: {
            evaluator: group.progress.evaluator,
            version: group.progress.version,
            subject: group.progress.subject,
            maxUnchanged: group.progress.max_unchanged,
          },
        }),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const terminalOutcomes = nodes
    .flatMap((node) =>
      node.outcomes
        .filter((outcome) => !edges.some((edge) => edge.from === node.id && edge.outcome === outcome.id))
        .map((outcome) => ({ nodeId: node.id, outcome: outcome.id })))
    .sort((a, b) =>
      a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1
        : a.outcome < b.outcome ? -1 : a.outcome > b.outcome ? 1 : 0);
  return createCompiledPlan({
    graphId: declaration.name,
    declarationVersion: 3,
    nodes,
    edges,
    loopGroups,
    contractSnapshots: {},
    contractIdentities: {},
    completionPolicySnapshots: {},
    completionPolicyIdentities: {},
    completionAuthorizations: [],
    terminalOutcomes,
    executability: { kind: "executable" },
  });
}

interface Harness {
  readonly runtime: OutcomeGraphRuntime;
  readonly ledger: SqliteAcceptanceLedger;
  readonly dir: string;
  credentialOf(attemptId: string): string;
}

async function withPlan<T>(plan: CompiledPlan, fn: (harness: Harness) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "loop-containment-"));
  tempDirs.push(dir);
  const ledger = await SqliteAcceptanceLedger.create(dir);
  try {
    const credentials = new Map<string, string>();
    const runtime = new OutcomeGraphRuntime({
      plan,
      ledger,
      dispatch: (request) => {
        credentials.set(request.attemptId, request.credential);
      },
      validators: EMPTY_VALIDATORS,
      artifactRoot: dir,
      credentialIsolation: testHostCredentialIsolation(dir),
      clock: () => NOW,
      mintCredential: CREDENTIAL_SOURCE,
    });
    return await fn({
      runtime,
      ledger,
      dir,
      credentialOf: (attemptId) => {
        const credential = credentials.get(attemptId);
        if (credential === undefined) throw new Error("no dispatch for " + attemptId);
        return credential;
      },
    });
  } finally {
    ledger.close();
  }
}

const DOUBLE_BACK_EDGE: GraphDeclarationV3 = {
  version: 3,
  name: "graph.legacy-double-back-edge",
  nodes: [
    { id: "start", agent: "a.start", prompt: "start", outcomes: [{ id: "go" }] },
    {
      id: "draft",
      agent: "a.draft",
      prompt: "draft",
      join: { strategy: "any" },
      outcomes: [{ id: "ready" }, { id: "halt" }],
    },
    {
      id: "audit",
      agent: "a.audit",
      prompt: "audit",
      join: { strategy: "all" },
      outcomes: [{ id: "flagged" }, { id: "rework" }, { id: "passed" }],
    },
  ],
  edges: [
    { from: "start", to: "draft", outcome: "go" },
    { from: "draft", to: "audit", outcome: "ready" },
    { from: "audit", to: "draft", outcome: "flagged" },
    { from: "audit", to: "draft", outcome: "rework" },
  ],
  loop_groups: [
    {
      id: "rev",
      nodes: ["draft", "audit"],
      max_traversals: 1,
      continuation_outcome: "flagged",
      exit_outcome: "passed",
    },
  ],
};

const CONTINUATION_OFF_CYCLE: GraphDeclarationV3 = {
  version: 3,
  name: "graph.legacy-continuation-off-cycle",
  nodes: [
    {
      id: "a",
      agent: "a.a",
      prompt: "a",
      join: { strategy: "any" },
      outcomes: [{ id: "go" }, { id: "halt" }],
    },
    {
      id: "b",
      agent: "a.b",
      prompt: "b",
      join: { strategy: "all" },
      outcomes: [{ id: "back" }, { id: "stop" }],
    },
    {
      id: "c",
      agent: "a.c",
      prompt: "c",
      outcomes: [{ id: "again" }, { id: "seed" }, { id: "done" }],
    },
  ],
  edges: [
    { from: "c", to: "a", outcome: "again" },
    { from: "c", to: "a", outcome: "seed" },
    { from: "a", to: "b", outcome: "go" },
    { from: "b", to: "a", outcome: "back" },
  ],
  loop_groups: [
    {
      id: "rev",
      nodes: ["a", "b", "c"],
      max_traversals: 10,
      continuation_outcome: "again",
      exit_outcome: "done",
      progress: {
        evaluator: "revision-token",
        version: 1,
        subject: "rev",
        max_unchanged: 2,
      },
    },
  ],
};

describe("loop-group topology soundness (GE-01 / GE-02)", () => {
  it("compiler refusal and inspector refusal agree for a cycle split across two loop groups", () => {
    const declaration: GraphDeclarationV3 = {
      version: 3,
      name: "graph.split",
      nodes: [
        { id: "A", agent: "a.A", prompt: "A", outcomes: [{ id: "x" }, { id: "halt" }] },
        { id: "B", agent: "a.B", prompt: "B", outcomes: [{ id: "y" }, { id: "e2" }] },
        { id: "C", agent: "a.C", prompt: "C", outcomes: [{ id: "z" }] },
      ],
      edges: [
        { from: "A", to: "B", outcome: "x" },
        { from: "B", to: "C", outcome: "y" },
        { from: "C", to: "A", outcome: "z" },
      ],
      loop_groups: [
        { id: "g1", nodes: ["A", "B"], max_traversals: 2, continuation_outcome: "x", exit_outcome: "halt" },
        { id: "g2", nodes: ["B", "C"], max_traversals: 2, continuation_outcome: "y", exit_outcome: "e2" },
      ],
    };
    const compiled = compileGraph(declaration);
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.errors.map((entry) => entry.code)).toContain("cycle-not-in-loop-group");

    const inspection = inspectCompiledTopology(
      [
        { id: "A", outcomes: [{ id: "halt", acceptance: [] }, { id: "x", acceptance: [] }] },
        { id: "B", outcomes: [{ id: "e2", acceptance: [] }, { id: "y", acceptance: [] }] },
        { id: "C", outcomes: [{ id: "z", acceptance: [] }] },
      ],
      [
        { from: "A", to: "B", outcome: "x" },
        { from: "B", to: "C", outcome: "y" },
        { from: "C", to: "A", outcome: "z" },
      ],
      [
        { id: "g1", nodes: ["A", "B"], maxTraversals: 2, continuationOutcome: "x", exitOutcome: "halt" },
        { id: "g2", nodes: ["B", "C"], maxTraversals: 2, continuationOutcome: "y", exitOutcome: "e2" },
      ],
      [{ nodeId: "A", outcome: "halt" }, { nodeId: "B", outcome: "e2" }],
      { kind: "executable" },
    );
    expect(inspection.issues.map((entry) => entry.code)).toEqual(["cycle-not-in-loop-group"]);
  });

  it("compiler refusal and inspector refusal agree for a loop cycle that avoids the continuation outcome", () => {
    const declaration = DOUBLE_BACK_EDGE;
    const compiled = compileGraph(declaration);
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.errors.map((entry) => entry.code)).toEqual(["loop-cycle-without-continuation"]);

    const plan = legacyPlan(declaration);
    const inspection = inspectCompiledTopology(
      plan.nodes,
      plan.edges,
      plan.loopGroups,
      plan.terminalOutcomes,
      plan.executability,
    );
    expect(inspection.issues.map((entry) => entry.code)).toEqual(["loop-cycle-without-continuation"]);
  });

  it("still enforces max_traversals on a legacy double-back-edge plan at runtime (GE-01)", async () => {
    await withPlan(legacyPlan(DOUBLE_BACK_EDGE), ({ runtime, credentialOf }) => {
      expect(runtime.start(NOW).kind).toBe("started");
      const submit = (nodeId: string, outcomeId: string, attemptId: string, at: number) => {
        const result = runtime.submit(
          { nodeId, outcomeId, credential: credentialOf(attemptId) },
          at,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") throw new Error("fixture: submission refused");
        return result;
      };
      submit("start", "go", "start#1", NOW + 1);
      // draft#2 -> audit#3 is a forward edge: not counted until it re-enters a
      // settled member. audit#3 --rework--> draft settles a re-entry into the
      // already-settled draft via a second back-edge outside "flagged".
      const first = submit("draft", "ready", "draft#2", NOW + 2);
      expect(first.state.loopTraversals.rev).toBeUndefined();
      const rework = submit("audit", "rework", "audit#3", NOW + 3);
      expect(rework.state.loopTraversals.rev).toBe(1);
      expect(rework.state.phase).toBe("executing");
      // The next member→member cycle edge re-enters the settled audit and
      // exceeds the cap: stopped instead of running forever.
      const capped = submit("draft", "ready", "draft#4", NOW + 4);
      expect(capped.state.loopTraversals.rev).toBe(1);
      expect(capped.state.phase).toBe("stopped");
      expect(capped.stop).toMatchObject({
        reason: "loop-exhausted",
        loopGroupId: "rev",
        nodeId: "draft",
        outcomeId: "ready",
        traversals: 1,
        maxTraversals: 1,
      });
      expect(capped.dispatched).toEqual([]);
    });
  });

  it("measures bypass-cycle re-entries into progress and stops with progress-stalled (GE-01)", async () => {
    await withPlan(legacyPlan(CONTINUATION_OFF_CYCLE), ({ runtime, credentialOf }) => {
      expect(runtime.start(NOW).kind).toBe("started");
      const submit = (nodeId: string, outcomeId: string, attemptId: string, at: number) => {
        const result = runtime.submit(
          {
            nodeId,
            outcomeId,
            credential: credentialOf(attemptId),
            data: { rev: "same" },
          },
          at,
        );
        expect(result.kind).toBe("accepted");
        if (result.kind !== "accepted") throw new Error("fixture: submission refused");
        return result;
      };
      // c#1 is the entry. c --again--> a is the declared continuation (unused
      // by the repeating cycle); c --seed--> a starts the cycle a --go--> b
      // --back--> a, which never traverses the continuation outcome.
      submit("c", "seed", "c#1", NOW + 1);
      submit("a", "go", "a#2", NOW + 2);
      const b1 = submit("b", "back", "b#3", NOW + 3);
      expect(b1.state.loopTraversals.rev).toBe(1);
      const a2 = submit("a", "go", "a#4", NOW + 4);
      expect(a2.state.loopTraversals.rev).toBe(2);
      const b2 = submit("b", "back", "b#5", NOW + 5);
      expect(b2.state.loopTraversals.rev).toBe(3);
      expect(b2.state.phase).toBe("stopped");
      expect(b2.stop).toMatchObject({
        reason: "progress-stalled",
        loopGroupId: "rev",
        unchanged: 2,
        maxUnchanged: 2,
      });
      expect(b2.progress?.map((report) => report.verdict)).toEqual(["unchanged"]);
      expect(b2.dispatched).toEqual([]);
    });
  });
});
