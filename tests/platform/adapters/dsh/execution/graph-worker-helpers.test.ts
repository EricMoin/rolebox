/** Structural split guards and pure helper behavior for the DSH worker boundary. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DSH_GRAPH_WORKER_GRANT,
  DSH_GRAPH_WORKER_TOOLS,
  installDshGraphWorkerBoundary,
} from "../../../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import {
  createWorkerGrantPredicates,
  nativeResultContent,
  workerGuidance,
} from "../../../../../src/platform/adapters/dsh/execution/graph-worker-helpers.ts";

const source = readFileSync(
  "src/platform/adapters/dsh/execution/graph-worker.ts",
  "utf8",
);

describe("DSH graph worker boundary split", () => {
  it("keeps the public facade while delegating prepare and helper stages", () => {
    expect(source).toContain('from "./graph-worker-prepare.ts"');
    expect(source).toContain('from "./graph-worker-helpers.ts"');
    expect(source).toContain('from "./graph-worker-types.ts"');
    expect(source).not.toContain("function nativeResultContent");
    expect(source).not.toContain("const state: DshWorkerState");
    expect(source).not.toContain("createWorkerToolSession(");
    expect(typeof installDshGraphWorkerBoundary).toBe("function");
    expect(DSH_GRAPH_WORKER_TOOLS).toEqual(DSH_GRAPH_WORKER_GRANT);
  });

  it("resolves published names, baseline grants and delegation grants", () => {
    const predicates = createWorkerGrantPredicates(new Map([
      ["graph_submit_outcome", "worker_submit"],
      ["graph_declare", "worker_declare"],
    ]));
    expect(predicates.publishedGraphTool("graph_submit_outcome")).toBe("worker_submit");
    expect(predicates.canonicalGraphToolOf("worker_declare")).toBe("graph_declare");
    expect(predicates.canonicalGraphToolOf("graph_status")).toBeUndefined();
    expect(predicates.grantedBy("worker_submit", {})).toBe(true);
    expect(predicates.grantedBy("worker_declare", {})).toBe(false);
    expect(predicates.grantedBy("worker_declare", { delegationTools: ["graph_declare"] })).toBe(true);
  });

  it("flattens native result content and rewrites known guidance only", () => {
    expect(nativeResultContent({ content: [{ type: "text" }] })).toEqual([{ type: "text" }]);
    expect(nativeResultContent({ value: { emitted: [{ content: [{ type: "text" }] }] } }))
      .toEqual([{ type: "text" }]);
    const section = {
      name: "tool:bash",
      text: "Check the [exit code: N] marker on every bash result; investigate failures before moving on.",
      complete: false,
    };
    expect(workerGuidance({ ...section, complete: true }, {})).toEqual({ ...section, complete: true });
    expect(workerGuidance(section, { inheritedTools: ["bash"] }).text).toBe(section.text);
  });
});
