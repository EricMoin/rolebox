// ---------------------------------------------------------------------------
// LSP Code Action Tools — lsp_code_actions, lsp_execute_code_action
// ---------------------------------------------------------------------------

import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import {
  prepareLspDocument,
  lspToolError,
  errorDetail,
  capabilityNotSupported,
} from "./utils.ts";
import {
  collectApplicableWorkspaceTextEdits,
  resyncDocumentsAfterEdit,
  synchronizedEditBaseline,
  writeTextEdits,
  NO_FILES_WRITTEN,
  type WorkspaceTextEdit,
} from "./edits.ts";
import type { CodeAction, Command, Diagnostic } from "../types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize an LSP code-action response item. The protocol allows both a
 * literal CodeAction and a shorthand Command; commands are wrapped so the
 * execute path always sees an object command instead of reading `.command`
 * off a string.
 */
function normalizeActionItem(value: unknown): CodeAction | null {
  if (!isRecord(value) || typeof value.title !== "string") return null;
  if (typeof value.command === "string") {
    return {
      title: value.title,
      command: {
        title: value.title,
        command: value.command,
        ...(Array.isArray(value.arguments) ? { arguments: value.arguments } : {}),
      },
    };
  }
  const action: CodeAction = { title: value.title };
  if (typeof value.kind === "string") action.kind = value.kind;
  if (typeof value.isPreferred === "boolean") action.isPreferred = value.isPreferred;
  if (Array.isArray(value.diagnostics)) action.diagnostics = value.diagnostics as Diagnostic[];
  if (isRecord(value.edit)) action.edit = value.edit as unknown as CodeAction["edit"];
  if (isRecord(value.command) && typeof value.command.command === "string") {
    const command: Command = {
      title: typeof value.command.title === "string" ? value.command.title : value.title,
      command: value.command.command,
      ...(Array.isArray(value.command.arguments) ? { arguments: value.command.arguments } : {}),
    };
    action.command = command;
  }
  return action;
}

function normalizeActionResponse(result: unknown): CodeAction[] {
  if (!Array.isArray(result)) return [];
  return result
    .map(normalizeActionItem)
    .filter((action): action is CodeAction => action !== null);
}

/** Collect the file edits of a WorkspaceEdit, with authoritative baselines. */
function collectWorkspaceEdits(
  action: CodeAction,
  root: string,
  docManager: LspDocumentManager,
): WorkspaceTextEdit[] {
  const edit = action.edit;
  if (!edit) return [];
  const collected = collectApplicableWorkspaceTextEdits(edit, root, docManager);
  return collected.targets.map(target => {
    const baseline = synchronizedEditBaseline(target.uri, docManager);
    if (baseline === undefined) {
      throw new Error(
        `Refusing workspace edit for unsynchronized document ${target.uri}: no snapshot was synchronized with ` +
        "the language server, so the edit cannot be verified against the content it was computed from. " +
        NO_FILES_WRITTEN,
      );
    }
    return { filePath: target.filePath, edits: target.edits, baseline };
  });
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
  contextDiagnostics: readonly { range: unknown; severity?: number; message: string }[],
): Promise<CodeAction[]> {
  const result = await clientManager.request<unknown>(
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
  return normalizeActionResponse(result);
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
          capabilityNotSupported("code actions"),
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

        const actions = await requestCodeActions(
          clientManager,
          doc,
          input,
          rangeDiags,
        );

        if (actions.length === 0) {
          return "No code actions available for the specified range.";
        }

        let filteredActions = actions;
        if (input.kind) {
          filteredActions = filteredActions.filter((a) => a.kind?.startsWith(input.kind!));
          if (filteredActions.length === 0) {
            return `No code actions found matching kind filter: '${input.kind}'.`;
          }
        }

        const lines = filteredActions.map((a, i) => {
          const preferred = a.isPreferred ? " ★" : "";
          const kindStr = a.kind ? ` (${a.kind})` : "";
          return `${i + 1}. **${a.title}**${kindStr}${preferred}`;
        });

        return `## Code Actions (${filteredActions.length})\n\n${lines.join("\n")}`;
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
          capabilityNotSupported("code actions"),
        );
        if (typeof doc === "string") return doc;
        const diagnostics = await clientManager.readDiagnostics(doc.uri, doc.languageId) ?? [];
        const result = await requestCodeActions(clientManager, doc, input, diagnostics);
        if (result.length === 0) return "No code actions available for the specified range.";
        const action = result.find((candidate) => actionMatchesTitle(candidate, input.title));
        if (!action) return noActionFoundMessage(result, input.title);
        const applied = await applyActionWorkspaceEdit(action, clientManager, docManager);
        const changes = applied.changes;
        const command = await runActionCommand(action, doc.languageId, clientManager);
        if (command !== undefined) changes.push(command);
        // Original order: edit -> executeCommand -> best-effort doc sync.
        await resyncDocumentsAfterEdit(applied.files, docManager, clientManager);
        return formatActionSummary(action, changes);
      } catch (err) {
        return lspToolError(err, "executing code action");
      }
    },
  });
}
