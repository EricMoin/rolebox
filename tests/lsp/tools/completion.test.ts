import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLspCompletionTool } from "../../../src/lsp/tools/completion.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("lsp_completion", () => {
  it("filters malformed items, collapses detail newlines and escapes labels", async () => {
    const { root, client, docs } = fixture(async () => [
      null,
      42,
      { kind: 1 },
      {
        label: "normal",
        kind: 6,
        detail: "line one\nline two",
        documentation: { kind: "markdown", value: "**docs**" },
      },
      { label: "we`ird\nlabel", documentation: { broken: true } },
    ], { completionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");

    const result = await createLspCompletionTool(client, docs).execute(
      { filePath, line: 0, character: 6, maxItems: 20 },
      toolContext,
    ) as string;
    expect(result).toContain("## Completion Items (showing 2 of 2)");
    expect(result).toContain("line one line two");
    expect(result).toContain("**docs**");
    expect(result).not.toContain("undefined");
    expect(result).toContain("we`ird label");
    // The label contains a backtick, so it must use a longer inline code fence.
    expect(result).toContain("``");
  });

  it("explains incomplete completion lists", async () => {
    const { root, client, docs } = fixture(async () => ({
      isIncomplete: true,
      items: [{ label: "alpha" }],
    }), { completionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n", "utf-8");
    const result = await createLspCompletionTool(client, docs).execute(
      { filePath, line: 0, character: 6, maxItems: 20 },
      toolContext,
    ) as string;
    expect(result).toContain("showing 1 of 1+");
    expect(result).toContain("incomplete");
  });
});
