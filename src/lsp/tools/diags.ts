import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { Diagnostic } from "../types.ts";
import { renderMarkdownTable } from "../../utils/text-format.ts";
import { extractLanguageId, ensureSynced, fileUri, formatSeverity, lspToolError } from "./utils.ts";

export function createLspDiagnosticsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Get diagnostics (errors, warnings, hints) for a file or across all documents with cached diagnostics. " +
      "Optionally filter by severity level.",
    args: {
      filePath: z
        .string()
        .optional()
        .describe("Absolute path to the file (omit to aggregate across all documents with cached diagnostics)"),
      severity: z
        .enum(["error", "warning", "information", "hint", "all"])
        .optional()
        .default("all")
        .describe("Filter by minimum severity level"),
    },
    async execute(input) {
      try {
        if (input.filePath) {
          return await getFileDiagnostics(input.filePath, input.severity ?? "all", clientManager, docManager);
        }
        return getAllDiagnostics(input.severity ?? "all", clientManager);
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}

async function getFileDiagnostics(
  filePath: string,
  severity: string,
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
): Promise<string> {
  const languageId = extractLanguageId(filePath);
  await ensureSynced(filePath, docManager, clientManager, languageId);

  const uri = fileUri(filePath);
  const diags = await clientManager.readDiagnostics(uri, languageId);
  if (diags === undefined) return `Diagnostics are not available yet for \`${uri}\`. The server has not returned a result for the current document; this does not establish that the file is clean.`;

  return formatDiagnosticsTable(uri, diags, severity);
}

function getAllDiagnostics(
  severity: string,
  clientManager: LspClientManager,
): string {
  const all = clientManager.getAllDiagnostics();
  if (all.size === 0) {
    return "No diagnostics found.";
  }

  const sections: string[] = [];
  for (const [uri, diags] of all) {
    const filtered = filterBySeverity(diags, severity);
    // Aggregating skips documents whose only entries were filtered out instead
    // of emitting a no-op section per URI.
    if (filtered.length === 0) continue;
    sections.push(formatDiagnosticsRows(uri, filtered));
  }

  return sections.length === 0 ? "No diagnostics found." : sections.join("\n\n");
}

function formatDiagnosticsTable(uri: string, diags: Diagnostic[], severity: string): string {
  const filtered = filterBySeverity(diags, severity);
  if (filtered.length === 0) {
    return `No diagnostics found for \`${uri}\`.`;
  }
  return formatDiagnosticsRows(uri, filtered);
}

function formatDiagnosticsRows(uri: string, filtered: readonly Diagnostic[]): string {
  const rows = filtered.map((d) => [
    `\`${uri}\``,
    String(d.range.start.line),
    formatSeverity(d.severity ?? 0),
    d.message,
    d.source ?? "",
  ]);
  return [
    `## Diagnostics: \`${uri}\``,
    "",
    renderMarkdownTable(["File", "Line", "Severity", "Message", "Source"], rows),
  ].join("\n");
}

const SEVERITY_LEVELS: Record<string, number> = {
  error: 1,
  warning: 2,
  information: 3,
  hint: 4,
};

function filterBySeverity(diags: Diagnostic[], severity: string): Diagnostic[] {
  if (severity === "all") return diags;
  const minLevel = SEVERITY_LEVELS[severity];
  if (minLevel === undefined) return diags;
  // A diagnostic without a severity displays as Unknown(0); it only matches
  // the explicit "all" filter rather than leaking into a concrete level.
  return diags.filter((d) => d.severity !== undefined && d.severity <= minLevel);
}
