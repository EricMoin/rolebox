import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLspDocumentSymbolsTool, createLspWorkspaceSymbolsTool } from "../../../src/lsp/tools/symbols.ts";
import { LspDocumentManager } from "../../../src/lsp/document-manager.ts";
import { LspRequestTimeoutError } from "../../../src/lsp/errors.ts";
import type { LspClientManager } from "../../../src/lsp/client-manager.ts";
import type { SymbolInformation } from "../../../src/lsp/types.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";
import {
  cleanupToolBehaviorRoots,
  fixture,
} from "../fixtures/tool-behavior-fixture.ts";

afterEach(cleanupToolBehaviorRoots);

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

const symbol: SymbolInformation = {
  name: "target",
  kind: 13,
  location: {
    uri: "file:///workspace/index.ts",
    range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } },
  },
};

function clientWithServers(
  languages: readonly string[],
  respond: (languageId: string) => Promise<unknown>,
): LspClientManager {
  return {
    getRunningServers: vi.fn(() => languages.map((languageId) => ({ languageId }))),
    getServerCapabilities: vi.fn(() => ({ workspaceSymbolProvider: true })),
    request: vi.fn((_method: string, _params: object, languageId: string) => respond(languageId)),
  } as unknown as LspClientManager;
}

async function executeSymbols(client: LspClientManager, query = "target"): Promise<string> {
  return await createLspWorkspaceSymbolsTool(client, new LspDocumentManager()).execute(
    { query },
    toolContext,
  ) as string;
}

describe("lsp_workspace_symbols", () => {
  it("aggregates results and reports per-server failures instead of swallowing them", async () => {
    const client = clientWithServers(["typescript", "rust"], async (languageId) => {
      if (languageId === "typescript") return [symbol];
      throw new LspRequestTimeoutError("workspace/symbol", 30_000);
    });

    const result = await executeSymbols(client);
    expect(result).toContain('## Workspace Symbols matching "target"');
    expect(result).toContain("### typescript (1 results)");
    expect(result).toContain("`target`");
    expect(result).toContain("### Server failures");
    expect(result).toContain("- rust: Request timed out after 30000ms: workspace/symbol");
  });

  it("returns an error with details when every supporting server fails", async () => {
    const client = clientWithServers(["typescript", "python"], async (languageId) => {
      throw new Error(`${languageId} crashed`);
    });

    const result = await executeSymbols(client);
    expect(result).toContain("Error searching workspace symbols: all 2 supporting server(s) failed.");
    expect(result).not.toContain("No workspace symbols found");
    expect(result).toContain("- typescript: typescript crashed");
    expect(result).toContain("- python: python crashed");
  });

  it("queries supporting servers concurrently", async () => {
    const resolvers = new Map<string, (value: unknown) => void>();
    const client = clientWithServers(["typescript", "rust"], (languageId) =>
      new Promise((resolve) => { resolvers.set(languageId, resolve); }));

    const pending = executeSymbols(client);
    await vi.waitFor(() => expect(client.request).toHaveBeenCalledTimes(2));
    resolvers.get("typescript")!([symbol]);
    resolvers.get("rust")!([]);

    const result = await pending;
    expect(result).toContain("### typescript (1 results)");
    expect(result).not.toContain("### Server failures");
  });

  it("reports a plain no-results message when every supporting server succeeds", async () => {
    const client = clientWithServers(["typescript"], async () => []);
    expect(await executeSymbols(client)).toBe("No workspace symbols found matching your query.");
  });
});

describe("lsp_document_symbols", () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } };

  it("formats hierarchical DocumentSymbol trees", async () => {
    const { root, client, docs } = fixture(async (method) => (
      method === "textDocument/documentSymbol"
        ? [{
            name: "Outer",
            kind: 5,
            range,
            selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
            children: [{
              name: "inner",
              kind: 6,
              range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
              selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 7 } },
            }],
          }]
        : null
    ), { documentSymbolProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "class Outer {}\n");
    const result = await createLspDocumentSymbolsTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toBe([
      "## Document Symbols",
      "",
      "- **Class** `Outer` — L0:0-L2:0",
      "  - **Method** `inner` — L1:2-L1:8",
    ].join("\n"));
  });

  it("formats flat SymbolInformation lists with container names", async () => {
    const { root, client, docs } = fixture(async (method) => (
      method === "textDocument/documentSymbol"
        ? [{
            name: "target",
            kind: 12,
            containerName: "module",
            location: {
              uri: "file:///workspace/index.ts",
              range: { start: { line: 3, character: 4 }, end: { line: 3, character: 10 } },
            },
          }]
        : null
    ), { documentSymbolProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const target = 1;\n");
    const result = await createLspDocumentSymbolsTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toBe([
      "## Document Symbols",
      "",
      "- **Function** `target` (in `module`) — `file:///workspace/index.ts L3:4-L3:10`",
    ].join("\n"));
  });

  it("returns no-symbols message for empty results", async () => {
    const { root, client, docs } = fixture(async () => [], { documentSymbolProvider: true });
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "const target = 1;\n");
    const result = await createLspDocumentSymbolsTool(client, docs).execute({ filePath }, toolContext) as string;
    expect(result).toBe("No symbols found in the document.");
  });
});
