import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLspHoverTool,
  createLspSignatureHelpTool,
} from "../../../src/lsp/tools/hover.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP hover tools", () => {
  it("renders markdown hover content directly", async () => {
    const { root, client, docs } = fixture(async () => ({
      contents: { kind: "markdown", value: "**bold docs**" },
    }), { hoverProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");
    const result = await createLspHoverTool(client, docs).execute(
      { filePath, line: 0, character: 6 },
      toolContext,
    ) as string;
    expect(result).toContain("## Hover");
    expect(result).toContain("**bold docs**");
  });

  it("supports tuple parameter labels, per-signature activeParameter and keeps fences unformatted", async () => {
    const signature = "fn(alpha: string, beta: number)";
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/signatureHelp") return null;
      return {
        activeSignature: 0,
        activeParameter: 0,
        signatures: [
          {
            label: signature,
            activeParameter: 1,
            parameters: [
              { label: "alpha", documentation: "alpha docs" },
              { label: [18, 22] },
            ],
          },
        ],
      };
    }, { signatureHelpProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "fn();\n", "utf-8");

    const result = await createLspSignatureHelpTool(client, docs).execute(
      { filePath, line: 0, character: 3 },
      toolContext,
    ) as string;
    expect(result).toContain("```\nfn(alpha: string, beta: number)\n```");
    expect(result).not.toContain("**beta**");
    expect(result).toContain("▶ - `beta`");
    expect(result).toContain("- `alpha` — alpha docs");
  });
});
