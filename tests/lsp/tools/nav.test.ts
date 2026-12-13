import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createLspFindReferencesTool,
  createLspGotoDefinitionTool,
} from "../../../src/lsp/tools/nav.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } };

describe("LSP navigation tools", () => {
  it("normalizes LocationLink responses from definition providers", async () => {
    const { root, client, docs } = fixture(async () => ({
      targetUri: "file:///workspace/target.ts",
      targetRange: range,
      targetSelectionRange: range,
    }), { definitionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");

    const result = await createLspGotoDefinitionTool(client, docs).execute(
      { filePath, line: 0, character: 1 },
      toolContext,
    ) as string;
    expect(result).toContain("## Definitions");
    expect(result).toContain("file:///workspace/target.ts L0:1-L0:4");
    expect(result).not.toContain("undefined");
  });

  it("escapes reference snippets that contain code fences", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/references") return null;
      const uri = pathToFileURL(join(root, "index.ts")).href;
      const refRange = { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } };
      return [
        { uri, range: refRange },
        { uri, range: refRange },
      ];
    }, { referencesProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "first\n```inner fence```\nthird\n", "utf-8");

    const result = await createLspFindReferencesTool(client, docs).execute(
      { filePath, line: 1, character: 0, includeDeclaration: true },
      toolContext,
    ) as string;
    expect(result).toContain("## References (2)");
    expect(result).toContain("````");
    expect(result).toContain("> L1: ```inner fence```");
  });
});
