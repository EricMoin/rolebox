/**
 * Join fixtures for the outcome-runtime join split tests.
 */
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import { createCompiledPlan, type CompiledPlan } from "../../src/graph/compiler/plan.ts";

/**
 * arb splits into brc and crb, which both converge on djoin. The convergence
 * node declares join:all, so its attempt may be minted ONLY once both branches
 * have arrived — the reproduced defect was djoin being armed twice, on #4 and
 * then #5, with the attempt in flight overwritten by the second arm.
 */
export const DIAMOND_ALL: GraphDeclarationV3 = {
  version: 3,
  name: "graph.diamond-all",
  nodes: [
    { id: "arb", agent: "agent.arb", prompt: "Split.", outcomes: [{ id: "split" }] },
    { id: "brc", agent: "agent.brc", prompt: "Branch B.", outcomes: [{ id: "done" }] },
    { id: "crb", agent: "agent.crb", prompt: "Branch C.", outcomes: [{ id: "done" }] },
    {
      id: "djoin",
      agent: "agent.djoin",
      prompt: "Join.",
      outcomes: [{ id: "merged" }],
      join: { strategy: "all" },
    },
  ],
  edges: [
    { from: "arb", to: "brc", outcome: "split" },
    { from: "arb", to: "crb", outcome: "split" },
    { from: "brc", to: "djoin", outcome: "done" },
    { from: "crb", to: "djoin", outcome: "done" },
  ],
};

/**
 * The same diamond with join:any: the FIRST branch arms djoin, and the second
 * branch then arrives while djoin is already in flight — the exact shape in
 * which the old reducer overwrote the running attempt with a new one.
 */
export const DIAMOND_ANY: GraphDeclarationV3 = {
  ...DIAMOND_ALL,
  name: "graph.diamond-any",
  nodes: DIAMOND_ALL.nodes.map((node) =>
    node.id === "djoin"
      ? { ...node, join: { strategy: "any" as const } }
      : node,
  ),
};

/**
 * A loop whose convergence node is a real join: the splitter s fans out to a
 * and b, which converge on j with join:all, and j's continuation re-enters the
 * loop at s. Every round therefore has to wait for BOTH a and b again — a
 * previous round's arrival must not satisfy the new round's join.
 */
export function loopJoinDeclaration(maxTraversals: number): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.loop-join",
    nodes: [
      { id: "s", agent: "agent.s", prompt: "Open a round.", outcomes: [{ id: "next" }] },
      { id: "a", agent: "agent.a", prompt: "Branch A.", outcomes: [{ id: "done" }] },
      { id: "b", agent: "agent.b", prompt: "Branch B.", outcomes: [{ id: "done" }] },
      {
        id: "j",
        agent: "agent.j",
        prompt: "Join.",
        outcomes: [{ id: "again" }, { id: "exit" }],
        join: { strategy: "all" },
      },
    ],
    edges: [
      { from: "s", to: "a", outcome: "next" },
      { from: "s", to: "b", outcome: "next" },
      { from: "a", to: "j", outcome: "done" },
      { from: "b", to: "j", outcome: "done" },
      { from: "j", to: "s", outcome: "again" },
    ],
    loop_groups: [
      {
        id: "rounds",
        nodes: ["s", "a", "b", "j"],
        max_traversals: maxTraversals,
        continuation_outcome: "again",
        exit_outcome: "exit",
      },
    ],
  };
}

/**
 * A loop whose convergence nodes depend on EACH OTHER: c1's quorum needs two of
 * {z, e, c3}, c2's join needs e and c1, and c3's needs e and c2 — so c1 depends
 * on c3, c3 on c2 and c2 on c1, a cycle of candidates. `z` is the outside
 * satisfier that lets the cycle bootstrap (c1 is armed by e + z) and `w`
 * withdraws it again, so a later `e` advance finds all three settled with every
 * one of them depending on another member being re-armed in the same breath.
 */
export function joinCycleDeclaration(): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.join-cycle",
    nodes: [
      { id: "a0", agent: "agent.a0", prompt: "Seed.", outcomes: [{ id: "clear" }] },
      { id: "u", agent: "agent.u", prompt: "Reset.", outcomes: [{ id: "reset" }] },
      { id: "v", agent: "agent.v", prompt: "Boot.", outcomes: [{ id: "boot" }] },
      { id: "w", agent: "agent.w", prompt: "Second seed.", outcomes: [{ id: "clear" }] },
      {
        id: "z",
        agent: "agent.z",
        prompt: "Relay.",
        outcomes: [{ id: "seed" }],
        join: { strategy: "any" },
      },
      {
        id: "e",
        agent: "agent.e",
        prompt: "Split.",
        outcomes: [{ id: "go" }],
        join: { strategy: "any" },
      },
      {
        id: "c1",
        agent: "agent.c1",
        prompt: "C1.",
        outcomes: [{ id: "done" }],
        join: { strategy: "quorum", quorum: 2 },
      },
      {
        id: "c2",
        agent: "agent.c2",
        prompt: "C2.",
        outcomes: [{ id: "done" }],
        join: { strategy: "all" },
      },
      {
        id: "c3",
        agent: "agent.c3",
        prompt: "C3.",
        outcomes: [{ id: "done" }, { id: "again" }, { id: "exit" }],
        join: { strategy: "all" },
      },
    ],
    edges: [
      { from: "a0", to: "z", outcome: "clear" },
      { from: "w", to: "z", outcome: "clear" },
      { from: "z", to: "c1", outcome: "seed" },
      { from: "u", to: "e", outcome: "reset" },
      { from: "v", to: "e", outcome: "boot" },
      { from: "e", to: "c1", outcome: "go" },
      { from: "e", to: "c2", outcome: "go" },
      { from: "e", to: "c3", outcome: "go" },
      { from: "c1", to: "c2", outcome: "done" },
      { from: "c2", to: "c3", outcome: "done" },
      { from: "c3", to: "c1", outcome: "done" },
      { from: "c3", to: "e", outcome: "again" },
    ],
    loop_groups: [
      {
        id: "rounds",
        nodes: ["a0", "u", "v", "w", "z", "e", "c1", "c2", "c3"],
        max_traversals: 20,
        continuation_outcome: "again",
        exit_outcome: "exit",
      },
    ],
  };
}

/**
 * Build the plan a declaration describes WITHOUT running the plan inspector.
 * Used only by fixtures whose runtime property (join arming on a cyclic
 * candidate dependency) predates a compile-time topology rule that now refuses
 * the declaration; the legacy plan still exercises the runtime path directly.
 */
export function planWithoutInspector(declaration: GraphDeclarationV3): CompiledPlan {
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
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const terminalOutcomes = nodes
    .flatMap((node) =>
      node.outcomes
        .filter((outcome) => !edges.some((edge) => edge.from === node.id && edge.outcome === outcome.id))
        .map((outcome) => ({ nodeId: node.id, outcome: outcome.id })),
    )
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
