import { describe, expect, it } from "vitest";
import { augmentToolResultWithHostDispatches } from "../../../../../src/platform/adapters/antigravity/graph/graph-host-support.ts";
import type { AntigravitySubagentDispatch } from "../../../../../src/platform/adapters/antigravity/graph/graph-host-types.ts";

const pending: AntigravitySubagentDispatch[] = [{
  graph_id: "g1",
  node_id: "worker",
  attempt_id: "worker#1",
  agent: "builder",
  role_name: "Builder",
  model: "inherit",
  launch_token: "token-1",
  invoke_subagent: { TypeName: "rolebox--builder", Role: "Builder", Model: "inherit", Prompt: "work" },
}];

describe("Antigravity graph result augmentation", () => {
  it("keeps pending dispatches on plain-text results for declare, status and control", () => {
    for (const toolName of ["graph_declare", "graph_status", "graph_control"]) {
      const result = augmentToolResultWithHostDispatches(toolName, "plain summary", pending, []);
      expect(result).toContain("plain summary");
      expect(result).toContain("## Pending Antigravity Subagent Dispatches");
      expect(result).toContain("\"launch_token\": \"token-1\"");
    }
  });

  it("appends unrecoverable dispatches to plain-text results too", () => {
    const result = augmentToolResultWithHostDispatches(
      "graph_declare",
      "plain summary",
      [],
      [{ graph_id: "g1", node_id: "worker", attempt_id: "worker#1", reason: "expired" }],
    );
    expect(result).toContain("## Unrecoverable Antigravity Subagent Dispatches");
    expect(result).toContain("worker#1: expired");
  });
});
