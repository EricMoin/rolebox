
import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import {
  forbiddenImports,
  hasImportResolvingTo,
  importReferences,
  parseSourceText,
  readSource,
} from "../helpers/ast-inspect.ts";

const SOURCE_PATH = resolve(import.meta.dirname, "../../src/platform/tool-assembly.ts");
const OPENCODE_SESSION_PATH = resolve(
  import.meta.dirname,
  "../../src/platform/adapters/opencode/session.ts",
);

const source = readSource(SOURCE_PATH);

function forbiddenSpecifiers(fixture: ReturnType<typeof parseSourceText>, predicate: (specifier: string) => boolean): string[] {
  return forbiddenImports(fixture, predicate).map((reference) => reference.specifier);
}

const importsOpencodePlugin = (specifier: string) => specifier.includes("@opencode-ai/plugin");
const importsPiCodingAgent = (specifier: string) =>
  specifier.includes("@earendil-works/pi-coding-agent");
const importsOpencodeSession = (specifier: string) => specifier.includes("opencode/session");

describe("import boundary for src/tool-assembly.ts", () => {
  it("inspects a non-empty static import list as the guard baseline", () => {
    expect(importReferences(source).length).toBeGreaterThan(0);
  });

  it("does not import from @opencode-ai/plugin", () => {
    expect(forbiddenImports(source, importsOpencodePlugin)).toEqual([]);
  });

  it("does not import from @earendil-works/pi-coding-agent", () => {
    expect(forbiddenImports(source, importsPiCodingAgent)).toEqual([]);
  });

  it("does not import from src/platform/adapters/opencode/session.ts", () => {
    expect(forbiddenImports(source, importsOpencodeSession)).toEqual([]);
    expect(hasImportResolvingTo(source, OPENCODE_SESSION_PATH)).toBe(false);
  });

  it("flags forbidden imports in fixtures through the AST and ignores comments and strings", () => {
    const violating = parseSourceText([
      'import plugin from "@opencode-ai/plugin";',
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
      'import { session } from "../adapters/opencode/session.ts";',
    ].join("\n"));
    expect(forbiddenSpecifiers(violating, importsOpencodePlugin)).toEqual([
      "@opencode-ai/plugin",
    ]);
    expect(forbiddenSpecifiers(violating, importsPiCodingAgent)).toEqual([
      "@earendil-works/pi-coding-agent",
    ]);
    expect(forbiddenSpecifiers(violating, importsOpencodeSession)).toEqual([
      "../adapters/opencode/session.ts",
    ]);

    const benign = parseSourceText([
      '// import plugin from "@opencode-ai/plugin";',
      '// import { session } from "../adapters/opencode/session.ts";',
      'const note = "@earendil-works/pi-coding-agent opencode/session";',
      'import { local } from "./local.ts";',
    ].join("\n"));
    expect(forbiddenSpecifiers(benign, importsOpencodePlugin)).toEqual([]);
    expect(forbiddenSpecifiers(benign, importsPiCodingAgent)).toEqual([]);
    expect(forbiddenSpecifiers(benign, importsOpencodeSession)).toEqual([]);
    expect(hasImportResolvingTo(benign, OPENCODE_SESSION_PATH)).toBe(false);
  });
});
