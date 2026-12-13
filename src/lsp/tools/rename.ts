import { readFileSync } from "node:fs";
import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { Range, WorkspaceEdit, TextEdit } from "../types.ts";
import { positionToOffset } from "../position.ts";
import {
  prepareLspDocument,
  lspToolError,
  checkCapability,
  capabilityNotSupported,
  formatRange,
} from "./utils.ts";
import {
  collectApplicableWorkspaceTextEdits,
  resolveWorkspaceEditPath,
  resyncDocumentsAfterEdit,
  synchronizedEditBaseline,
  writeTextEdits,
  NO_FILES_WRITTEN,
  type AppliedTextEdit,
  type CollectedTextEditTarget,
  type WorkspaceTextEdit,
} from "./edits.ts";

// ---------------------------------------------------------------------------
// Prepare Rename
// ---------------------------------------------------------------------------

export function createLspPrepareRenameTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Prepare to rename the symbol at the given position. " +
      "Returns the range of the symbol and its current text (placeholder). " +
      "If the server does not support prepareRename, rename may still work directly.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "renameProvider", capabilityNotSupported("rename"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;

        const hasPrepareSupport = checkCapability(languageId, clientManager, "renameProvider.prepareProvider");
        if (!hasPrepareSupport) {
          return "This language server does not support prepare rename. You can still try `lsp_rename` directly.";
        }

        const result = await clientManager.request<Range | { range: Range; placeholder: string } | { defaultBehavior: boolean } | null>(
          "textDocument/prepareRename",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
          },
          languageId,
        );

        if (!result) {
          return "No rename information available at this position. The cursor may not be on a valid symbol.";
        }
        if ("defaultBehavior" in result) {
          return "The server uses default rename preparation. Use `lsp_rename` with a `newName`.";
        }
        const range = "range" in result ? result.range : result;
        const content = readFileSync(input.filePath, "utf-8");
        const placeholder = "placeholder" in result ? result.placeholder
          : content.slice(positionToOffset(content, range.start), positionToOffset(content, range.end));

        const lines: string[] = [];
        lines.push("## Prepare Rename");
        lines.push("");
        lines.push(`**Range:** \`${formatRange(range)}\``);
        lines.push(`**Current name:** \`${placeholder}\``);
        lines.push("");
        lines.push("You can rename this symbol using `lsp_rename` with a `newName`.");

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Rename
// ---------------------------------------------------------------------------

export function createLspRenameTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Rename the symbol at the given position across the entire workspace, applying the returned " +
      "workspace edits to files inside the workspace. " +
      "Returns the files modified and the list of edited locations.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
      newName: z.string().min(1).describe("The new name for the symbol"),
    },
    async execute(input) {
      try {
        const filePath = resolveWorkspaceEditPath(clientManager.directory, input.filePath);
        const doc = await prepareLspDocument(
          filePath, docManager, clientManager, "renameProvider", capabilityNotSupported("rename"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;

        const edit = await clientManager.request<WorkspaceEdit | null>(
          "textDocument/rename",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
            newName: input.newName,
          },
          languageId,
        );

        if (!edit) {
          return "No rename edits returned. The symbol may not be renameable at this position.";
        }

        const collected = collectApplicableWorkspaceTextEdits(edit, clientManager.directory, docManager);
        const targets = collected.targets.filter(target => target.edits.length > 0);
        if (targets.length === 0) {
          return "No edits were generated by the rename operation.";
        }

        const files = prepareRenameFiles(targets, docManager);
        const applied = await writeTextEdits(
          clientManager.directory,
          files.map(file => ({ filePath: file.filePath, edits: file.edits, baseline: file.baseline })),
        );
        await resyncDocumentsAfterEdit(
          applied.filter(file => file.changed).map(file => file.filePath),
          docManager,
          clientManager,
        );
        return formatRenameResult(files, applied, input.newName);
      } catch (err) {
        return lspToolError(err, "renaming symbol");
      }
    },
  });
}

/**
 * Resolve each target's baseline: synchronized documents use the document
 * manager snapshot (the content the server computed edits against), while
 * workspace files the server edited without opening them fall back to their
 * current disk content. writeTextEdits re-verifies every baseline under path
 * locks before any byte is written.
 */
function prepareRenameFiles(
  targets: readonly CollectedTextEditTarget[],
  docManager: LspDocumentManager,
): WorkspaceTextEdit[] {
  return targets.map(target => {
    const snapshot = synchronizedEditBaseline(target.uri, docManager);
    if (snapshot !== undefined) {
      return { filePath: target.filePath, edits: target.edits, baseline: snapshot };
    }
    try {
      const baseline = readFileSync(target.filePath, "utf-8");
      return { filePath: target.filePath, edits: target.edits, baseline };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Refusing workspace edit for unreadable document ${target.uri}: ${detail}. ${NO_FILES_WRITTEN}`,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatRenameResult(
  files: readonly WorkspaceTextEdit[],
  applied: readonly AppliedTextEdit[],
  newName: string,
): string {
  const modified = files
    .map((file, index) => ({ file, applied: applied[index] }))
    .filter((entry): entry is { file: WorkspaceTextEdit; applied: AppliedTextEdit } =>
      entry.applied !== undefined && entry.applied.changed);
  const totalEdits = modified.reduce((sum, entry) => sum + entry.file.edits.length, 0);

  if (modified.length === 0) {
    return `Rename to \`${newName}\` produced no content changes.`;
  }

  const lines: string[] = [];
  lines.push(`## Rename to \`${newName}\``);
  lines.push("");
  lines.push(`**Files modified:** ${modified.length}`);
  lines.push("");

  for (const { file } of modified) {
    lines.push(`### \`${file.filePath}\` (${file.edits.length} changes)`);
    lines.push("");

    for (const te of file.edits) {
      const oldText = extractOldText(file.baseline, te);
      if (oldText) {
        lines.push(`- \`${formatRange(te.range)}\`: \`${oldText}\` → \`${te.newText}\``);
      } else {
        lines.push(`- \`${formatRange(te.range)}\`: → \`${te.newText}\``);
      }
    }
    lines.push("");
  }

  lines.push(`**Total:** ${totalEdits} edits across ${modified.length} files.`);
  return lines.join("\n");
}

function extractOldText(content: string, te: TextEdit): string | null {
  const start = positionToOffset(content, te.range.start);
  const end = positionToOffset(content, te.range.end);
  if (end <= start) return null;
  const oldText = content.slice(start, end);
  return oldText.length > 0 ? oldText.replace(/\r?\n/g, "\\n") : null;
}
