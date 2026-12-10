import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { roleGrantsBrowseTool } from "../../src/loader/browse-grants.ts";
import { roleGrantsComputerTool } from "../../src/loader/computer-grants.ts";
import { memoryToolEnabled } from "../../src/memory/tool-policy.ts";
import { roleToolGranted } from "../../src/utils/tool-grant.ts";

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
    const source = readFileSync(join(import.meta.dirname, "../../src/loader/browse-use-gate.ts"), "utf-8");
    expect(source).not.toContain("computer-use-gate");
    expect(source).not.toContain("/cli/");
  });
});
