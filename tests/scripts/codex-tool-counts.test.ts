import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCodexRuntime } from "../../src/platform/adapters/codex/runtime.ts";
import { COMPUTER_TOOL_NAMES } from "../../src/loader/computer-grants.ts";
import { BROWSE_TOOL_NAMES } from "../../src/loader/browse-grants.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runtimeToolNames(computerUse: boolean, browseUse: boolean): string[] {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-codex-tool-counts-"));
  fixtures.push(dir);
  const runtime = createCodexRuntime({
    directory: dir,
    storeRoot: join(dir, "graph-store"),
    roles: [],
    computerUse,
    browseUse,
    codexHome: join(dir, "codex-home"),
    env: {},
  });
  try {
    return Object.keys(runtime.tools).sort();
  } finally {
    runtime.close();
  }
}

describe("Codex tool counts and compatibility docs", () => {
  it("derives the 30 base tools and the 68 desktop+browser tools from the runtime", () => {
    const base = runtimeToolNames(false, false);
    const both = runtimeToolNames(true, true);
    expect(base).toHaveLength(30);
    expect(both).toHaveLength(68);

    const baseSet = new Set(base);
    const extra = both.filter(name => !baseSet.has(name));
    const computer = extra.filter(name => (COMPUTER_TOOL_NAMES as readonly string[]).includes(name));
    const browser = extra.filter(name => (BROWSE_TOOL_NAMES as readonly string[]).includes(name));
    expect(extra).toHaveLength(COMPUTER_TOOL_NAMES.length + BROWSE_TOOL_NAMES.length);
    expect([...computer, ...browser].sort()).toEqual(extra);

    const doc = readFileSync(join(ROOT, "docs/compatibility.md"), "utf8").replace(/\s+/g, " ");
    const sentence = `It registers ${base.length} base tools, or ${both.length} with both desktop and browser families (${computer.length} desktop + ${browser.length} browser tools).`;
    expect(doc).toContain(sentence);
    const codexDoc = readFileSync(join(ROOT, "docs/codex.md"), "utf8").replace(/\s+/g, " ");
    expect(codexDoc).toContain(`The MCP server registers ${base.length} base tools.`);
    expect(codexDoc).toContain(`it registers ${both.length};`);
  });
});
