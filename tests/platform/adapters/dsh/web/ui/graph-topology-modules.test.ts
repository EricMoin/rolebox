/** Stage-module guards for the graph-topology split; geometry output is locked separately. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const facade = readFileSync(
  "src/platform/adapters/dsh/web/ui/graph-topology.ts",
  "utf8",
);
const layout = readFileSync(
  "src/platform/adapters/dsh/web/ui/graph-topology-layout.ts",
  "utf8",
);

describe("graph-topology module split", () => {
  it("keeps the original public facade thin and re-exported", () => {
    expect(facade).toContain('export * from "./graph-topology-model.ts"');
    expect(facade).toContain('layoutGraphTopology');
    expect(facade).not.toContain("function layoutGraphTopology");
  });

  it("runs the layout as explicit named stages", () => {
    for (const stage of [
      "parseTopologyInput",
      "rankTopology",
      "classifyEdges",
      "placeBoxes",
      "assignPorts",
      "planChannels",
      "readLoopGroups",
      "measureChannels",
      "buildRoutes",
      "placeChips",
      "buildBands",
      "emitLayout",
    ]) {
      expect(layout).toContain(stage);
    }
    expect(layout.split("\n").length).toBeLessThan(100);
  });
});
