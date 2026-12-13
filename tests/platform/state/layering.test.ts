import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  forbiddenImports,
  importReferences,
  parseSourceText,
  readSource,
  stringLiteralsContaining,
  type ParsedSource,
} from "../../helpers/ast-inspect.ts";

const SRC = resolve(import.meta.dirname, "../../../src");
const SHARED_CONSUMERS = ["tui", "computer", "browse", "entries", "platform"];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) files.push(path);
  }
  return files;
}

function isCliSpecifier(specifier: string): boolean {
  return specifier.split("/").includes("cli");
}

function cliImportsOf(source: ParsedSource) {
  return forbiddenImports(source, isCliSpecifier);
}

describe("state/platform layering", () => {
  it("keeps shared/UI/plugin layers independent from the CLI command layer", () => {
    const offenders: string[] = [];
    for (const layer of SHARED_CONSUMERS) {
      for (const file of sourceFiles(join(SRC, layer))) {
        const source = readSource(file);
        for (const reference of cliImportsOf(source)) {
          offenders.push(`${relative(SRC, file)}:${reference.line} -> ${reference.specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the computer delivery module independent of the CLI namespace", () => {
    const delivery = readSource(join(SRC, "computer/delivery.ts"));
    expect(importReferences(delivery).length).toBeGreaterThan(0);
    expect(cliImportsOf(delivery)).toEqual([]);
    expect(stringLiteralsContaining(delivery, "/cli/")).toEqual([]);
  });

  it("flags CLI imports (including dynamic/require) and ignores comments, strings and lookalike segments", () => {
    const violating = parseSourceText([
      'import { run } from "../../cli/main.ts";',
      'export { help } from "../cli/help.ts";',
      'const lazy = import("../cli/dynamic.ts");',
      'const loaded = require("./cli/legacy.cjs");',
    ].join("\n"), "fixture.ts");
    const benign = parseSourceText([
      '// import { run } from "../../cli/main.ts";',
      'import { client } from "../client/foo.ts";',
      'import { incline } from "./incli/foo.ts";',
      'const label = "../cli/main.ts";',
    ].join("\n"), "fixture.ts");
    expect(cliImportsOf(violating).map((reference) => reference.specifier)).toEqual([
      "../../cli/main.ts",
      "../cli/help.ts",
      "../cli/dynamic.ts",
      "./cli/legacy.cjs",
    ]);
    expect(cliImportsOf(benign)).toEqual([]);
  });

  it("computer delivery guard catches CLI imports and literals but ignores comments", () => {
    const violating = parseSourceText([
      'import { run } from "../cli/delivery.ts";',
      'const scriptPath = "/cli/delivery.ts";',
    ].join("\n"));
    const benign = parseSourceText([
      '// import { run } from "../cli/delivery.ts";',
      '// path mention "/cli/delivery.ts"',
      'import { config } from "./client/config.ts";',
      'const scriptPath = "./client/delivery.ts";',
    ].join("\n"));
    expect(cliImportsOf(violating).map((reference) => reference.specifier)).toEqual([
      "../cli/delivery.ts",
    ]);
    expect(stringLiteralsContaining(violating, "/cli/").map((literal) => literal.text)).toEqual([
      "../cli/delivery.ts",
      "/cli/delivery.ts",
    ]);
    expect(cliImportsOf(benign)).toEqual([]);
    expect(stringLiteralsContaining(benign, "/cli/")).toEqual([]);
  });
});
