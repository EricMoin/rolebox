/** Stage-module guards for the graph-topology split; geometry output is locked separately. */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  callsMatching,
  exportsOf,
  functionDeclarations,
  hasExport,
  importedBindings,
  readSource,
} from "../../../../../helpers/ast-inspect.ts";

const UI_DIR = resolve(import.meta.dirname, "../../../../../../src/platform/adapters/dsh/web/ui");
const facade = readSource(resolve(UI_DIR, "graph-topology.ts"));
const layout = readSource(resolve(UI_DIR, "graph-topology-layout.ts"));
const stages = readSource(resolve(UI_DIR, "graph-topology-stages.ts"));

const STAGES = [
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
] as const;

describe("graph-topology module split", () => {
  it("keeps the original public facade thin and re-exported", () => {
    const exports = exportsOf(facade);
    expect(
      exports.some(
        (entry) =>
          entry.name === "*" &&
          entry.kind === "all" &&
          entry.from === "./graph-topology-model.ts",
      ),
    ).toBe(true);
    expect(
      exports.some(
        (entry) =>
          entry.name === "layoutGraphTopology" &&
          entry.kind === "named" &&
          entry.from === "./graph-topology-layout.ts",
      ),
    ).toBe(true);
    expect(functionDeclarations(facade, { name: "layoutGraphTopology" })).toEqual([]);
    // Positive control: the implementation is an exported declaration in the layout module.
    expect(
      functionDeclarations(layout, {
        name: "layoutGraphTopology",
        exported: true,
        hasBody: true,
      }),
    ).toHaveLength(1);
  });

  it("runs the layout as explicit named stages", () => {
    const importedStageNames = new Set(
      importedBindings(layout)
        .filter(
          (binding) =>
            binding.specifier === "./graph-topology-stages.ts" && binding.kind === "named",
        )
        .map((binding) => binding.importedName),
    );
    expect([...importedStageNames].sort()).toEqual([...STAGES].sort());
    for (const stage of STAGES) {
      expect(callsMatching(layout, { callee: stage }).length, stage).toBeGreaterThan(0);
      expect(hasExport(stages, stage, { kind: "function" }), stage).toBe(true);
    }
    expect(layout.text.split("\n").length).toBeLessThan(100);
  });
});
