import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { Location, DocumentHighlight } from "../types.ts";
import {
  prepareLspDocument,
  lspToolError,
  formatLocation,
  formatRange,
  formatDocumentHighlightKind,
  capabilityNotSupported,
  normalizeLocations,
} from "./utils.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatLocationList(locations: Location[], header: string): string {
  if (locations.length === 0) return "No results found.";

  const lines: string[] = [];
  lines.push(`## ${header}`);
  lines.push("");

  for (let i = 0; i < locations.length; i++) {
    const loc = locations[i];
    lines.push(`${i + 1}. \`${formatLocation(loc)}\``);
  }

  return lines.join("\n");
}

function extractContextSnippet(
  filePath: string,
  line: number,
  cache?: Map<string, string[] | null>,
): string {
  try {
    let lines = cache?.get(filePath);
    if (lines === undefined) {
      if (!existsSync(filePath)) {
        cache?.set(filePath, null);
        return "";
      }
      lines = readFileSync(filePath, "utf-8").split("\n");
      cache?.set(filePath, lines);
    }
    if (lines === null) return "";

    const start = Math.max(0, line - 2);
    const end = Math.min(lines.length, line + 3);

    const snippetLines: string[] = [];
    for (let i = start; i < end; i++) {
      const prefix = i === line ? ">" : " ";
      snippetLines.push(`${prefix} L${i}: ${lines[i]}`);
    }
    return snippetLines.join("\n");
  } catch {
    cache?.set(filePath, null);
    return "";
  }
}

/** Choose a backtick fence longer than any run in the snippet content. */
function fenceFor(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

// ---------------------------------------------------------------------------
// Generic navigation tool factory
// ---------------------------------------------------------------------------

function createNavigationTool(
  description: string,
  method: string,
  capabilityPath: string,
  resultLabel: string,
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description,
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, capabilityPath,
          capabilityNotSupported(
            method.replace("textDocument/", "").replace(/([A-Z])/g, " $1").toLowerCase().trim(),
          ),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<unknown>(method, {
          textDocument: { uri: doc.uri },
          position: { line: input.line, character: input.character },
        }, doc.languageId);

        const locations = normalizeLocations(result);
        return formatLocationList(locations, resultLabel);
      } catch (err) {
        return lspToolError(err);
      }

    },
  });
}

// ---------------------------------------------------------------------------
// 6 Navigation tools
// ---------------------------------------------------------------------------

export function createLspGotoDefinitionTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createNavigationTool(
    "Go to definition of the symbol at the given position. Returns the location(s) where the symbol is defined.",
    "textDocument/definition",
    "definitionProvider",
    "Definitions",
    clientManager,
    docManager,
  );
}

export function createLspGotoTypeDefinitionTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createNavigationTool(
    "Go to type definition of the symbol at the given position. Returns the location(s) of the type definition.",
    "textDocument/typeDefinition",
    "typeDefinitionProvider",
    "Type Definitions",
    clientManager,
    docManager,
  );
}

export function createLspGotoImplementationTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createNavigationTool(
    "Go to implementation(s) of the symbol at the given position.",
    "textDocument/implementation",
    "implementationProvider",
    "Implementations",
    clientManager,
    docManager,
  );
}

export function createLspGotoDeclarationTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createNavigationTool(
    "Go to declaration of the symbol at the given position.",
    "textDocument/declaration",
    "declarationProvider",
    "Declarations",
    clientManager,
    docManager,
  );
}

export function createLspFindReferencesTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Find all references to the symbol at the given position. Returns locations with surrounding context snippets.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
      includeDeclaration: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether to include the declaration in the results"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "referencesProvider",
          capabilityNotSupported("find references"),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<unknown>(
          "textDocument/references",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
            context: { includeDeclaration: input.includeDeclaration },
          },
          doc.languageId,
        );

        const locations = normalizeLocations(result);
        if (locations.length === 0) {
          return "No references found.";
        }

        const lines: string[] = [];
        lines.push(`## References (${locations.length})`);
        lines.push("");
        const fileCache = new Map<string, string[] | null>();

        for (let i = 0; i < locations.length; i++) {
          const ref = locations[i];
          lines.push(`### ${i + 1}. \`${formatLocation(ref)}\``);

          // Extract file path from URI for context snippet
          const refPath = ref.uri.startsWith("file:") ? fileURLToPath(ref.uri) : ref.uri;
          const snippet = extractContextSnippet(refPath, ref.range.start.line, fileCache);
          if (snippet) {
            const fence = fenceFor(snippet);
            lines.push("");
            lines.push(fence);
            lines.push(snippet);
            lines.push(fence);
          }
          lines.push("");
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err);
      }

    },
  });
}

export function createLspDocumentHighlightsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Highlight all occurrences of the symbol at the given position in the same document. " +
      "Returns ranges with their highlight kind (Text/Read/Write).",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "documentHighlightProvider",
          capabilityNotSupported("document highlights"),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<DocumentHighlight[]>(
          "textDocument/documentHighlight",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
          },
          doc.languageId,
        );

        if (!result || result.length === 0) {
          return "No highlights found.";
        }

        const lines: string[] = [];
        lines.push(`## Document Highlights (${result.length})`);
        lines.push("");

        for (let i = 0; i < result.length; i++) {
          const h = result[i];
          const kind = h.kind != null ? formatDocumentHighlightKind(h.kind) : "Text";
          lines.push(`${i + 1}. \`${formatRange(h.range)}\` — **${kind}**`);
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err);
      }

    },
  });
}
