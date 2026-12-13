import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { DocumentSymbol, SymbolInformation } from "../types.ts";
import {
  prepareLspDocument,
  lspToolError,
  errorDetail,
  formatSymbolKind,
  formatRange,
  formatUriRange,
  responseArray,
  normalizeDocumentSymbolResult,
  capabilityNotSupported,
} from "./utils.ts";

// ---------------------------------------------------------------------------
// Document Symbols
// ---------------------------------------------------------------------------

export function createLspDocumentSymbolsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "List all symbols defined in a document. Returns a hierarchical tree when the server supports it, " +
      "otherwise a flat list.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "documentSymbolProvider",
          capabilityNotSupported("document symbols"),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<unknown[]>(
          "textDocument/documentSymbol",
          {
            textDocument: { uri: doc.uri },
          },
          doc.languageId,
        );

        if (!result || result.length === 0) {
          return "No symbols found in the document.";
        }

        // DocumentSymbol[] carries "range"/"selectionRange"; SymbolInformation[] does not.
        const normalized = normalizeDocumentSymbolResult(result);
        if (normalized.hierarchical) {
          return formatDocumentSymbolTree(normalized.symbols, 0);
        }

        return formatSymbolInformationList(normalized.symbols);
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}

function formatDocumentSymbolTree(symbols: DocumentSymbol[], depth: number): string {
  const lines: string[] = [];
  if (depth === 0) {
    lines.push("## Document Symbols");
    lines.push("");
  }

  for (const sym of symbols) {
    const indent = "  ".repeat(depth);
    const kind = formatSymbolKind(sym.kind);
    lines.push(`${indent}- **${kind}** \`${sym.name}\` — ${formatRange(sym.range)}`);
    if (sym.children && sym.children.length > 0) {
      const childOutput = formatDocumentSymbolTree(sym.children, depth + 1);
      lines.push(childOutput);
    }
  }

  return lines.join("\n");
}

function formatSymbolContainer(containerName?: string): string {
  return containerName ? ` (in \`${containerName}\`)` : "";
}

function formatSymbolInformationList(symbols: SymbolInformation[]): string {
  const lines: string[] = [];
  lines.push("## Document Symbols");
  lines.push("");

  for (const sym of symbols) {
    const kind = formatSymbolKind(sym.kind);
    const container = formatSymbolContainer(sym.containerName);
    lines.push(`- **${kind}** \`${sym.name}\`${container} — \`${formatUriRange(sym.location.uri, sym.location.range)}\``);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Workspace Symbols
// ---------------------------------------------------------------------------

interface WorkspaceSymbolSuccess {
  readonly ok: true;
  readonly languageId: string;
  readonly symbols: SymbolInformation[];
}

interface WorkspaceSymbolFailure {
  readonly ok: false;
  readonly languageId: string;
  readonly detail: string;
}

type WorkspaceSymbolOutcome = WorkspaceSymbolSuccess | WorkspaceSymbolFailure;

function appendServerFailures(lines: string[], failures: readonly WorkspaceSymbolFailure[]): void {
  if (failures.length === 0) return;
  if (lines.length > 0) lines.push("");
  lines.push("### Server failures");
  for (const failure of failures) {
    lines.push(`- ${failure.languageId}: ${failure.detail}`);
  }
}

export function createLspWorkspaceSymbolsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Search for symbols across the entire workspace. Results are grouped by symbol kind.",
    args: {
      query: z.string().min(1).describe("Search query for symbol names"),
    },
    async execute(input) {
      try {
        // Workspace symbols don't need a specific language ID — query every running server that supports them
        const runningServers = clientManager.getRunningServers();
        if (runningServers.length === 0) {
          return "No language servers are currently running. Open a file first.";
        }

        // Check if any running server supports workspace symbols
        const supportingServers = runningServers.filter((srv) =>
          Boolean(clientManager.getServerCapabilities(srv.languageId)?.workspaceSymbolProvider));
        if (supportingServers.length === 0) {
          return capabilityNotSupported("workspace symbols");
        }

        // Aggregate results from every supporting server concurrently so one
        // slow server cannot multiply the request timeout. Failures are kept
        // per server and reported instead of being swallowed as "no results".
        const outcomes = await Promise.all(supportingServers.map(async (srv): Promise<WorkspaceSymbolOutcome> => {
          try {
            const result = await clientManager.request<SymbolInformation[]>(
              "workspace/symbol",
              { query: input.query },
              srv.languageId,
            );
            return { ok: true, languageId: srv.languageId, symbols: responseArray<SymbolInformation>(result) };
          } catch (error) {
            return { ok: false, languageId: srv.languageId, detail: errorDetail(error) };
          }
        }));

        const allSymbols = outcomes
          .filter((outcome): outcome is WorkspaceSymbolSuccess => outcome.ok && outcome.symbols.length > 0)
          .map((outcome) => ({ languageId: outcome.languageId, symbols: outcome.symbols }));
        const failures = outcomes.filter((outcome): outcome is WorkspaceSymbolFailure => !outcome.ok);

        if (allSymbols.length === 0 && failures.length === supportingServers.length) {
          const lines = [
            `Error searching workspace symbols: all ${failures.length} supporting server(s) failed.`,
          ];
          appendServerFailures(lines, failures);
          return lines.join("\n");
        }

        if (allSymbols.length === 0) {
          const lines = ["No workspace symbols found matching your query."];
          appendServerFailures(lines, failures);
          return lines.join("\n");
        }

        const lines: string[] = [];
        lines.push(`## Workspace Symbols matching "${input.query}"`);
        lines.push("");

        for (const { languageId, symbols } of allSymbols) {
          lines.push(`### ${languageId} (${symbols.length} results)`);
          lines.push("");

          // Group by kind
          const grouped = new Map<string, SymbolInformation[]>();
          for (const sym of symbols) {
            const kind = formatSymbolKind(sym.kind);
            const group = grouped.get(kind) ?? [];
            group.push(sym);
            grouped.set(kind, group);
          }

          for (const [kind, kindSymbols] of grouped) {
            lines.push(`**${kind}:**`);
            for (const sym of kindSymbols) {
              const container = formatSymbolContainer(sym.containerName);
              lines.push(`- \`${sym.name}\`${container} — \`${formatUriRange(sym.location.uri, sym.location.range)}\``);
            }
            lines.push("");
          }
        }

        appendServerFailures(lines, failures);
        return lines.join("\n");
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}
