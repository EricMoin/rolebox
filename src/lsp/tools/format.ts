import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import { prepareLspDocument, lspToolError, extractLanguageId } from "./utils.ts";
import { resolveWorkspaceEditPath, writeTextEdits } from "./edits.ts";
import type { TextEdit } from "../types.ts";

async function syncBestEffort(
  filePath: string,
  docManager: LspDocumentManager,
  clientManager: LspClientManager,
): Promise<void> {
  try {
    const languageId = extractLanguageId(filePath);
    await docManager.sync(filePath, clientManager, languageId);
  } catch {
    // Best-effort sync after write.
  }
}

export function createLspFormatDocumentTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Format an entire document using the language server. " +
      "Returns a summary of changes (lines changed) or the full formatted content.",
    args: {
      filePath: z.string().describe("Absolute path to the file to format"),
    },
    async execute(input) {
      try {
        const filePath = resolveWorkspaceEditPath(clientManager.directory, input.filePath);
        const doc = await prepareLspDocument(
          filePath, docManager, clientManager, "documentFormattingProvider",
          "This language server does not support document formatting.",
        );
        if (typeof doc === "string") return doc;

        const originalContent = docManager.getContent(doc.uri);
        if (originalContent === undefined) throw new Error("Formatted document is not synchronized");
        const edits = await clientManager.request<TextEdit[]>(
          "textDocument/formatting",
          {
            textDocument: { uri: doc.uri },
            options: { tabSize: 2, insertSpaces: true },
          },
          doc.languageId,
        );

        if (!edits || edits.length === 0) {
          return "No formatting changes needed — the document is already formatted.";
        }

        const [applied] = await writeTextEdits(clientManager.directory, [{
          filePath,
          edits,
          baseline: originalContent,
        }]);
        await syncBestEffort(filePath, docManager, clientManager);

        const origLines = applied.before.split("\n");
        const newLines = applied.after.split("\n");
        let changedLines = 0;
        const maxLen = Math.max(origLines.length, newLines.length);
        for (let i = 0; i < maxLen; i++) {
          if (origLines[i] !== newLines[i]) changedLines++;
        }

        return [
          "## Format Complete",
          "",
          `File: ${filePath}`,
          `Lines changed: ${changedLines}`,
          `Total edits: ${edits.length}`,
        ].join("\n");
      } catch (err) {
        return lspToolError(err, "formatting document");
      }
    },
  });
}

export function createLspFormatRangeTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Format a specific range within a document using the language server. " +
      "Returns the formatted range content.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      startLine: z
        .number()
        .int()
        .min(0)
        .describe("Start line (0-based) of the range to format"),
      startChar: z
        .number()
        .int()
        .min(0)
        .describe("Start character (0-based) of the range to format"),
      endLine: z
        .number()
        .int()
        .min(0)
        .describe("End line (0-based) of the range to format"),
      endChar: z
        .number()
        .int()
        .min(0)
        .describe("End character (0-based) of the range to format"),
    },
    async execute(input) {
      try {
        const filePath = resolveWorkspaceEditPath(clientManager.directory, input.filePath);
        const doc = await prepareLspDocument(
          filePath, docManager, clientManager, "documentRangeFormattingProvider",
          "This language server does not support range formatting, but supports full document formatting. Use lsp_format_document instead.",
        );
        if (typeof doc === "string") {
          if (!clientManager.getServerCapabilities(extractLanguageId(filePath))?.documentFormattingProvider) {
            return "This language server does not support formatting.";
          }
          return doc;
        }

        const originalContent = docManager.getContent(doc.uri);
        if (originalContent === undefined) throw new Error("Formatted document is not synchronized");
        const edits = await clientManager.request<TextEdit[]>(
          "textDocument/rangeFormatting",
          {
            textDocument: { uri: doc.uri },
            range: {
              start: { line: input.startLine, character: input.startChar },
              end: { line: input.endLine, character: input.endChar },
            },
            options: { tabSize: 2, insertSpaces: true },
          },
          doc.languageId,
        );

        if (!edits || edits.length === 0) {
          return "No formatting changes needed for the specified range.";
        }

        const [applied] = await writeTextEdits(clientManager.directory, [{
          filePath,
          edits,
          baseline: originalContent,
        }]);
        await syncBestEffort(filePath, docManager, clientManager);

        const newLines = applied.after.split("\n");
        const rangeLines = newLines.slice(input.startLine, input.endLine + 1);
        const rangeContent = rangeLines.join("\n");

        return [
          "## Range Format Complete",
          "",
          `File: ${filePath}`,
          `Range: L${input.startLine}:${input.startChar}-L${input.endLine}:${input.endChar}`,
          `Edits applied: ${edits.length}`,
          "",
          "### Formatted Range",
          "```",
          rangeContent,
          "```",
        ].join("\n");
      } catch (err) {
        return lspToolError(err, "formatting range");
      }
    },
  });
}
