// ---------------------------------------------------------------------------
// LSP Code Action Tools — lsp_code_actions, lsp_execute_code_action
// ---------------------------------------------------------------------------

import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import { prepareLspDocument, lspToolError, errorDetail, extractLanguageId } from "./utils.ts";
import { pathFromFileUri, writeTextEdits, type WorkspaceTextEdit } from "./edits.ts";
import { normalizeDocumentUri } from "../uri.ts";
import type { CodeAction, TextEdit } from "../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collect the file edits of a WorkspaceEdit, with authoritative baselines. */
function collectWorkspaceEdits(
  action: CodeAction,
  root: string,
  docManager: LspDocumentManager,
): WorkspaceTextEdit[] {
  const byPath = new Map<string, { edits: TextEdit[]; baseline: string }>();
  const add = (uri: unknown, edits: unknown): void => {
    if (typeof uri !== "string" || !Array.isArray(edits)) {
      throw new Error("Malformed WorkspaceEdit: text edit target must be a URI and an edits array");
    }
    const filePath = pathFromFileUri(root, uri);
    const baseline = docManager.getContent(normalizeDocumentUri(uri));
    if (baseline === undefined) {
      throw new Error(
        `Refusing workspace edit for unsynchronized document ${uri}: no snapshot was synchronized with ` +
        "the language server, so the edit cannot be verified against the content it was computed from. " +
        "No files were written.",
      );
    }
    const existing = byPath.get(filePath);
    if (existing) {
      existing.edits.push(...(edits as TextEdit[]));
    } else {
      byPath.set(filePath, { edits: [...(edits as TextEdit[])], baseline });
    }
  };

  const edit = action.edit;
  if (!edit) return [];
  // LSP: mere presence of documentChanges makes it authoritative; changes is
  // never merged in (and a malformed shape is refused, not ignored).
  if ("documentChanges" in edit) {
    if (!Array.isArray(edit.documentChanges)) {
      throw new Error("Malformed WorkspaceEdit: documentChanges must be an array");
    }
    for (const change of edit.documentChanges) {
      if (!isRecord(change)) throw new Error("Malformed WorkspaceEdit: documentChanges entry must be an object");
      if (change.kind === "create" || change.kind === "rename" || change.kind === "delete") {
        // File resource operations remain unsupported; only text edits apply.
        continue;
      }
      if (!isRecord(change.textDocument)) {
        throw new Error("Malformed WorkspaceEdit: documentChanges entry is not a textDocument edit or file operation");
      }
      add(change.textDocument.uri, change.edits);
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
  }
  return [...byPath.entries()].map(([filePath, value]) => ({
    filePath,
    edits: value.edits,
    baseline: value.baseline,
  }));
}

interface LspPositionInput {
  filePath: string;
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

interface PreparedActionDocument {
  languageId: string;
  uri: string;
}

async function requestCodeActions(
  clientManager: LspClientManager,
  doc: PreparedActionDocument,
  input: LspPositionInput,
  diagnostics: readonly { range: unknown; severity?: number; message: string }[],
  contextDiagnostics = diagnostics,
): Promise<CodeAction[] | null> {
  return clientManager.request<CodeAction[]>(
    "textDocument/codeAction",
    {
      textDocument: { uri: doc.uri },
      range: {
        start: { line: input.startLine, character: input.startChar },
        end: { line: input.endLine, character: input.endChar },
      },
      context: {
        diagnostics: contextDiagnostics.map((diagnostic) => ({
          range: diagnostic.range,
          severity: diagnostic.severity,
          message: diagnostic.message,
        })),
      },
    },
    doc.languageId,
  );
}

function actionMatchesTitle(action: CodeAction, title: string): boolean {
  return action.title.toLowerCase().includes(title.toLowerCase());
}

function noActionFoundMessage(actions: readonly CodeAction[], title: string): string {
  const titles = actions.map((action) => `  - "${action.title}"`).join("\n");
  return `No code action found matching title "${title}". Available actions:\n${titles}`;
}

interface AppliedActionEdits {
  changes: string[];
  files: string[];
}

async function applyActionWorkspaceEdit(
  action: CodeAction,
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
): Promise<AppliedActionEdits> {
  const changes: string[] = [];
  const editedFiles = collectWorkspaceEdits(action, clientManager.directory, docManager);
  if (editedFiles.length === 0) return { changes, files: [] };
  const applied = await writeTextEdits(clientManager.directory, editedFiles);
  for (const file of applied) {
    changes.push(`  - ${file.filePath}: ${file.editCount} edit(s) applied`);
  }
  return { changes, files: applied.map((file) => file.filePath) };
}

/** Best-effort document sync after the action's command has run. */
async function syncActionFiles(
  files: readonly string[],
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
): Promise<void> {
  for (const filePath of files) {
    try {
      const languageId = extractLanguageId(filePath);
      await docManager.sync(filePath, clientManager, languageId);
    } catch {
      // Best-effort sync after a write.
    }
  }
}

async function runActionCommand(
  action: CodeAction,
  languageId: string,
  clientManager: LspClientManager,
): Promise<string | undefined> {
  if (!action.command) return undefined;
  try {
    await clientManager.request(
      "workspace/executeCommand",
      {
        command: action.command.command,
        arguments: action.command.arguments ?? [],
      },
      languageId,
    );
    return `  - Command executed: ${action.command.command}`;
  } catch (err) {
    return `  - Command failed: ${action.command.command} — ${errorDetail(err)}`;
  }
}

function formatActionSummary(action: CodeAction, changes: readonly string[]): string {
  if (changes.length === 0) {
    return `Code action "${action.title}" executed but produced no changes.`;
  }
  return [
    `## Code Action: "${action.title}"`,
    `Kind: ${action.kind || "N/A"}`,
    "",
    "### Changes",
    ...changes,
  ].join("\n");
}

export function createLspCodeActionsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve available code actions (quick fixes, refactorings) for a given range in a file. " +
      "Optionally filter by action kind (e.g. 'quickfix', 'refactor', 'refactor.extract', 'source.organizeImports').",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      startLine: z
        .number()
        .int()
        .min(0)
        .describe("Start line (0-based) of the range"),
      startChar: z
        .number()
        .int()
        .min(0)
        .describe("Start character (0-based) of the range"),
      endLine: z
        .number()
        .int()
        .min(0)
        .describe("End line (0-based) of the range"),
      endChar: z
        .number()
        .int()
        .min(0)
        .describe("End character (0-based) of the range"),
      kind: z
        .string()
        .optional()
        .describe(
          "Optional filter — only return actions matching this kind prefix (e.g. 'quickfix', 'refactor')",
        ),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "codeActionProvider",
          "This language server does not support code actions.",
        );
        if (typeof doc === "string") return doc;

        const diagnostics = await clientManager.readDiagnostics(doc.uri, doc.languageId) ?? [];
        const rangeDiags = diagnostics.filter((d) => {
          const dStart = d.range.start;
          const dEnd = d.range.end;
          const endsBefore =
            dEnd.line < input.startLine ||
            (dEnd.line === input.startLine && dEnd.character <= input.startChar);
          const startsAfter =
            dStart.line > input.endLine ||
            (dStart.line === input.endLine && dStart.character >= input.endChar);
          return !endsBefore && !startsAfter;
        });

        const result = await clientManager.request<CodeAction[]>(
          "textDocument/codeAction",
          {
            textDocument: { uri: doc.uri },
            range: {
              start: { line: input.startLine, character: input.startChar },
              end: { line: input.endLine, character: input.endChar },
            },
            context: {
              diagnostics: rangeDiags.map((d) => ({
                range: d.range,
                severity: d.severity,
                message: d.message,
              })),
            },
          },
          doc.languageId,
        );

        if (!result || result.length === 0) {
          return "No code actions available for the specified range.";
        }

        let actions = result;
        if (input.kind) {
          actions = actions.filter((a) => a.kind?.startsWith(input.kind!));
          if (actions.length === 0) {
            return `No code actions found matching kind filter: '${input.kind}'.`;
          }
        }

        const lines = actions.map((a, i) => {
          const preferred = a.isPreferred ? " ★" : "";
          const kindStr = a.kind ? ` (${a.kind})` : "";
          return `${i + 1}. **${a.title}**${kindStr}${preferred}`;
        });

        return `## Code Actions (${actions.length})\n\n${lines.join("\n")}`;
      } catch (err) {
        return lspToolError(err, "retrieving code actions");
      }
    },
  });
}

export function createLspExecuteCodeActionTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Execute a code action by title for a given range. Applies workspace edits or executes commands. " +
      "Returns a summary of changes made to files.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      startLine: z
        .number()
        .int()
        .min(0)
        .describe("Start line (0-based) of the range"),
      startChar: z
        .number()
        .int()
        .min(0)
        .describe("Start character (0-based) of the range"),
      endLine: z
        .number()
        .int()
        .min(0)
        .describe("End line (0-based) of the range"),
      endChar: z
        .number()
        .int()
        .min(0)
        .describe("End character (0-based) of the range"),
      title: z
        .string()
        .describe("Title of the code action to execute (fuzzy match)"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "codeActionProvider",
          "This language server does not support code actions.",
        );
        if (typeof doc === "string") return doc;
        const diagnostics = await clientManager.readDiagnostics(doc.uri, doc.languageId) ?? [];
        const result = await requestCodeActions(clientManager, doc, input, diagnostics);
        if (!result || result.length === 0) return "No code actions available for the specified range.";
        const action = result.find((candidate) => actionMatchesTitle(candidate, input.title));
        if (!action) return noActionFoundMessage(result, input.title);
        const applied = await applyActionWorkspaceEdit(action, clientManager, docManager);
        const changes = applied.changes;
        const command = await runActionCommand(action, doc.languageId, clientManager);
        if (command !== undefined) changes.push(command);
        // Original order: edit -> executeCommand -> best-effort doc sync.
        await syncActionFiles(applied.files, clientManager, docManager);
        return formatActionSummary(action, changes);
      } catch (err) {
        return lspToolError(err, "executing code action");
      }
    },
  });
}
