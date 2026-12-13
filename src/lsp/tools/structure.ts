import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import { renderMarkdownTable } from "../../utils/text-format.ts";
import {
  prepareLspDocument,
  lspToolError,
  capabilityNotSupported,
  formatPosition,
  formatRange,
} from "./utils.ts";
import type { FoldingRange, SelectionRange, SemanticTokens } from "../types.ts";

export function createLspFoldingRangesTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve folding ranges for a document. " +
      "Returns ranges sorted by start line with collapsible section markers.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "foldingRangeProvider", capabilityNotSupported("folding ranges"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<FoldingRange[]>(
          "textDocument/foldingRange",
          { textDocument: { uri } },
          languageId,
        );

        if (!result || result.length === 0) {
          return "No folding ranges found.";
        }

        const sorted = [...result].sort((a, b) => a.startLine - b.startLine);

        const lines = [
          `## Folding Ranges (${sorted.length})`,
          "",
        ];
        for (let i = 0; i < sorted.length; i++) {
          const r = sorted[i];
          const kindStr = r.kind ? ` (${r.kind})` : "";
          const startChar =
            r.startCharacter !== undefined
              ? `:${r.startCharacter}`
              : "";
          const endChar =
            r.endCharacter !== undefined ? `:${r.endCharacter}` : "";
          lines.push(
            `${i + 1}. \`L${r.startLine}${startChar}-L${r.endLine}${endChar}\`${kindStr}`,
          );
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving folding ranges");
      }
    },
  });
}

function formatSelectionRangeTree(
  sr: SelectionRange,
  indent: number = 0,
): string {
  const prefix = "  ".repeat(indent);
  const r = sr.range;
  let result = `${prefix}- ${formatRange(r)}`;
  if (sr.parent) {
    result += `\n${formatSelectionRangeTree(sr.parent, indent + 1)}`;
  }
  return result;
}

export function createLspSelectionRangesTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve hierarchical selection ranges (parent scopes) for one or more positions. " +
      "Each position returns a nested chain from innermost to outermost scope.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      positions: z
        .array(
          z.object({
            line: z.number().int().min(0),
            character: z.number().int().min(0),
          }),
        )
        .min(1)
        .max(50)
        .describe("Array of positions (line, character) to get selection ranges for"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "selectionRangeProvider", capabilityNotSupported("selection ranges"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<(SelectionRange | null)[]>(
          "textDocument/selectionRange",
          {
            textDocument: { uri },
            positions: input.positions,
          },
          languageId,
        );

        if (!Array.isArray(result) || result.length === 0) {
          return "No selection ranges found.";
        }

        const lines = [`## Selection Ranges (${input.positions.length} position(s))`, ""];
        for (let i = 0; i < input.positions.length; i++) {
          const pos = input.positions[i]!;
          const sr = result[i];
          lines.push(`### Position ${i + 1}: ${formatPosition(pos)}`);
          if (sr) {
            const tree = formatSelectionRangeTree(sr);
            lines.push(tree);
          } else {
            lines.push("  (no selection range at this position)");
          }
          lines.push("");
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving selection ranges");
      }
    },
  });
}

function decodeTokenModifiers(
  mask: number,
  modifierLegend: string[],
): string[] {
  const modifiers: string[] = [];
  const unsigned = Number.isFinite(mask) ? mask >>> 0 : 0;
  // Semantic token modifier masks are uint32: bits beyond the first 32 legend
  // entries cannot be represented and must not wrap around.
  const count = Math.min(modifierLegend.length, 32);
  for (let i = 0; i < count; i++) {
    if (((unsigned >>> i) & 1) === 1) {
      modifiers.push(modifierLegend[i]!);
    }
  }
  return modifiers;
}

export function createLspSemanticTokensTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve semantic tokens for a document. " +
      "Decodes the delta-encoded integer array into a human-readable table of tokens with type and modifiers.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "semanticTokensProvider",
          capabilityNotSupported("semantic tokens"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const legend = clientManager.getServerCapabilities(languageId)?.semanticTokensProvider?.legend;
        if (!legend) {
          return "Semantic tokens legend not available from server capabilities.";
        }

        const tokenTypes: string[] = legend.tokenTypes ?? [];
        const tokenModifiers: string[] = legend.tokenModifiers ?? [];

        const uri = doc.uri;

        const result = await clientManager.request<SemanticTokens>(
          "textDocument/semanticTokens/full",
          { textDocument: { uri } },
          languageId,
        );

        if (!result || !Array.isArray(result.data) || result.data.length === 0) {
          return "No semantic tokens found.";
        }

        const data = result.data;
        const tokens: Array<{
          line: number;
          char: number;
          length: number;
          type: string;
          modifiers: string;
        }> = [];

        let currentLine = 0;
        let currentChar = 0;
        const tokenCount = Math.floor(data.length / 5);
        for (let tokenIndex = 0; tokenIndex < tokenCount; tokenIndex++) {
          const base = tokenIndex * 5;
          const tuple = data.slice(base, base + 5);
          // A malformed trailing tuple is truncated rather than producing rows
          // with undefined cells.
          if (tuple.length !== 5 || !tuple.every((value) =>
            typeof value === "number" && Number.isInteger(value) && value >= 0)) {
            break;
          }
          const [deltaLine, deltaStartChar, length, tokenTypeIdx, modifierMask] = tuple as [number, number, number, number, number];
          currentLine += deltaLine;
          if (deltaLine === 0) {
            currentChar += deltaStartChar;
          } else {
            currentChar = deltaStartChar;
          }

          const typeName = tokenTypes[tokenTypeIdx] ?? `type${tokenTypeIdx}`;
          const mods = decodeTokenModifiers(modifierMask, tokenModifiers);
          const modStr = mods.length > 0 ? mods.join(", ") : "none";

          tokens.push({
            line: currentLine,
            char: currentChar,
            length,
            type: typeName,
            modifiers: modStr,
          });
        }

        if (tokens.length === 0) {
          return "No semantic tokens found.";
        }

        // Show first 500 tokens to avoid overflow
        const displayTokens = tokens.slice(0, 500);
        const table = renderMarkdownTable(
          ["Line", "Char", "Length", "Type", "Modifiers"],
          displayTokens.map((t) => [
            String(t.line),
            String(t.char),
            String(t.length),
            t.type,
            t.modifiers,
          ]),
        );

        const lines = [`## Semantic Tokens (${tokens.length})`, "", table];
        if (tokens.length > 500) {
          lines.push(
            "",
            `*(${tokens.length - 500} more tokens not shown — use semantic tokens on a smaller scope)*`,
          );
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving semantic tokens");
      }
    },
  });
}
