/**
 * Loop-progress fixtures and driving helpers for the outcome-runtime progress
 * split tests.
 */
import { expect } from "vitest";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
  type OutcomeSubmissionResult,
} from "../../src/graph/outcome/runtime.ts";
import type {
  OutcomeLoopProgress,
  ProgressReport,
} from "../../src/graph/outcome/progress.ts";
import type { OutcomeGraphState } from "../../src/graph/outcome/graph-state.ts";
import { credentialOf, sideBranchLoopDeclaration } from "./outcome-runtime-fixture.ts";

// ── Loop progress: the declared comparison and its stopping policy (D5) ─────

/**
 * work -> review -> (revise) -> work with a DECLARED PROGRESS POLICY: the
 * continuation must carry the declared `revision` token (the comparison
 * object), and `max_unchanged` consecutive unchanged tokens stop the run.
 */
export function progressLoopDeclaration(options: {
  readonly maxTraversals: number;
  readonly maxUnchanged: number;
  readonly version?: number;
  readonly evaluator?: string;
}): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.progress",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }],
      },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review the work.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: "revise-loop",
        nodes: ["work", "review"],
        max_traversals: options.maxTraversals,
        continuation_outcome: "revise",
        exit_outcome: "approve",
        progress: {
          evaluator: options.evaluator ?? "revision-token",
          version: options.version ?? 1,
          subject: "revision",
          max_unchanged: options.maxUnchanged,
        },
      },
    ],
  };
}

/**
 * The progress loop where REVIEW declares an input: the D6 binding rides every
 * round, so a test can prove the stagnation judgement reads the DECLARED subject
 * and is not moved by anything else the payload carries (R1).
 */
export function progressInputLoopDeclaration(options: {
  readonly maxTraversals: number;
  readonly maxUnchanged: number;
}): GraphDeclarationV3 {
  const base = progressLoopDeclaration(options);
  return {
    ...base,
    name: "graph.progress-input",
    nodes: base.nodes.map((node) =>
      node.id === "review"
        ? { ...node, inputs: [{ from: "work", outcome: "done" }] }
        : node,
    ),
  };
}

/**
 * The same loop declared as TWO groups that BOTH take "revise" as their
 * continuation and BOTH declare a progress policy: one comparison is a fact
 * about the accepted outcome for every governing group, so both counters
 * advance, and the first group in plan order that reaches its threshold stops
 * the run. The other may stand ON its own threshold in the same committed body,
 * which the reader accepts because the body IS stopped by the progress policy.
 */
export function twoPolicyProgressDeclaration(
  maxUnchangedFirst: number,
  maxUnchangedSecond: number,
): GraphDeclarationV3 {
  return {
    version: 3,
    name: "graph.progress-two-policies",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }],
      },
      {
        id: "review",
        agent: "agent.review",
        prompt: "Review the work.",
        outcomes: [{ id: "revise" }, { id: "approve" }],
      },
    ],
    edges: [
      { from: "work", to: "review", outcome: "done" },
      { from: "review", to: "work", outcome: "revise" },
    ],
    loop_groups: [
      {
        id: "a-first",
        nodes: ["work", "review"],
        max_traversals: 20,
        continuation_outcome: "revise",
        exit_outcome: "approve",
        progress: {
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          max_unchanged: maxUnchangedFirst,
        },
      },
      {
        id: "b-second",
        nodes: ["work", "review"],
        max_traversals: 20,
        continuation_outcome: "revise",
        exit_outcome: "approve",
        progress: {
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          max_unchanged: maxUnchangedSecond,
        },
      },
    ],
  };
}

/** The same loop with a side branch, so the stop scope is observable. */
export function progressSideBranchDeclaration(maxUnchanged: number): GraphDeclarationV3 {
  const base = sideBranchLoopDeclaration(20);
  const group = (base.loop_groups ?? [])[0];
  if (group === undefined) throw new Error("fixture: the loop declares no group");
  return {
    ...base,
    name: "graph.progress-side",
    loop_groups: [
      {
        ...group,
        progress: {
          evaluator: "revision-token",
          version: 1,
          subject: "revision",
          max_unchanged: maxUnchanged,
        },
      },
    ],
  };
}

/** Drive the loop's work half: work answers done, arming the review attempt. */
export function workStep(
  runtime: OutcomeGraphRuntime,
  requests: readonly OutcomeDispatchRequest[],
  workAttempt: string,
  at: number,
): OutcomeSubmissionResult {
  const worked = runtime.submit(
    { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, workAttempt) },
    at,
  );
  expect(worked.kind).toBe("accepted");
  return worked;
}

/** Drive one loop round: work answers done, review answers revise with a token. */
export function reviseRound(
  runtime: OutcomeGraphRuntime,
  requests: readonly OutcomeDispatchRequest[],
  workAttempt: string,
  reviewAttempt: string,
  revision: unknown,
  at: number,
): OutcomeSubmissionResult {
  const worked = runtime.submit(
    { nodeId: "work", outcomeId: "done", credential: credentialOf(requests, workAttempt) },
    at,
  );
  expect(worked.kind).toBe("accepted");
  return runtime.submit(
    {
      nodeId: "review",
      outcomeId: "revise",
      credential: credentialOf(requests, reviewAttempt),
      data: { revision },
    },
    at + 1,
  );
}

/** The ONE progress report of an accepted continuation. */
export function onlyProgress(reports: readonly ProgressReport[] | undefined): ProgressReport {
  expect(reports).toHaveLength(1);
  const report = (reports ?? [])[0];
  if (report === undefined) throw new Error("fixture: no progress report");
  return report;
}

/** One loop group persisted progress, failing when the state carries none. */
export function progressEntry(state: OutcomeGraphState, groupId: string): OutcomeLoopProgress {
  const entry = state.loopProgress?.[groupId];
  if (entry === undefined) throw new Error("fixture: no progress entry for " + groupId);
  return entry;
}

/** Read one field of an unknown value as a record, or fail the fixture. */
export function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("fixture: " + what + " is not a record");
  }
  return value as Record<string, unknown>;
}
