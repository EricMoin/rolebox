import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspDocumentManager } from "../../src/lsp/document-manager.ts";
import type { LspClientManager } from "../../src/lsp/client-manager.ts";
import { createLspFormatDocumentTool } from "../../src/lsp/tools/format.ts";
import { createLspExecuteCodeActionTool } from "../../src/lsp/tools/code-actions.ts";
import { createLspHoverTool } from "../../src/lsp/tools/hover.ts";
import { LspRequestTimeoutError } from "../../src/lsp/errors.ts";
import type { TextEdit } from "../../src/lsp/types.ts";
import type { CanonicalToolContext } from "../../src/platform/types.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(respond: (method: string, params: Record<string, unknown>) => Promise<unknown>, caps: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "rolebox-lsp-write-"));
  roots.push(root);
  const client = {
    directory: root,
    servers: new Map(),
    startServer: vi.fn(async () => {}),
    notify: vi.fn(),
    getServerCapabilities: vi.fn(() => caps),
    readDiagnostics: vi.fn(async () => []),
    request: vi.fn(respond),
  } as unknown as LspClientManager;
  return { root, client, docs: new LspDocumentManager() };
}

const toolContext: CanonicalToolContext = {
  sessionID: "lsp-test",
  messageID: "lsp-test",
  agent: "test",
  directory: "/tmp",
  worktree: "/tmp",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
};

function edit(text: string): TextEdit {
  return { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: text };
}

describe("LSP writing tools", () => {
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
    const outsideDir = mkdtempSync(join(tmpdir(), "rolebox-lsp-outside-"));
    roots.push(outsideDir);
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
    const outsideDir = mkdtempSync(join(tmpdir(), "rolebox-lsp-outside-edit-"));
    roots.push(outsideDir);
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

  it.skipIf(process.platform === "win32")("refuses code-action edits that escape through a symlink", async () => {
    const { root, client, docs } = fixture(async () => {
      const linkUri = pathToFileURL(join(root, "link.ts")).href;
      return [{ title: "Linked", edit: { changes: { [linkUri]: [edit("PWNED")] } } }];
    }, { codeActionProvider: true });
    const outsideDir = mkdtempSync(join(tmpdir(), "rolebox-lsp-link-target-"));
    roots.push(outsideDir);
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

describe("LSP structured tool errors", () => {
  it("maps request timeouts without string matching callsite messages", async () => {
    const { root, client, docs } = fixture(async () => { throw new LspRequestTimeoutError("textDocument/hover", 30_000); }, {
      hoverProvider: true,
    });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const x = 1;\n");
    const result = await createLspHoverTool(client, docs).execute({ filePath, line: 0, character: 0 }, toolContext) as string;
    expect(result).toBe("Request timed out. The language server may be slow to respond.");
  });

  it("returns the unsupported-file message directly", async () => {
    const { root, client, docs } = fixture(async () => null, {});
    const filePath = join(root, "index.xyz");
    writeFileSync(filePath, "x\n");
    const result = await createLspHoverTool(client, docs).execute({ filePath, line: 0, character: 0 }, toolContext) as string;
    expect(result).toBe("No language server configured for file type: .xyz");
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
