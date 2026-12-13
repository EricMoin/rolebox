import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createLspCodeLensTool,
  createLspDocumentColorsTool,
  createLspDocumentLinksTool,
  createLspInlayHintsTool,
} from "../../../src/lsp/tools/lens.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
  toolContext,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };

describe("LSP lens tools", () => {
  it("clamps and validates color channels", async () => {
    const { root, client, docs } = fixture(async () => [{
      range,
      color: { red: -0.5, green: Number.NaN, blue: 2, alpha: 0.5 },
    }], { colorProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n", "utf-8");
    const result = await createLspDocumentColorsTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("#0000ff80");
    expect(result).not.toContain("NaN");
    expect(result).not.toContain("#-");
  });

  it("rejects a partially supplied inlay-hint range", async () => {
    const { root, client, docs } = fixture(async () => [], { inlayHintProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n", "utf-8");
    const result = await createLspInlayHintsTool(client, docs).execute(
      { filePath, startLine: 0 },
      toolContext,
    ) as string;
    expect(result).toContain("Incomplete range");
    expect(client.request).not.toHaveBeenCalled();
  });

  it("renders markdown links and handles missing targets", async () => {
    const { root, client, docs } = fixture(async () => [
      { range, target: "https://example.com", tooltip: "Example" },
      { range },
    ], { documentLinkProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n", "utf-8");
    const result = await createLspDocumentLinksTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("[https://example.com](<https://example.com>)");
    expect(result).toContain("(no target)");
  });

  it("resolves code lenses that have no command when the server supports resolve", async () => {
    const lens = { range };
    const { root, client, docs } = fixture(async (method) => {
      if (method === "textDocument/codeLens") return [lens];
      if (method === "codeLens/resolve") {
        return { ...lens, command: { title: "Run", command: "run" } };
      }
      return null;
    }, { codeLensProvider: { resolveProvider: true } });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n", "utf-8");
    const result = await createLspCodeLensTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("**Run**");
    expect(result).toContain("`run`");
    expect(client.request).toHaveBeenCalledWith("codeLens/resolve", lens, "typescript");
  });
});
