/** Pure helper behavior for the DSH worker boundary. */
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

describe("DSH graph worker boundary helpers", () => {
  it("exports the boundary facade and keeps the worker tool set equal to the grant", () => {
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
    expect(nativeResultContent({ content: [
      { type: "text", text: "ok" },
      { type: "text", text: 42 },
      { type: 7 },
      null,
    ] })).toEqual([{ type: "text", text: "ok" }]);
    expect(nativeResultContent({ value: { emitted: [{ content: [{ type: "text" }] }] } }))
      .toEqual([{ type: "text" }]);
    expect(nativeResultContent({ value: {}, emitted: "not-an-array" })).toEqual([]);
    const section = {
      name: "tool:bash",
      text: "Check the [exit code: N] marker on every bash result; investigate failures before moving on.",
      complete: false,
    };
    expect(workerGuidance({ ...section, complete: true }, {})).toEqual({ ...section, complete: true });
    expect(workerGuidance(section, { inheritedTools: ["bash"] }).text).toBe(section.text);
  });
});
