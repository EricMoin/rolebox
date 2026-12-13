import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLspCodeActionsTool, createLspExecuteCodeActionTool } from "../../src/lsp/tools/code-actions.ts";
import {
  cleanupToolBehaviorRoots,
  edit,
  fixture,
  makeTempRoot,
  toolContext,
} from "./fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

describe("LSP code action response normalization", () => {
  it("executes a pure Command response item", async () => {
    const { root, client, docs } = fixture(async (method, params) => {
      if (method === "textDocument/codeAction") {
        return [{ title: "Run task", command: "runTask", arguments: ["arg1"] }];
      }
      if (method === "workspace/executeCommand") {
        void params;
        return null;
      }
      return null;
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Run task",
    }, toolContext) as string;
    expect(result).toContain("Command executed: runTask");
    expect(client.request).toHaveBeenCalledWith(
      "workspace/executeCommand",
      { command: "runTask", arguments: ["arg1"] },
      "typescript",
    );
  });

  it("skips malformed code action entries when listing and executing", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method === "textDocument/codeAction") {
        return [null, 42, { title: 7 }, { title: "Valid action", kind: "quickfix" }];
      }
      return null;
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const listed = await createLspCodeActionsTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3,
    }, toolContext) as string;
    expect(listed).toContain("## Code Actions (1)");
    expect(listed).toContain("Valid action");
    expect(listed).not.toContain("undefined");
  });
});

describe("LSP code action edits", () => {
  it("applies code-action documentChanges across workspace files", async () => {
    const { root, client, docs } = fixture(async (method, params) => {
      if (method !== "textDocument/codeAction") return null;
      const main = pathToFileURL(join(root, "index.ts")).href;
      const other = pathToFileURL(join(root, "other.ts")).href;
      void params;
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
      return [{
        title: "Rename both",
        kind: "quickfix",
        edit: {
          documentChanges: [
            { textDocument: { uri: main }, edits: [{ range, newText: "MAIN" }] },
            { textDocument: { uri: other }, edits: [{ range, newText: "OTHER" }] },
          ],
        },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const otherPath = join(root, "other.ts");
    writeFileSync(otherPath, "old\n");
    await docs.sync(otherPath, client, "typescript");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Rename both",
    }, toolContext) as string;
    expect(result).toContain("## Code Action:");
    expect(readFileSync(filePath, "utf-8")).toBe("MAIN\n");
    expect(readFileSync(join(root, "other.ts"), "utf-8")).toBe("OTHER\n");
  });

  it("ignores changes when documentChanges is present", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{
        title: "Precedence",
        edit: {
          documentChanges: [{ textDocument: { uri }, edits: [edit("MAIN")] }],
          changes: { [uri]: [edit("ALT")] },
        },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Precedence",
    }, toolContext) as string;
    expect(result).toContain("1 edit(s) applied");
    expect(readFileSync(filePath, "utf-8")).toBe("MAIN\n");
  });

  it("refuses edits to a target without a synchronized snapshot", async () => {
    const { root, client, docs } = fixture(async (method) => {
      if (method !== "textDocument/codeAction") return null;
      const other = join(root, "other.ts");
      writeFileSync(other, "externally CHANGED\n");
      return [{ title: "Stale target", edit: { changes: { [pathToFileURL(other).href]: [edit("NEW")] } } }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    writeFileSync(join(root, "other.ts"), "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Stale target",
    }, toolContext) as string;
    expect(result).toContain("unsynchronized document");
    expect(readFileSync(join(root, "other.ts"), "utf-8")).toBe("externally CHANGED\n");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses malformed documentChanges without falling back to changes", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{ title: "Malformed", edit: { documentChanges: null, changes: { [uri]: [edit("ALT")] } } }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Malformed",
    }, toolContext) as string;
    expect(result).toContain("Malformed WorkspaceEdit");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses a malformed documentChanges entry without partial application", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{
        title: "Partly malformed",
        edit: {
          documentChanges: [
            { textDocument: { uri }, edits: [edit("NEW")] },
            { textDocument: { uri }, edits: "not-an-array" },
          ],
        },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Partly malformed",
    }, toolContext) as string;
    expect(result).toContain("Malformed WorkspaceEdit");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses code-action edits targeting outside the workspace", async () => {
    const outsideDir = makeTempRoot("rolebox-lsp-outside-edit-");
    const outside = join(outsideDir, "escape.ts");
    const { root, client, docs } = fixture(async () => [{
      title: "Unsafe", edit: { changes: { [pathToFileURL(outside).href]: [edit("PWNED")] } },
    }], { codeActionProvider: true });
    writeFileSync(outside, "safe\n");
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Unsafe",
    }, toolContext) as string;
    expect(result).toContain("Refusing");
    expect(readFileSync(outside, "utf-8")).toBe("safe\n");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses code-action edits with a non-file scheme", async () => {
    const { root, client, docs } = fixture(async () => [{
      title: "Unsafe", edit: { changes: { "untitled:unsafe.ts": [edit("PWNED")] } },
    }], { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Unsafe",
    }, toolContext) as string;
    expect(result).toContain("Refusing");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("refuses code actions with file resource operations without partial writes", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      const next = pathToFileURL(join(root, "next.ts")).href;
      return [{
        title: "Rename file",
        edit: {
          documentChanges: [
            { textDocument: { uri }, edits: [edit("NEW")] },
            { kind: "rename", oldUri: uri, newUri: next },
          ],
        },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Rename file",
    }, toolContext) as string;
    expect(result).toContain("unsupported file resource operation");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
    expect(existsSync(join(root, "next.ts"))).toBe(false);
  });

  it("refuses versioned code-action edits computed for another document version", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{
        title: "Stale version",
        edit: { documentChanges: [{ textDocument: { uri, version: 2 }, edits: [edit("NEW")] }] },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Stale version",
    }, toolContext) as string;
    expect(result).toContain("document version 2");
    expect(result).toContain("at version 1");
    expect(result).toContain("No files were written");
    expect(readFileSync(filePath, "utf-8")).toBe("old\n");
  });

  it("applies versioned code-action edits matching the synchronized version", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{
        title: "Current version",
        edit: { documentChanges: [{ textDocument: { uri, version: 1 }, edits: [edit("NEW")] }] },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Current version",
    }, toolContext) as string;
    expect(result).toContain("1 edit(s) applied");
    expect(readFileSync(filePath, "utf-8")).toBe("NEW\n");
  });

  it("applies unversioned (null) code-action edits", async () => {
    const { root, client, docs } = fixture(async () => {
      const uri = pathToFileURL(join(root, "index.ts")).href;
      return [{
        title: "Unversioned",
        edit: { documentChanges: [{ textDocument: { uri, version: null }, edits: [edit("NEW")] }] },
      }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Unversioned",
    }, toolContext) as string;
    expect(result).toContain("1 edit(s) applied");
    expect(readFileSync(filePath, "utf-8")).toBe("NEW\n");
  });

  it.skipIf(process.platform === "win32")("refuses code-action edits that escape through a symlink", async () => {
    const { root, client, docs } = fixture(async () => {
      const linkUri = pathToFileURL(join(root, "link.ts")).href;
      return [{ title: "Linked", edit: { changes: { [linkUri]: [edit("PWNED")] } } }];
    }, { codeActionProvider: true });
    const outsideDir = makeTempRoot("rolebox-lsp-link-target-");
    const outside = join(outsideDir, "target.ts");
    writeFileSync(outside, "safe\n");
    symlinkSync(outside, join(root, "link.ts"));
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Linked",
    }, toolContext) as string;
    expect(result).toContain("Refusing");
    expect(readFileSync(outside, "utf-8")).toBe("safe\n");
  });
});

describe("LSP code action execution branches", () => {
  it("lists available titles when no action matches", async () => {
    const { root, client, docs } = fixture(async () => [
      { title: "Fix all", kind: "quickfix" },
      { title: "Refactor names" },
    ], { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "missing",
    }, toolContext) as string;
    expect(result).toContain('No code action found matching title "missing"');
    expect(result).toContain('"Fix all"');
    expect(result).toContain('"Refactor names"');
  });

  it("matches titles case-insensitively and reports command success and failure", async () => {
    let fail = false;
    const { root, client, docs } = fixture(async (method) => {
      if (method === "workspace/executeCommand") {
        if (fail) throw new Error("command rejected");
        return null;
      }
      return [{ title: "Run Fixer", command: { command: "fixer", arguments: [1] } }];
    }, { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const input = { filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "run fixer" };
    const ok = await createLspExecuteCodeActionTool(client, docs).execute(input, toolContext) as string;
    expect(ok).toContain("Command executed: fixer");
    expect(ok).toContain('Kind: N/A');
    fail = true;
    const failed = await createLspExecuteCodeActionTool(client, docs).execute(input, toolContext) as string;
    expect(failed).toContain("Command failed: fixer — command rejected");
  });

  it("reports no actions and actions with no changes", async () => {
    const { root, client, docs } = fixture(async (method) => (
      method === "textDocument/codeAction" ? [{ title: "Noop" }] : null
    ), { codeActionProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    const noop = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Noop",
    }, toolContext) as string;
    expect(noop).toContain("produced no changes");
    const empty = fixture(async () => [], { codeActionProvider: true });
    const emptyFile = join(empty.root, "index.ts");
    writeFileSync(emptyFile, "old\n");
    const none = await createLspExecuteCodeActionTool(empty.client, empty.docs).execute({
      filePath: emptyFile, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "x",
    }, toolContext) as string;
    expect(none).toBe("No code actions available for the specified range.");
  });
});

describe("LSP code action ordering", () => {
  it("runs executeCommand before resyncing edited documents", async () => {
    const events: string[] = [];
    const { root, client, docs } = fixture(async (method) => {
      if (method === "workspace/executeCommand") {
        events.push("command");
        return null;
      }
      if (method === "textDocument/codeAction") {
        const uri = pathToFileURL(join(root, "index.ts")).href;
        return [{ title: "Both", edit: { changes: { [uri]: [edit("NEW")] } }, command: { command: "fix" } }];
      }
      return null;
    }, { codeActionProvider: true });
    (client as unknown as { notify: (method: string) => void }).notify = (method: string) => {
      events.push(method);
    };
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "old\n");
    events.length = 0;
    const result = await createLspExecuteCodeActionTool(client, docs).execute({
      filePath, startLine: 0, startChar: 0, endLine: 0, endChar: 3, title: "Both",
    }, toolContext) as string;
    expect(result).toContain("Command executed: fix");
    expect(events.indexOf("command")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("command")).toBeLessThan(events.indexOf("textDocument/didChange"));
  });
});
