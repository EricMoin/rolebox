import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import type { Hover, MarkupContent, MarkedString, SignatureHelp } from "../types.ts";
import {
  prepareLspDocument,
  lspToolError,
  capabilityNotSupported,
  documentationText,
} from "./utils.ts";

// ---------------------------------------------------------------------------
// Hover
// ---------------------------------------------------------------------------

export function createLspHoverTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Get hover information (type signature, documentation, etc.) for the symbol at the given position.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "hoverProvider", capabilityNotSupported("hover"),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<Hover | null>(
          "textDocument/hover",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
          },
          doc.languageId,
        );

        if (!result || !result.contents) {
          return "No hover information available at this position.";
        }

        const lines: string[] = [];
        lines.push("## Hover");
        lines.push("");

        const content = formatHoverContents(result.contents);
        lines.push(content);

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}

function formatHoverContents(contents: Hover["contents"]): string {
  // MarkupContent
  if (typeof contents === "object" && contents !== null && "kind" in contents && "value" in contents) {
    const mc = contents as MarkupContent;
    const value = typeof mc.value === "string" ? mc.value : "";
    if (mc.kind === "markdown") {
      return value;
    }
    return "```\n" + value + "\n```";
  }

  // Single MarkedString (plain string)
  if (typeof contents === "string") {
    return "```\n" + contents + "\n```";
  }

  // Single MarkedString ({ language, value })
  if (typeof contents === "object" && contents !== null && "language" in contents) {
    const ms = contents as { language: string; value: string };
    return "```" + ms.language + "\n" + ms.value + "\n```";
  }

  // MarkedString[]
  if (Array.isArray(contents)) {
    const parts: string[] = [];
    for (const item of contents) {
      if (typeof item === "string") {
        parts.push("```\n" + item + "\n```");
      } else if (item && typeof item === "object" && "language" in item) {
        const ms = item as { language: string; value: string };
        parts.push("```" + ms.language + "\n" + ms.value + "\n```");
      }
    }
    return parts.join("\n\n");
  }

  return "```\n" + String(contents) + "\n```";
}

// ---------------------------------------------------------------------------
// Signature Help
// ---------------------------------------------------------------------------

export function createLspSignatureHelpTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Get signature help (function/method signature, parameter info) at the given position. " +
      "Useful when inside a function call's parentheses.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("0-based line number"),
      character: z.number().int().min(0).describe("0-based character offset"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "signatureHelpProvider", capabilityNotSupported("signature help"),
        );
        if (typeof doc === "string") return doc;

        const result = await clientManager.request<SignatureHelp | null>(
          "textDocument/signatureHelp",
          {
            textDocument: { uri: doc.uri },
            position: { line: input.line, character: input.character },
          },
          doc.languageId,
        );

        if (!result || !result.signatures || result.signatures.length === 0) {
          return "No signature help available at this position.";
        }

        return formatSignatureHelp(result);
      } catch (err) {
        return lspToolError(err);
      }
    },
  });
}

function parameterName(
  param: { label: string | [number, number] },
  signatureLabel: string,
  index: number,
): string {
  if (typeof param.label === "string") return param.label;
  const [start, end] = param.label;
  if (
    Number.isInteger(start) && Number.isInteger(end) &&
    start >= 0 && end >= start && end <= signatureLabel.length
  ) {
    const sliced = signatureLabel.slice(start, end);
    if (sliced.length > 0) return sliced;
  }
  return `Parameter ${index + 1}`;
}

function formatSignatureHelp(help: SignatureHelp): string {
  const lines: string[] = [];
  lines.push("## Signature Help");
  lines.push("");

  const activeSigIndex = help.activeSignature ?? 0;

  for (let si = 0; si < help.signatures.length; si++) {
    const sig = help.signatures[si];
    const isActive = si === activeSigIndex;
    // Per-signature activeParameter overrides the help-level index.
    const activeParamIndex = sig.activeParameter ?? help.activeParameter ?? 0;

    if (isActive) {
      lines.push(`### ▶ Active Signature (${si + 1}/${help.signatures.length})`);
    } else {
      lines.push(`### Signature ${si + 1}/${help.signatures.length}`);
    }
    lines.push("");

    // Markdown emphasis is literal inside a fenced code block; the parameter
    // list below marks the active parameter instead.
    lines.push("```");
    lines.push(typeof sig.label === "string" ? sig.label : "");
    lines.push("```");
    lines.push("");

    // Documentation for the signature
    if (sig.documentation) {
      const docs = documentationText(sig.documentation);
      if (docs) {
        lines.push(docs);
        lines.push("");
      }
    }

    // Parameters
    if (sig.parameters && sig.parameters.length > 0) {
      lines.push("**Parameters:**");
      for (let pi = 0; pi < sig.parameters.length; pi++) {
        const param = sig.parameters[pi];
        const isActiveParam = isActive && pi === activeParamIndex;
        const marker = isActiveParam ? "▶ " : "  ";
        const paramName = parameterName(param, sig.label, pi);
        let paramLine = `${marker}- \`${paramName}\``;
        if (param.documentation) {
          const docs = documentationText(param.documentation);
          if (docs) paramLine += ` — ${docs}`;
        }
        lines.push(paramLine);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}
