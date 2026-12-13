import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLspRenameTool } from "../../src/lsp/tools/rename.ts";
import {
  cleanupToolBehaviorRoots,
  edit,
  fixture,
  makeTempRoot,
  toolContext,
} from "./fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP rename tool", () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };

  it("applies rename edits from changes to workspace files", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/rename") return null;
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return { changes: { [uri]: [edit("NEW")] } };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "NEW",
    }, toolContext) as string;

    expect(result).toContain("## Rename to `NEW`");
    expect(result).toContain("**Files modified:** 1");
    expect(result).toContain("`old` → `NEW`");
    expect(readFileSync(filePath, "utf-8")).toBe("NEW\n");
    expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(docs.getContent(pathToFileURL(filePath).href)).toBe("NEW\n");
  });

  it("applies pure documentChanges across synchronized and unopened workspace files", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/rename") return null;
      const mainUri = pathToFileURL(join(root, "index.ts")).href;
      const otherUri = pathToFileURL(join(root, "other.ts")).href;
      return {
        documentChanges: [
          { textDocument: { uri: mainUri }, edits: [{ range, newText: "MAIN" }] },
          {
            textDocument: { uri: otherUri },
            edits: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "A" },
              { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }, newText: "B" },
            ],
          },
        ],
      };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const otherPath = join(root, "other.ts");
    writeFileSync(otherPath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "renamed",
    }, toolContext) as string;

    expect(result).toContain("## Rename to `renamed`");
    expect(result).toContain("**Files modified:** 2");
    expect(result).toContain("**Total:** 3 edits across 2 files.");
    expect(result).toContain("index.ts");
    expect(result).toContain("other.ts");
    expect(result).not.toContain("No edits were generated");
    expect(result).not.toContain("cannot be fully previewed");
    expect(readFileSync(filePath, "utf-8")).toBe("MAIN\n");
    expect(readFileSync(otherPath, "utf-8")).toBe("ABd\n");
  });

  it("previews old text spanning a multi-line edit range", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return {
        changes: {
          [uri]: [{
            range: { start: { line: 0, character: 0 }, end: { line: 1, character: 4 } },
            newText: "X",
          }],
        },
      };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\ntext\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "X",
    }, toolContext) as string;
    expect(result).toContain("old\\ntext");
    expect(readFileSync(filePath, "utf-8")).toBe("X\n");
  });

  it("refuses rename edits outside the workspace without writing any file", async () => {
    const outsideDir = makeTempRoot("rolebox-lsp-rename-outside-");
    const outside = join(outsideDir, "escape.ts");
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return {
        changes: {
          [uri]: [edit("NEW")],
          [pathToFileURL(outside).href]: [edit("PWNED")],
        },
      };
    }, { renameProvider: true });
    writeFileSync(outside, "safe\n");
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "NEW",
    }, toolContext) as string;

    expect(result).toContain("Refusing to edit a path outside the workspace");
    expect(readFileSync(outside, "utf-8")).toBe("safe\n");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("does not overwrite files that changed while rename edits were computed", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/rename") return null;
      writeFileSync(join(root, "index.ts"), "external\n");
      const mainUri = pathToFileURL(join(root, "index.ts")).href;
      const otherUri = pathToFileURL(join(root, "other.ts")).href;
      return {
        documentChanges: [
          { textDocument: { uri: mainUri }, edits: [edit("MAIN")] },
          { textDocument: { uri: otherUri }, edits: [edit("OTHER")] },
        ],
      };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const otherPath = join(root, "other.ts");
    writeFileSync(otherPath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "renamed",
    }, toolContext) as string;

    expect(result).toContain("Workspace changed while the language server computed edits");
    expect(readFileSync(filePath, "utf-8")).toBe("external\n");
    expect(readFileSync(otherPath, "utf-8")).toBe("old\n");
  });

  it("refuses file resource operations without applying any text edits", async () => {
    const { root, client, docs } = fixture(async () => {
      const mainUri = pathToFileURL(join(root, "index.ts")).href;
      const nextUri = pathToFileURL(join(root, "next.ts")).href;
      return {
        documentChanges: [
          { textDocument: { uri: mainUri }, edits: [edit("NEW")] },
          { kind: "rename", oldUri: mainUri, newUri: nextUri },
        ],
      };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "renamed",
    }, toolContext) as string;

    expect(result).toContain("unsupported file resource operation");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
    expect(readdirSync(root).sort()).toEqual(["index.ts"]);
  });

  it("refuses malformed documentChanges instead of falling back to changes", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return { documentChanges: null, changes: { [uri]: [edit("ALT")] } };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "renamed",
    }, toolContext) as string;

    expect(result).toContain("Malformed WorkspaceEdit");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses versioned rename edits computed for another document version", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return {
        documentChanges: [{ textDocument: { uri, version: 2 }, edits: [edit("NEW")] }],
      };
    }, { renameProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");

    const result = await createLspRenameTool(client, docs).execute({
      filePath, line: 0, character: 0, newName: "renamed",
    }, toolContext) as string;

    expect(result).toContain("document version 2");
    expect(result).toContain("No files were written");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });
});
