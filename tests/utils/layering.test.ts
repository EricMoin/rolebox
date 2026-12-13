import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { importReferences, parseSourceText, readSource } from "../helpers/ast-inspect.ts";

const UTILS_DIR = resolve(import.meta.dirname, "../../src/utils");
const UPWARD_LAYERS = [
  "platform",
  "function",
  "resolver",
  "cli",
  "dispatch",
  "graph",
  "core",
  "memory",
  "hooks",
  "session",
  "team",
  "sync",
  "asset",
  "browse",
  "computer",
  "web",
  "loader",
  "tui",
  "recovery",
  "prompt",
  "terminal",
  "signal",
];
const UPWARD_IMPORT = new RegExp(`^\\.\\./(${UPWARD_LAYERS.join("|")})(/|$)`);

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) files.push(path);
  }
  return files;
}

describe("utils dependency direction", () => {
  it("never imports upward into platform, runtime, adapter or CLI layers", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(UTILS_DIR)) {
      const source = readSource(file);
      for (const reference of importReferences(source)) {
        if (!UPWARD_IMPORT.test(reference.specifier)) continue;
        offenders.push(`${relative(UTILS_DIR, file)}:${reference.line} -> ${reference.specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("detects upward imports (including type-only and dynamic) and ignores local/node modules", () => {
    const violating = parseSourceText([
      'import type { ToolAttachment } from "../platform/types.ts";',
      'import { helper } from "../function/fs-util.ts";',
      'export { x } from "../resolver/role-visibility.ts";',
      'const lazy = import("../cli/paths.ts");',
    ].join("\n"));
    expect(importReferences(violating)
      .map(reference => reference.specifier)
      .filter(specifier => UPWARD_IMPORT.test(specifier))).toEqual([
      "../platform/types.ts",
      "../function/fs-util.ts",
      "../resolver/role-visibility.ts",
      "../cli/paths.ts",
    ]);

    const benign = parseSourceText([
      'import { join } from "node:path";',
      'import { createSubLogger } from "../logger.ts";',
      'import { uniqueTmpPath } from "./tmp-path.ts";',
    ].join("\n"));
    expect(importReferences(benign)
      .map(reference => reference.specifier)
      .filter(specifier => UPWARD_IMPORT.test(specifier))).toEqual([]);
  });
});
