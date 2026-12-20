
import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import {
  forbiddenImports,
  importReferences,
  parseSourceText,
  readSource,
} from "../helpers/ast-inspect.ts";

const SOURCE_PATH = resolve(import.meta.dirname, "../../src/platform/tool-assembly.ts");

const source = readSource(SOURCE_PATH);

function forbiddenSpecifiers(fixture: ReturnType<typeof parseSourceText>, predicate: (specifier: string) => boolean): string[] {
  return forbiddenImports(fixture, predicate).map((reference) => reference.specifier);
}

const importsOpencodePlugin = (specifier: string) => specifier.includes("@opencode/");
const importsPiCodingAgent = (specifier: string) =>
  specifier.includes("@earendil-works/pi-coding-agent");
const importsDeepseekHost = (specifier: string) => specifier.includes("@deepseek-ai/");

describe("import boundary for src/tool-assembly.ts", () => {
  it("inspects a non-empty static import list as the guard baseline", () => {
    expect(importReferences(source).length).toBeGreaterThan(0);
  });

  it("does not import from the current OpenCode host SDK", () => {
    expect(forbiddenImports(source, importsOpencodePlugin)).toEqual([]);
  });

  it("does not import from the current DSH host packages", () => {
    expect(forbiddenImports(source, importsDeepseekHost)).toEqual([]);
  });

  it("does not import from @earendil-works/pi-coding-agent", () => {
    expect(forbiddenImports(source, importsPiCodingAgent)).toEqual([]);
  });

  it("flags forbidden imports in fixtures through the AST and ignores comments and strings", () => {
    const violating = parseSourceText([
      'import plugin from "@opencode/plugin";',
      'import { Context } from "@deepseek-ai/dsh-agent";',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
    ].join("\n"));
    expect(forbiddenSpecifiers(violating, importsOpencodePlugin)).toEqual([
      "@opencode/plugin",
    ]);
    expect(forbiddenSpecifiers(violating, importsDeepseekHost)).toEqual([
      "@deepseek-ai/dsh-agent",
    ]);
    expect(forbiddenSpecifiers(violating, importsPiCodingAgent)).toEqual([
      "@earendil-works/pi-coding-agent",
    ]);

    const benign = parseSourceText([
      '// import plugin from "@opencode/plugin";',
      '// import { Context } from "@deepseek-ai/dsh-agent";',
      'const note = "@earendil-works/pi-coding-agent @opencode/plugin";',
      'import { local } from "./local.ts";',
    ].join("\n"));
    expect(forbiddenSpecifiers(benign, importsOpencodePlugin)).toEqual([]);
    expect(forbiddenSpecifiers(benign, importsDeepseekHost)).toEqual([]);
    expect(forbiddenSpecifiers(benign, importsPiCodingAgent)).toEqual([]);
  });
});
