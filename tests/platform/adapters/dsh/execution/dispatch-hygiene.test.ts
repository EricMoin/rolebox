/**
 * DSH dispatch facade import hygiene and ownership guards.
 *
 * Split from the former monolithic dispatch.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  join,
} from "node:path";
import {
  callsMatching,
  classDeclarations,
  forbiddenImports,
  hasImport,
  readSource,
} from "../../../../helpers/ast-inspect.ts";
import {
  dispatchIdempotencyKeyOf,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import {
  setupDispatchFixture,
  teardownDispatchFixture,
} from "./dispatch-fixtures.ts";

beforeEach(setupDispatchFixture);
afterEach(teardownDispatchFixture);

// ── Import hygiene ──────────────────────────────────────────────────────────

describe("dsh dispatch code import hygiene", () => {
  const EXECUTION_DIR = join(
    import.meta.dirname,
    "../../../../../src/platform/adapters/dsh/execution",
  );
  const isPlatformSdk = (specifier: string): boolean =>
    specifier.includes("@opencode-ai") || specifier.includes("@deepseek-ai/");

  it("contains no @opencode-ai or @deepseek-ai imports", () => {
    const files = [
      "dispatch.ts",
      "dispatch-settlement-registry.ts",
      "outcome-dispatch.ts",
      "outcome-query-port.ts",
      "outcome-watch-port.ts",
    ];
    const sources = files.map((file) => ({ file, source: readSource(join(EXECUTION_DIR, file)) }));
    // Positive control: the AST scan observes real imports in the facades.
    expect(hasImport(sources[0]!.source, "./dispatch-settlement-registry.ts")).toBe(true);
    expect(hasImport(sources[2]!.source, "./outcome-query-port.ts")).toBe(true);
    for (const { file, source } of sources) {
      expect(forbiddenImports(source, isPlatformSdk), file).toEqual([]);
    }
  });

  it("keeps settlement and outcome port implementation out of the facades", () => {
    const dispatchSource = readSource(join(EXECUTION_DIR, "dispatch.ts"));
    expect(hasImport(dispatchSource, "./dispatch-settlement-registry.ts")).toBe(true);
    expect(classDeclarations(dispatchSource, { name: "DshRunSettlementRegistry" })).toEqual([]);
    const registrySource = readSource(join(EXECUTION_DIR, "dispatch-settlement-registry.ts"));
    // Positive control: the registry module owns the declaration the facade must not.
    expect(
      classDeclarations(registrySource, { name: "DshRunSettlementRegistry", exported: true }),
    ).toHaveLength(1);

    const outcomeSource = readSource(join(EXECUTION_DIR, "outcome-dispatch.ts"));
    expect(hasImport(outcomeSource, "./outcome-query-port.ts")).toBe(true);
    expect(hasImport(outcomeSource, "./outcome-watch-port.ts")).toBe(true);
    expect(
      callsMatching(outcomeSource, {
        callee: "dispatchIdempotencyKeyOf",
        args: [{ kind: "object" }],
      }),
    ).toEqual([]);
    // Positive control: the watch port legitimately builds an inline key object.
    const watchSource = readSource(join(EXECUTION_DIR, "outcome-watch-port.ts"));
    expect(
      callsMatching(watchSource, {
        callee: "dispatchIdempotencyKeyOf",
        args: [{ kind: "object" }],
      }).length,
    ).toBeGreaterThan(0);
  });
});
