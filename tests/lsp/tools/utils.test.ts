import { describe, expect, it } from "vitest";
import {
  capabilityNotSupported,
  documentationText,
  formatCompletionKind,
  formatDocumentHighlightKind,
  formatLocation,
  formatPosition,
  formatRange,
  formatSeverity,
  formatSymbolKind,
  formatUriRange,
  hasCapability,
  normalizeCompletionResponse,
  normalizeDocumentSymbolResult,
  normalizeLocations,
  responseArray,
  responseList,
} from "../../../src/lsp/tools/utils.ts";

describe("LSP tool helpers", () => {
  it("maps enum values to protocol names and preserves unknown fallbacks", () => {
    expect(formatSymbolKind(1)).toBe("File");
    expect(formatSymbolKind(13)).toBe("Variable");
    expect(formatSymbolKind(26)).toBe("TypeParameter");
    expect(formatSymbolKind(99)).toBe("SymbolKind(99)");
    expect(formatCompletionKind(1)).toBe("Text");
    expect(formatCompletionKind(25)).toBe("TypeParameter");
    expect(formatCompletionKind(99)).toBe("CompletionKind(99)");
    expect(formatDocumentHighlightKind(1)).toBe("Text");
    expect(formatDocumentHighlightKind(3)).toBe("Write");
    expect(formatDocumentHighlightKind(9)).toBe("Highlight(9)");
    expect(formatSeverity(2)).toBe("Warning");
    expect(formatSeverity(9)).toBe("Unknown(9)");
    expect(formatRange({
      start: { line: 1, character: 2 },
      end: { line: 3, character: 4 },
    })).toBe("L1:2-L3:4");
    expect(formatLocation({
      uri: "file:///x.ts",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    })).toBe("file:///x.ts L0:0-L0:1");
    expect(formatPosition({ line: 1, character: 2 })).toBe("L1:2");
    expect(formatUriRange("file:///x.ts", {
      start: { line: 1, character: 2 },
      end: { line: 3, character: 4 },
    })).toBe("file:///x.ts L1:2-L3:4");
    expect(documentationText("plain docs")).toBe("plain docs");
    expect(documentationText({ kind: "markdown", value: "**docs**" })).toBe("**docs**");
    expect(documentationText(undefined)).toBe("");
    expect(documentationText({ kind: "markdown", value: 42 } as never)).toBe("");
  });

  it("normalizes single-or-array and completion/symbol response shapes", () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const location = { uri: "file:///x.ts", range };
    expect(responseList(null)).toEqual([]);
    expect(responseList(undefined)).toEqual([]);
    expect(responseList(location)).toEqual([location]);
    expect(responseList([location])).toEqual([location]);
    expect(responseList([])).toEqual([]);
    expect(responseArray([])).toEqual([]);
    expect(responseArray(null)).toEqual([]);
    expect(responseArray({ not: "an array" })).toEqual([]);
    expect(responseArray([location])).toEqual([location]);

    const items = [{ label: "alpha" }];
    expect(normalizeCompletionResponse(items)).toEqual({ items, isIncomplete: false });
    expect(normalizeCompletionResponse({ items, isIncomplete: true })).toEqual({ items, isIncomplete: true });
    expect(normalizeCompletionResponse({})).toEqual({ items: [], isIncomplete: false });
    expect(normalizeCompletionResponse(null)).toEqual({ items: [], isIncomplete: false });
    expect(normalizeCompletionResponse([null, 5, { kind: 1 }, { label: "ok" }] as never)).toEqual({
      items: [{ label: "ok" }],
      isIncomplete: false,
    });
    expect(normalizeLocations([
      location,
      {
        targetUri: "file:///y.ts",
        targetRange: range,
        targetSelectionRange: range,
      },
    ])).toEqual([location, { uri: "file:///y.ts", range }]);

    const hierarchical = normalizeDocumentSymbolResult([{
      name: "target",
      kind: 12,
      range,
      selectionRange: range,
    }]);
    expect(hierarchical.hierarchical).toBe(true);
    if (hierarchical.hierarchical) expect(hierarchical.symbols[0]).toMatchObject({ name: "target" });

    const flat = normalizeDocumentSymbolResult([{
      name: "target",
      kind: 12,
      location,
    }]);
    expect(flat.hierarchical).toBe(false);
    if (!flat.hierarchical) expect(flat.symbols[0]).toMatchObject({ name: "target", location });
  });

  it("checks dotted capabilities and standardizes unsupported messages", () => {
    const caps = {
      renameProvider: { prepareProvider: true },
      hoverProvider: false,
      nested: { value: 1 },
    };
    expect(hasCapability(caps, "renameProvider.prepareProvider")).toBe(true);
    expect(hasCapability(caps, "renameProvider.other")).toBe(false);
    expect(hasCapability(caps, "hoverProvider")).toBe(false);
    expect(hasCapability(caps, "missing.path")).toBe(false);
    expect(hasCapability(caps, "nested.value.extra")).toBe(false);
    expect(hasCapability(null, "hoverProvider")).toBe(false);
    expect(capabilityNotSupported("hover")).toBe("This language server does not support hover.");
  });
});
