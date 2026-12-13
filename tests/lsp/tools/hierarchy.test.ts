import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspDocumentManager } from "../../../src/lsp/document-manager.ts";
import type { LspClientManager } from "../../../src/lsp/client-manager.ts";
import {
  createLspIncomingCallsTool,
  createLspOutgoingCallsTool,
  createLspPrepareCallHierarchyTool,
  createLspTypeHierarchySubtypesTool,
  createLspTypeHierarchySupertypesTool,
} from "../../../src/lsp/tools/hierarchy.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const toolContext: CanonicalToolContext = {
  sessionID: "lsp-hierarchy-test",
  messageID: "lsp-hierarchy-test",
  agent: "test",
  directory: "/tmp",
  worktree: "/tmp",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
};

const range = {
  start: { line: 1, character: 2 },
  end: { line: 1, character: 5 },
};

const item = {
  name: "target",
  kind: 12,
  uri: "file:///workspace/index.ts",
  range,
  selectionRange: range,
  detail: "detail",
};

function fixture(
  respond: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  caps: Record<string, unknown> = { callHierarchyProvider: true, typeHierarchyProvider: true },
) {
  const root = mkdtempSync(join(tmpdir(), "rolebox-lsp-hierarchy-"));
  roots.push(root);
  const filePath = join(root, "index.ts");
  writeFileSync(filePath, "function target() {}\n");
  const client = {
    directory: root,
    servers: new Map(),
    startServer: vi.fn(async () => {}),
    notify: vi.fn(),
    getServerCapabilities: vi.fn(() => caps),
    request: vi.fn(respond),
  } as unknown as LspClientManager;
  return { root, filePath, uri: pathToFileURL(filePath).href, client, docs: new LspDocumentManager() };
}

describe("call hierarchy tools", () => {
  it("prepares and formats call hierarchy items", async () => {
    const { filePath, uri, client, docs } = fixture(async (method) =>
      method === "textDocument/prepareCallHierarchy" ? [item] : null,
    );
    const result = await createLspPrepareCallHierarchyTool(client, docs).execute(
      { filePath, line: 0, character: 0 },
      toolContext,
    ) as string;
    expect(result).toContain("## Call Hierarchy — 1 item(s)");
    expect(result).toContain("- **target** (Function) — detail");
    expect(result).toContain(`${item.uri} L1:2-L1:5`);
    expect(client.request).toHaveBeenCalledWith(
      "textDocument/prepareCallHierarchy",
      { textDocument: { uri }, position: { line: 0, character: 0 } },
      "typescript",
    );
  });

  it("normalizes a single non-array prepare response", async () => {
    const { filePath, client, docs } = fixture(async (method) =>
      method === "textDocument/prepareCallHierarchy" ? item : null,
    );
    const result = await createLspPrepareCallHierarchyTool(client, docs).execute(
      { filePath, line: 0, character: 0 },
      toolContext,
    ) as string;
    expect(result).toContain("## Call Hierarchy — 1 item(s)");
    expect(result).toContain("- **target** (Function) — detail");
    expect(result).toContain(`${item.uri} L1:2-L1:5`);
  });

  it("formats incoming calls with call sites", async () => {
    const { client, docs } = fixture(async () => [{ from: item, fromRanges: [range] }]);
    const result = await createLspIncomingCallsTool(client, docs).execute(
      { item },
      toolContext,
    ) as string;
    expect(result).toContain("## Incoming Calls (1)");
    expect(result).toContain("### 1. **target** (Function) — detail");
    expect(result).toContain("  Call sites:");
    expect(result).toContain("    - L1:2-L1:5");
    expect(client.request).toHaveBeenCalledWith("callHierarchy/incomingCalls", { item });
  });

  it("formats outgoing calls and reports empty results", async () => {
    const populated = fixture(async () => [{ to: item, fromRanges: [range] }]);
    const result = await createLspOutgoingCallsTool(populated.client, populated.docs).execute(
      { item },
      toolContext,
    ) as string;
    expect(result).toContain("## Outgoing Calls (1)");
    expect(result).toContain("### 1. **target** (Function) — detail");
    expect(populated.client.request).toHaveBeenCalledWith("callHierarchy/outgoingCalls", { item });

    const populatedBad = fixture(async () => [{ from: item, fromRanges: [range] }]);
    const invalid = await createLspIncomingCallsTool(populatedBad.client, populatedBad.docs).execute(
      { item: { name: "missing-fields" } },
      toolContext,
    ) as string;
    expect(invalid).toContain("Invalid hierarchy item");
    expect(populatedBad.client.request).not.toHaveBeenCalled();

    const empty = fixture(async () => []);
    await expect(createLspIncomingCallsTool(empty.client, empty.docs).execute({ item }, toolContext))
      .resolves.toBe("No incoming calls found for this item.");
    await expect(createLspOutgoingCallsTool(empty.client, empty.docs).execute({ item }, toolContext))
      .resolves.toBe("No outgoing calls found for this item.");
  });
});

describe("type hierarchy tools", () => {
  it("queries and formats supertypes", async () => {
    const { filePath, uri, client, docs } = fixture(async (method) =>
      method === "textDocument/prepareTypeHierarchy" ? [item] : [item],
    );
    const result = await createLspTypeHierarchySupertypesTool(client, docs).execute(
      { filePath, line: 0, character: 0 },
      toolContext,
    ) as string;
    expect(result).toContain("## Supertypes (1)");
    expect(result).toContain("- **target** (Function) — detail");
    expect(client.request).toHaveBeenCalledWith(
      "typeHierarchy/supertypes",
      { item },
    );
    expect(client.request).toHaveBeenCalledWith(
      "textDocument/prepareTypeHierarchy",
      { textDocument: { uri }, position: { line: 0, character: 0 } },
      "typescript",
    );
  });

  it("normalizes a single non-array prepared type item", async () => {
    const { filePath, client, docs } = fixture(async (method) =>
      method === "textDocument/prepareTypeHierarchy" ? item : [item],
    );
    const result = await createLspTypeHierarchySubtypesTool(client, docs).execute(
      { filePath, line: 0, character: 0 },
      toolContext,
    ) as string;
    expect(result).toContain("## Subtypes (1)");
    expect(result).toContain("- **target** (Function) — detail");
    expect(client.request).toHaveBeenCalledWith("typeHierarchy/subtypes", { item });
  });

  it("reports empty subtypes and skips requests when prepare returns none", async () => {
    const { filePath, client, docs } = fixture(async (method) =>
      method === "textDocument/prepareTypeHierarchy" ? [item] : [],
    );
    await expect(createLspTypeHierarchySubtypesTool(client, docs).execute(
      { filePath, line: 0, character: 0 },
      toolContext,
    )).resolves.toBe("No subtypes found for this symbol.");

    const none = fixture(async () => null);
    await expect(createLspTypeHierarchySubtypesTool(none.client, none.docs).execute(
      { filePath: none.filePath, line: 0, character: 0 },
      toolContext,
    )).resolves.toBe("No type hierarchy found at the specified position.");
  });
});
