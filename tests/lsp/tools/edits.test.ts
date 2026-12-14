import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyTextEdits,
  collectApplicableWorkspaceTextEdits,
  collectWorkspaceTextEdits,
  LspInvalidTextEditError,
  resyncDocumentsAfterEdit,
  synchronizedEditBaseline,
} from "../../../src/lsp/tools/edits.ts";
import type { LspClientManager } from "../../../src/lsp/client-manager.ts";
import type { LspDocumentManager } from "../../../src/lsp/document-manager.ts";
import type { TextEdit } from "../../../src/lsp/types.ts";
import { configureLogging, createMemorySink } from "../../../src/log/index.ts";
import { beginLogTest, endLogTest } from "../../helpers/log.ts";

function rangeEdit(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
  newText: string,
): TextEdit {
  return {
    range: {
      start: { line: startLine, character: startCharacter },
      end: { line: endLine, character: endCharacter },
    },
    newText,
  };
}

describe("applyTextEdits", () => {
  it("applies unsorted non-overlapping edits against original offsets", () => {
    const content = "const a = 1;\nconst b = 2;\n";
    const result = applyTextEdits(content, [
      rangeEdit(1, 6, 1, 7, "B"),
      rangeEdit(0, 6, 0, 7, "A"),
    ]);
    expect(result).toBe("const A = 1;\nconst B = 2;\n");
  });

  it("applies multiple edits on the same line using original positions", () => {
    const content = "abcdef";
    const result = applyTextEdits(content, [
      rangeEdit(0, 4, 0, 6, "XY"),
      rangeEdit(0, 0, 0, 2, "12"),
    ]);
    expect(result).toBe("12cdXY");
  });

  it("allows adjacent edits and preserves deterministic insertion order", () => {
    expect(applyTextEdits("abcdef", [
      rangeEdit(0, 3, 0, 6, "DEF"),
      rangeEdit(0, 0, 0, 3, "ABC"),
    ])).toBe("ABCDEF");
    expect(applyTextEdits("ab", [
      rangeEdit(0, 0, 0, 0, "X"),
      rangeEdit(0, 0, 0, 0, "Y"),
    ])).toBe("XYab");
  });

  it("inserts at the empty final line after a trailing newline", () => {
    expect(applyTextEdits("line\n", [rangeEdit(1, 0, 1, 0, "next\n")])).toBe("line\nnext\n");
  });

  it("rejects overlapping edits before producing content", () => {
    const content = "abcdef";
    expect(() => applyTextEdits(content, [
      rangeEdit(0, 0, 0, 4, "X"),
      rangeEdit(0, 2, 0, 5, "Y"),
    ])).toThrow(LspInvalidTextEditError);
    expect(() => applyTextEdits(content, [
      rangeEdit(0, 0, 0, 4, "X"),
      rangeEdit(0, 2, 0, 5, "Y"),
    ])).toThrow(/Overlapping LSP text edits/);
  });

  it("rejects reversed ranges", () => {
    expect(() => applyTextEdits("a\nb", [rangeEdit(1, 0, 0, 0, "X")]))
      .toThrow(LspInvalidTextEditError);
    expect(() => applyTextEdits("a\nb", [rangeEdit(1, 0, 0, 0, "X")]))
      .toThrow(/resolves after range end/);
  });
});

describe("collectWorkspaceTextEdits versions", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function workspace(): { root: string; uri: string } {
    const root = mkdtempSync(join(tmpdir(), "lsp-edits-target-"));
    roots.push(root);
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "ab\n");
    return { root, uri: pathToFileURL(filePath).href };
  }

  it("captures document versions from documentChanges", () => {
    const { root, uri } = workspace();
    const collected = collectWorkspaceTextEdits({
      documentChanges: [
        { textDocument: { uri, version: 3 }, edits: [rangeEdit(0, 0, 0, 1, "A")] },
        { textDocument: { uri, version: null }, edits: [rangeEdit(0, 1, 0, 2, "B")] },
      ],
    }, root);
    expect(collected.targets).toHaveLength(1);
    expect(collected.targets[0]!.versions).toEqual([3, null]);
    expect(collected.resourceOperations).toEqual([]);
  });

  it("refuses malformed textDocument.version values and reports resource operations", () => {
    const { root, uri } = workspace();
    expect(() => collectWorkspaceTextEdits({
      documentChanges: [{ textDocument: { uri, version: "newest" }, edits: [] }],
    }, root)).toThrow(/textDocument\.version/);

    const collected = collectWorkspaceTextEdits({
      documentChanges: [
        { kind: "create", uri: pathToFileURL(join(root, "new.ts")).href },
        { textDocument: { uri }, edits: [] },
      ],
    }, root);
    expect(collected.resourceOperations).toEqual(["create"]);
  });
});

describe("shared workspace edit helpers", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function workspace(): { root: string; uri: string } {
    const root = mkdtempSync(join(tmpdir(), "lsp-edits-helper-"));
    roots.push(root);
    const filePath = join(root, "index.ts");
    writeFileSync(filePath, "ab\n");
    return { root, uri: pathToFileURL(filePath).href };
  }

  it("validates resource operations and document versions before application", () => {
    const { root, uri } = workspace();
    const docManager = {
      getVersion: vi.fn(() => 2),
    } as unknown as LspDocumentManager;
    expect(collectApplicableWorkspaceTextEdits({
      documentChanges: [{ textDocument: { uri, version: 2 }, edits: [rangeEdit(0, 0, 0, 1, "A")] }],
    }, root, docManager).targets).toHaveLength(1);
    expect(collectApplicableWorkspaceTextEdits({
      changes: { [uri]: [rangeEdit(0, 0, 0, 1, "A")] },
    }, root, docManager).targets).toHaveLength(1);

    expect(() => collectApplicableWorkspaceTextEdits({
      documentChanges: [{ kind: "delete", uri }],
    }, root, docManager)).toThrow(/unsupported file resource operation/);
    expect(() => collectApplicableWorkspaceTextEdits({
      documentChanges: [{ textDocument: { uri, version: 3 }, edits: [] }],
    }, root, docManager)).toThrow(/document version 3/);
    expect(docManager.getVersion).toHaveBeenCalledWith(uri);
  });

  it("reads baselines from normalized document URIs", () => {
    const getContent = vi.fn(() => "snapshot");
    const docManager = { getContent } as unknown as LspDocumentManager;
    const canonical = pathToFileURL(join(tmpdir(), "lsp-edits-normalized", "index.ts")).href;
    const unnormalized = canonical.replace(/\/index\.ts$/, "/./index.ts");
    expect(synchronizedEditBaseline(unnormalized, docManager)).toBe("snapshot");
    expect(getContent).toHaveBeenCalledWith(canonical);
  });

  it("resyncs each file and logs per-file sync failures", async () => {
    const docManager = {
      sync: vi.fn(async (filePath: string) => {
        if (filePath.endsWith("bad.ts")) throw new Error("sync failed");
      }),
    } as unknown as LspDocumentManager;
    const client = {} as LspClientManager;
    const logState = beginLogTest();
    const sink = createMemorySink({ capacity: 8 });
    configureLogging({ sinks: [sink], level: "debug" });
    try {
      await resyncDocumentsAfterEdit(["a.ts", "bad.ts", "missing.xyz", "b.ts"], docManager, client);
      expect(docManager.sync).toHaveBeenCalledTimes(3);
      expect(docManager.sync).toHaveBeenNthCalledWith(1, "a.ts", client, "typescript");
      expect(docManager.sync).toHaveBeenNthCalledWith(2, "bad.ts", client, "typescript");
      expect(docManager.sync).toHaveBeenNthCalledWith(3, "b.ts", client, "typescript");
      const record = sink.records().find((item) =>
        item.channel === "lsp:edits" && item.level === "warn" && item.fields?.filePath === "bad.ts");
      expect(record).toBeDefined();
      expect(record?.fields?.error).toContain("sync failed");
    } finally {
      endLogTest(logState);
    }
  });
});
