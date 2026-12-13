import { vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspDocumentManager } from "../../../src/lsp/document-manager.ts";
import type { LspClientManager } from "../../../src/lsp/client-manager.ts";
import type { TextEdit } from "../../../src/lsp/types.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";

const roots: string[] = [];

export function cleanupToolBehaviorRoots(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function makeTempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

export function fixture(respond: (method: string, params: Record<string, unknown>) => Promise<unknown>, caps: Record<string, unknown> = {}) {
  const root = makeTempRoot("rolebox-lsp-write-");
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

export const toolContext: CanonicalToolContext = {
  sessionID: "lsp-test",
  messageID: "lsp-test",
  agent: "test",
  directory: "/tmp",
  worktree: "/tmp",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
};

export function edit(text: string): TextEdit {
  return { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: text };
}
