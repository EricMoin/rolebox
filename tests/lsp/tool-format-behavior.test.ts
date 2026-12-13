import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLspFormatDocumentTool, createLspFormatRangeTool } from "../../src/lsp/tools/format.ts";
import {
  cleanupToolBehaviorRoots,
  edit,
  fixture,
  makeTempRoot,
  toolContext,
} from "./fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP format tool", () => {
  it("formats inside the workspace atomically and leaves no temp files", async () => {
    const { root, client, docs } = fixture(
      async (method) => method === "textDocument/formatting" ? [edit("NEW")] : null,
      { documentFormattingProvider: true },
    );
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspFormatDocumentTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("## Format Complete");
    expect(readFileSync(filePath, "utf-8")).toBe("NEW\n");
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses to format a file outside the workspace", async () => {
    const { root, client, docs } = fixture(async () => [edit("NEW")], { documentFormattingProvider: true });
    const outsideDir = makeTempRoot("rolebox-lsp-outside-");
    const outside = join(outsideDir, "outside.ts");
    writeFileSync(outside, "old\n");
    const result = await createLspFormatDocumentTool(client, docs).execute({ filePath: outside }, toolContext) as string;
    expect(result).toContain("Refusing to edit a path outside the workspace");
    expect(readFileSync(outside, "utf-8")).toBe("old\n");
    expect(client.request).not.toHaveBeenCalled();
    void root;
  });

  it("refuses to overwrite a file that changed while formatting was computed", async () => {
    const { root, client, docs } = fixture(async () => {
      const filePath = join(root, "index.ts");
      writeFileSync(filePath, "external\n");
      return [edit("FORMATTED")];
    }, { documentFormattingProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspFormatDocumentTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("Workspace changed while the language server computed edits");
    expect(readFileSync(filePath, "utf-8")).toBe("external\n");
  });

  it("uses the document-manager snapshot as the format baseline", async () => {
    const { root, client, docs } = fixture(
      async () => [edit("FORMATTED")],
      { documentFormattingProvider: true },
    );
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    (client as unknown as { startServer: () => Promise<void> }).startServer = vi.fn(async () => {
      writeFileSync(filePath, "external\n");
    });
    const result = await createLspFormatDocumentTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("Workspace changed while the language server computed edits");
    expect(readFileSync(filePath, "utf-8")).toBe("external\n");
  });

  it("rejects a range whose start is after its end before contacting the server", async () => {
    const { root, client, docs } = fixture(async () => [], { documentRangeFormattingProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspFormatRangeTool(client, docs).execute({
      filePath, startLine: 2, startChar: 0, endLine: 1, endChar: 0,
    }, toolContext) as string;
    expect(result).toContain("Invalid range");
    expect(client.request).not.toHaveBeenCalled();
  });

  it("refuses to format a document when the server returns overlapping edits", async () => {
    const { root, client, docs } = fixture(async () => [{
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      newText: "A",
    }, {
      range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } },
      newText: "B",
    }], { documentFormattingProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspFormatDocumentTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toContain("Overlapping LSP text edits");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
});
