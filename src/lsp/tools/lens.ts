import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import {
  prepareLspDocument,
  lspToolError,
  capabilityNotSupported,
  checkCapability,
  formatPosition,
  formatRange,
} from "./utils.ts";
import type {
  CodeLens,
  InlayHint,
  DocumentLink,
  ColorInformation,
  Color,
  Range,
} from "../types.ts";

function clampChannel(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 255);
}

function colorToHex(color: Color): string {
  const toHex = (value: number): string => clampChannel(value).toString(16).padStart(2, "0");
  const alpha = clampChannel(color.alpha);
  const rgb = `${toHex(color.red)}${toHex(color.green)}${toHex(color.blue)}`;
  return alpha === 255 ? `#${rgb}` : `#${rgb}${toHex(color.alpha)}`;
}

export function createLspCodeLensTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve code lenses (run/test/debug actions above functions, references, etc.) for a document.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "codeLensProvider", capabilityNotSupported("code lenses"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<CodeLens[]>(
          "textDocument/codeLens",
          { textDocument: { uri } },
          languageId,
        );

        if (!result || result.length === 0) {
          return "No code lenses found.";
        }

        const canResolve = checkCapability(languageId, clientManager, "codeLensProvider.resolveProvider");
        const lines = [`## Code Lenses (${result.length})`, ""];
        for (let i = 0; i < result.length; i++) {
          let lens = result[i];
          if (!lens.command && canResolve) {
            try {
              const resolved = await clientManager.request<CodeLens | null>(
                "codeLens/resolve",
                lens,
                languageId,
              );
              if (resolved && typeof resolved === "object") lens = resolved;
            } catch {
              // Best-effort resolution; keep the unresolved lens description.
            }
          }
          const rangeStr = formatRange(lens.range);
          const cmdTitle = lens.command?.title ?? "(no command)";
          const cmdName = lens.command?.command
            ? ` \`${lens.command.command}\``
            : "";
          lines.push(`${i + 1}. **${cmdTitle}**${cmdName}`);
          lines.push(`   Range: ${rangeStr}`);
          lines.push("");
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving code lenses");
      }
    },
  });
}

export function createLspInlayHintsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve inlay hints (type hints, parameter name hints) for a document. " +
      "Optionally restrict to a specific range.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      startLine: z.number().int().min(0).optional().describe("Start line (0-based) for range restriction"),
      startChar: z.number().int().min(0).optional().describe("Start character (0-based) for range restriction"),
      endLine: z.number().int().min(0).optional().describe("End line (0-based) for range restriction"),
      endChar: z.number().int().min(0).optional().describe("End character (0-based) for range restriction"),
    },
    async execute(input) {
      try {
        const rangeValues = [input.startLine, input.startChar, input.endLine, input.endChar];
        const supplied = rangeValues.filter((value) => value !== undefined).length;
        if (supplied > 0 && supplied < 4) {
          return "Incomplete range: provide all four of startLine, startChar, endLine, endChar, or omit all of them.";
        }
        if (supplied === 4 &&
          (input.startLine! > input.endLine! ||
            (input.startLine === input.endLine && input.startChar! > input.endChar!))) {
          return "Invalid range: start position must not be after end position.";
        }
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "inlayHintProvider", capabilityNotSupported("inlay hints"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const params: { textDocument: { uri: string }; range?: Range } = { textDocument: { uri } };
        if (
          input.startLine !== undefined &&
          input.startChar !== undefined &&
          input.endLine !== undefined &&
          input.endChar !== undefined
        ) {
          params.range = {
            start: { line: input.startLine, character: input.startChar },
            end: { line: input.endLine, character: input.endChar },
          };
        }

        const result = await clientManager.request<InlayHint[]>(
          "textDocument/inlayHint",
          params,
          languageId,
        );

        if (!result || result.length === 0) {
          return "No inlay hints found.";
        }

        const lines = [`## Inlay Hints (${result.length})`, ""];
        for (let i = 0; i < result.length; i++) {
          const hint = result[i];
          const pos = hint.position;
          const labelStr =
            typeof hint.label === "string"
              ? hint.label
              : hint.label.map((part) => part.value).join("");
          const kindStr = hint.kind === 1
            ? " (Type)"
            : hint.kind === 2
              ? " (Parameter)"
              : "";
          lines.push(
            `${i + 1}. \`${labelStr}\`${kindStr} — ${formatPosition(pos)}`,
          );
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving inlay hints");
      }
    },
  });
}

export function createLspDocumentLinksTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve document links (clickable URLs/references) from a document.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "documentLinkProvider", capabilityNotSupported("document links"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<DocumentLink[]>(
          "textDocument/documentLink",
          { textDocument: { uri } },
          languageId,
        );

        if (!result || result.length === 0) {
          return "No document links found.";
        }

        const lines = [`## Document Links (${result.length})`, ""];
        for (let i = 0; i < result.length; i++) {
          const link = result[i];
          const rangeStr = formatRange(link.range);
          if (typeof link.target === "string" && link.target.length > 0) {
            const label = link.target.replace(/\r?\n/g, " ");
            lines.push(`${i + 1}. [${label}](<${link.target}>)`);
          } else {
            lines.push(`${i + 1}. (no target)`);
          }
          lines.push(`   Range: ${rangeStr}`);
          if (link.tooltip) {
            lines.push(`   Tooltip: ${link.tooltip}`);
          }
          lines.push("");
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving document links");
      }
    },
  });
}

export function createLspDocumentColorsTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Retrieve color information (color references) from a document. " +
      "Returns colors as hex values with their ranges.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "colorProvider", capabilityNotSupported("document colors"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<ColorInformation[]>(
          "textDocument/documentColor",
          { textDocument: { uri } },
          languageId,
        );

        if (!result || result.length === 0) {
          return "No color information found.";
        }

        const lines = [`## Document Colors (${result.length})`, ""];
        for (let i = 0; i < result.length; i++) {
          const ci = result[i];
          const hex = colorToHex(ci.color);
          const rangeStr = formatRange(ci.range);
          lines.push(
            `${i + 1}. ${hex} — ${rangeStr}`,
          );
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, "retrieving document colors");
      }
    },
  });
}
