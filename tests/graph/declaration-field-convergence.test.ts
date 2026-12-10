/**
 * M-09 convergence: the authoring front-end and the compiler share one set of
 * v3 field rules. These tests pin both the shared reader decisions and the two
 * public diagnostic adapters (`DeclarationV3Issue` vs `CompileIssue`) plus the
 * intentional leniencies of the direct `compileGraph` entry.
 */
import { describe, expect, it } from "vitest";
import { compileGraph } from "../../src/graph/compiler/compile.ts";
import { parseGraphDeclarationV3 } from "../../src/graph/compiler/parse-declaration-v3.ts";
import {
  readV3AcceptanceRequirementField,
  readV3BudgetField,
  readV3JoinField,
  readV3OutcomeDataField,
  type DeclarationFieldIssue,
} from "../../src/graph/compiler/declaration-fields.ts";

function collect<T>(
  run: (report: (issue: DeclarationFieldIssue) => void) => T,
): { value: T; issues: DeclarationFieldIssue[] } {
  const issues: DeclarationFieldIssue[] = [];
  const value = run(issue => issues.push(issue));
  return { value, issues };
}

function baseDeclaration(): Record<string, unknown> {
  return {
    version: 3,
    name: "shared.fields",
    nodes: [{ id: "a", agent: "agent.a", prompt: "Do a.", outcomes: [{ id: "done" }] }],
    edges: [],
  };
}

function withNodeField(field: Record<string, unknown>): Record<string, unknown> {
  const declaration = baseDeclaration();
  const nodes = declaration.nodes as Array<Record<string, unknown>>;
  Object.assign(nodes[0]!, field);
  return declaration;
}

function nodeOutcomeField(
  field: Record<string, unknown>,
): Record<string, unknown> {
  const declaration = baseDeclaration();
  const nodes = declaration.nodes as Array<Record<string, unknown>>;
  const outcomes = nodes[0]!.outcomes as Array<Record<string, unknown>>;
  Object.assign(outcomes[0]!, field);
  return declaration;
}

function parseAccepted(input: unknown): boolean {
  return parseGraphDeclarationV3(input).ok;
}

function compileAccepted(input: unknown): boolean {
  return compileGraph(input).ok;
}

describe("shared v3 field readers", () => {
  it("reads outcome data with one finite-number version rule", () => {
    const valid = collect(report => readV3OutcomeDataField(
      { schema: "plan.v1", version: 2 }, "$.data", report));
    expect(valid.issues).toEqual([]);
    expect(valid.value).toEqual({ schema: "plan.v1", version: 2 });

    for (const version of ["2", Number.POSITIVE_INFINITY, Number.NaN]) {
      const invalid = collect(report => readV3OutcomeDataField(
        { schema: "plan.v1", version }, "$.data", report));
      expect(invalid.value).toBeUndefined();
      expect(invalid.issues.map(issue => issue.path)).toContain("$.data.version");
      expect(invalid.issues.some(issue => issue.code === "wrong-type" || issue.code === "invalid-value")).toBe(true);
    }
  });

  it("reads an acceptance version as a positive safe integer", () => {
    for (const version of [0, -3, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const read = collect(report => readV3AcceptanceRequirementField(
        { validator: "schema.check", version }, "$.acceptance[0]", report));
      expect(read.value).toBeUndefined();
      expect(read.issues).toEqual([expect.objectContaining({
        code: "invalid-value",
        path: "$.acceptance[0].version",
      })]);
    }
    const valid = collect(report => readV3AcceptanceRequirementField(
      { validator: "schema.check" }, "$.acceptance[0]", report));
    expect(valid.issues).toEqual([]);
    expect(valid.value).toEqual({ validator: "schema.check" });
  });

  it("reads joins in strict front-end mode and preserves direct-compile leniency", () => {
    const strict = collect(report => readV3JoinField(
      { strategy: "all", quorum: 1 }, "$.join", report, { rejectQuorumOnSingle: true }));
    expect(strict.value).toBeUndefined();
    expect(strict.issues).toEqual([expect.objectContaining({
      code: "invalid-value", path: "$.join.quorum",
    })]);
    const lenient = collect(report => readV3JoinField(
      { strategy: "all", quorum: 1 }, "$.join", report, { rejectQuorumOnSingle: false }));
    expect(lenient.issues).toEqual([]);
    expect(lenient.value).toEqual({ strategy: "all" });

    const missing = collect(report => readV3JoinField(
      { strategy: "quorum" }, "$.join", report, { rejectQuorumOnSingle: true }));
    expect(missing.value).toBeUndefined();
    expect(missing.issues).toEqual([expect.objectContaining({
      code: "missing-field", path: "$.join.quorum",
    })]);
  });

  it("rejects unknown, unsupported and out-of-bound budget fields", () => {
    for (const [raw, path] of [
      [{ cost_ceiling: 1 }, "$.budget.cost_ceiling"],
      [{ max_retries: 1 }, "$.budget.max_retries"],
      [{ max_retries: undefined }, "$.budget.max_retries"],
      [{ timeout_ms: -5 }, "$.budget.timeout_ms"],
      [{ max_cost_usd: "1" }, "$.budget.max_cost_usd"],
    ] as const) {
      const read = collect(report => readV3BudgetField(raw, "$.budget", report));
      expect(read.value).toBeUndefined();
      expect(read.issues.map(issue => issue.path)).toContain(path);
    }
    const valid = collect(report => readV3BudgetField({
      max_input_tokens: 0,
      max_output_tokens: 0,
      max_cost_usd: 0,
      timeout_ms: 0,
    }, "$.budget", report));
    expect(valid.issues).toEqual([]);
    expect(valid.value).toEqual({
      max_input_tokens: 0,
      max_output_tokens: 0,
      max_cost_usd: 0,
      timeout_ms: 0,
    });
  });
});

describe("front-end / compiler field agreement", () => {
  it("agrees on valid and malformed outcome data", () => {
    for (const data of [
      { schema: "plan.v1" },
      { schema: "plan.v1", version: 2 },
      { schema: "" },
      { schema: "plan.v1", version: "2" },
      "plan.v1",
    ]) {
      const declaration = nodeOutcomeField({ data });
      expect(compileAccepted(declaration)).toBe(parseAccepted(declaration));
    }
  });

  it("agrees on valid and malformed acceptance requirements", () => {
    for (const acceptance of [
      [{ validator: "schema.check" }],
      [{ validator: "schema.check", version: 7 }],
      [{ validator: "schema.check", version: 0 }],
      [{ validator: "" }],
      [{ validator: "schema.check", version: 1.5 }],
      { validator: "schema.check" },
    ]) {
      const declaration = nodeOutcomeField({ acceptance });
      expect(compileAccepted(declaration)).toBe(parseAccepted(declaration));
    }
  });

  it("agrees on join shape failures while keeping the direct-entry projection", () => {
    for (const join of [
      { strategy: "all" },
      { strategy: "quorum", quorum: 2 },
      { strategy: "quorum" },
      { strategy: "sometimes" },
      { strategy: "all", quorum: 1 },
    ]) {
      const declaration = withNodeField({ join });
      const parserAccepts = parseAccepted(declaration);
      const compiled = compileGraph(declaration);
      // The only deliberate divergence: the front-end refuses a surplus quorum
      // that the direct compiler entry has always projected away.
      if (parserAccepts) expect(compiled.ok).toBe(true);
      else expect(compiled.ok).toBe(join.strategy === "all" ? true : false);
    }
    const projected = compileGraph(withNodeField({ join: { strategy: "all", quorum: 1 } }));
    expect(projected.ok && projected.plan.nodes[0]?.join).toEqual({ strategy: "all" });
  });

  it("agrees on budget validation", () => {
    for (const budget of [
      { timeout_ms: 0 },
      { max_input_tokens: 0, max_cost_usd: 0 },
      { max_retries: 0 },
      { timeout_ms: -5 },
      { max_cost_usd: "1" },
      { cost_ceiling: 1 },
      "budget",
    ]) {
      const declaration = withNodeField({ budget });
      expect(compileAccepted(declaration)).toBe(parseAccepted(declaration));
    }
  });

  it("keeps front-end-only closed-key strictness for direct compile input", () => {
    for (const field of [
      { data: { schema: "s", extra: true } },
      { acceptance: [{ validator: "v", extra: true }] },
      { join: { strategy: "all", extra: true } },
    ]) {
      const declaration = baseDeclaration();
      const nodes = declaration.nodes as Array<Record<string, unknown>>;
      const outcomes = nodes[0]!.outcomes as Array<Record<string, unknown>>;
      Object.assign(outcomes[0]!, field);
      expect(parseAccepted(declaration)).toBe(false);
      expect(compileAccepted(declaration)).toBe(true);
    }
    const budgetDeclaration = withNodeField({ budget: { extra: 1 } });
    expect(parseAccepted(budgetDeclaration)).toBe(false);
    expect(compileAccepted(budgetDeclaration)).toBe(false);
  });
});
