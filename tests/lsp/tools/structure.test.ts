import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLspSelectionRangesTool,
  createLspSemanticTokensTool,
} from "../../../src/lsp/tools/structure.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP structure tools", () => {
  it("validates semantic token arrays, caps modifiers at 32 bits and escapes legend text", async () => {
    const modifiers = Array.from({ length: 33 }, (_, index) =>
      index === 0 ? "m0" : index === 31 ? "m31" : index === 32 ? "bad" : `m${index}`);
    const { root, client, docs } = fixture(async () => ({
      // 2 valid tuples + a malformed trailing fragment.
      data: [
        0, 0, 1, 0, 2147483648,
        0, 3, 2, 1, 1,
        0, 1,
      ],
    }), {
      semanticTokensProvider: {
        legend: { tokenTypes: ["kw", "str|pipe"], tokenModifiers: modifiers },
      },
    });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");
    const result = await createLspSemanticTokensTool(client, docs).execute(
      { filePath },
      toolContext,
    ) as string;
    expect(result).toContain("## Semantic Tokens (2)");
    expect(result).toContain("m31");
    expect(result).toContain("m0");
    expect(result).toContain("str\\|pipe");
    expect(result).not.toContain("bad");
    expect(result).not.toContain("undefined");
  });

  it("drives selection ranges from the requested positions", async () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
    const { root, client, docs } = fixture(async () => [
      { range },
      null,
      { range },
    ], { selectionRangeProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "abc\n", "utf-8");
    const result = await createLspSelectionRangesTool(client, docs).execute({
      filePath,
      positions: [{ line: 0, character: 0 }, { line: 0, character: 1 }],
    }, toolContext) as string;
    expect(result).toContain("## Selection Ranges (2 position(s))");
    expect(result).toContain("### Position 1: L0:0");
    expect(result).toContain("### Position 2: L0:1");
    expect(result).not.toContain("### Position 3");
    expect(result).toContain("(no selection range at this position)");
  });
});
