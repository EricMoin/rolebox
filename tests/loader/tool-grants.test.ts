import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { roleGrantsBrowseTool } from "../../src/loader/browse-grants.ts";
import { roleGrantsComputerTool } from "../../src/loader/computer-grants.ts";
import { memoryToolEnabled } from "../../src/memory/tool-policy.ts";
import { roleToolGranted } from "../../src/utils/tool-grant.ts";
import {
  forbiddenImports,
  importReferences,
  parseSourceText,
  readSource,
  stringLiteralsContaining,
} from "../helpers/ast-inspect.ts";

describe("shared role tool policy", () => {
  it("makes every family agree on exact, wildcard, missing and malformed maps", () => {
    const tools: Array<Record<string, boolean> | undefined> = [
      undefined,
      {},
      { "browse_*": false },
      { "*": false },
      { "*": false, browse_open: true },
      { "browse_*": true, browse_open: false },
      { "browse_op*": true, "browse_*": false },
      { browse_open: "false" as unknown as boolean },
      { "browse_*": "true" as unknown as boolean },
    ];
    for (const map of tools) {
      const expected = roleToolGranted(map, "browse_open");
      expect(roleGrantsBrowseTool(map, "browse_open"), JSON.stringify(map)).toBe(expected);
      expect(roleGrantsComputerTool(map, "browse_open"), JSON.stringify(map)).toBe(expected);
      expect(memoryToolEnabled("browse_open", map), JSON.stringify(map)).toBe(expected);
    }
  });

  it("uses exact entries before the longest trailing-star pattern", () => {
    expect(roleToolGranted({ "*": false, "browse_*": true }, "browse_open")).toBe(true);
    expect(roleToolGranted({ "browse_*": false, "browse_op*": true }, "browse_open")).toBe(true);
    expect(roleToolGranted({ "browse_*": true, browse_open: false }, "browse_open")).toBe(false);
    expect(roleToolGranted({ browse_open: "false" as unknown as boolean }, "browse_open")).toBe(false);
  });

  it("no longer couples browse gate imports to the computer module", () => {
    const source = readSource(join(import.meta.dirname, "../../src/loader/browse-use-gate.ts"));
    expect(importReferences(source).length).toBeGreaterThan(0);
    expect(forbiddenImports(source, (specifier) => specifier.includes("computer-use-gate"))).toEqual([]);
    expect(forbiddenImports(source, (specifier) => specifier.split("/").includes("cli"))).toEqual([]);
    expect(stringLiteralsContaining(source, "/cli/")).toEqual([]);
  });

  it("flags computer-gate and CLI coupling in fixtures via AST and ignores comments", () => {
    const violating = parseSourceText([
      'import { readComputerUse } from "./computer-use-gate.ts";',
      'import { run } from "../cli/run.ts";',
      'const runner = "/cli/run.ts";',
    ].join("\n"));
    const benign = parseSourceText([
      '// import { readComputerUse } from "./computer-use-gate.ts";',
      '// import { run } from "../cli/run.ts";',
      'import { gateFlagOf } from "./tool-use-gate.ts";',
      'const note = "computer-use-gate";',
    ].join("\n"));
    expect(
      forbiddenImports(violating, (specifier) => specifier.includes("computer-use-gate"))
        .map((reference) => reference.specifier),
    ).toEqual(["./computer-use-gate.ts"]);
    expect(
      forbiddenImports(violating, (specifier) => specifier.split("/").includes("cli"))
        .map((reference) => reference.specifier),
    ).toEqual(["../cli/run.ts"]);
    expect(stringLiteralsContaining(violating, "/cli/").map((literal) => literal.text)).toEqual([
      "../cli/run.ts",
      "/cli/run.ts",
    ]);
    expect(forbiddenImports(benign, (specifier) => specifier.includes("computer-use-gate"))).toEqual([]);
    expect(forbiddenImports(benign, (specifier) => specifier.split("/").includes("cli"))).toEqual([]);
    expect(stringLiteralsContaining(benign, "/cli/")).toEqual([]);
  });
});
