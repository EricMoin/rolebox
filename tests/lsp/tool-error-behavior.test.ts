import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LspRequestTimeoutError } from "../../src/lsp/errors.ts";
import { createLspHoverTool } from "../../src/lsp/tools/hover.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "./fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP structured tool errors", () => {
  it("maps request timeouts without string matching callsite messages", async () => {
    const { root, client, docs } = fixture(async () => { throw new LspRequestTimeoutError("textDocument/hover", 30_000); }, {
      hoverProvider: true,
    });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n");
    const result = await createLspHoverTool(client, docs).execute({ filePath, line: 0, character: 0 }, toolContext) as string;
    expect(result).toBe(
      "Request timed out after 30000ms: textDocument/hover. The language server may be slow to respond.",
    );
  });

  it("returns the unsupported-file message directly", async () => {
    const { root, client, docs } = fixture(async () => null, {});
    const filePath = join(root, "index.xyz");
    writeFileSync(filePath, "x\n");
    const result = await createLspHoverTool(client, docs).execute({ filePath, line: 0, character: 0 }, toolContext) as string;
    expect(result).toBe("No language server configured for file type: .xyz");
  });
});
