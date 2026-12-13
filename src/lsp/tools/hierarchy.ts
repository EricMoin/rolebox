import { defineTool } from "../../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import {
  prepareLspDocument,
  lspToolError,
  capabilityNotSupported,
  formatRange,
  formatSymbolKind,
  formatUriRange,
  responseList,
} from "./utils.ts";
import type {
  CallHierarchyItem,
  CallHierarchyIncomingCall,
  CallHierarchyOutgoingCall,
  TypeHierarchyItem,
  Range,
} from "../types.ts";

const hierarchyItemSchema = z.record(z.string(), z.unknown())
  .describe("Call/Type hierarchy item (JSON object from prepare response)");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRangeValue(value: unknown): value is Range {
  if (!isRecord(value) || !isRecord(value.start) || !isRecord(value.end)) return false;
  const positionValid = (position: Record<string, unknown>): boolean =>
    typeof position.line === "number" && Number.isInteger(position.line) &&
    typeof position.character === "number" && Number.isInteger(position.character);
  return positionValid(value.start) && positionValid(value.end);
}

function isHierarchyItem(value: unknown): value is CallHierarchyItem {
  if (!isRecord(value)) return false;
  return typeof value.name === "string" &&
    typeof value.kind === "number" &&
    typeof value.uri === "string" &&
    isRangeValue(value.range) &&
    isRangeValue(value.selectionRange);
}

function formatHierarchyItemTitle(item: CallHierarchyItem | TypeHierarchyItem): string {
  const kind = formatSymbolKind(item.kind);
  const detail = item.detail ? ` — ${item.detail}` : "";
  return `**${item.name}** (${kind})${detail}`;
}

function formatHierarchyItemLocation(item: CallHierarchyItem | TypeHierarchyItem): string {
  return formatUriRange(item.uri, item.range);
}

function formatHierarchyItem(item: CallHierarchyItem | TypeHierarchyItem, indent: string = ""): string {
  return `${indent}- ${formatHierarchyItemTitle(item)}\n  ${formatHierarchyItemLocation(item)}`;
}

export function createLspPrepareCallHierarchyTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description:
      "Prepare call hierarchy for a symbol at the given position. " +
      "Returns CallHierarchyItem(s) with name, kind, uri, and range. " +
      "Use the returned item with lsp_incoming_calls / lsp_outgoing_calls to navigate.",
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("Line (0-based)"),
      character: z.number().int().min(0).describe("Character (0-based)"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "callHierarchyProvider",
          capabilityNotSupported("call hierarchy"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const result = await clientManager.request<CallHierarchyItem | CallHierarchyItem[]>(
          "textDocument/prepareCallHierarchy",
          {
            textDocument: { uri },
            position: { line: input.line, character: input.character },
          },
          languageId,
        );

        const items = responseList(result);
        if (items.length === 0) {
          return "No call hierarchy found at the specified position.";
        }

        const formatted = items.map((item) => formatHierarchyItem(item)).join("\n\n");
        return `## Call Hierarchy — ${items.length} item(s)\n\n${formatted}`;
      } catch (err) {
        return lspToolError(err, "preparing call hierarchy");
      }
    },
  });
}

interface CallHierarchyDirectionToolConfig<TCall extends { fromRanges?: Range[] }> {
  readonly description: string;
  readonly method: "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls";
  readonly heading: string;
  readonly emptyMessage: string;
  readonly action: string;
  readonly callItem: (call: TCall) => CallHierarchyItem;
}

function createCallHierarchyCallsTool<TCall extends { fromRanges?: Range[] }>(
  config: CallHierarchyDirectionToolConfig<TCall>,
  clientManager: LspClientManager,
) {
  return defineTool({
    description: config.description,
    args: {
      item: hierarchyItemSchema.describe("Call hierarchy item (from lsp_prepare_call_hierarchy)"),
    },
    async execute(input) {
      try {
        if (!isHierarchyItem(input.item)) {
          return "Invalid hierarchy item: expected name, kind, uri, range and selectionRange from lsp_prepare_call_hierarchy.";
        }
        const result = await clientManager.request<TCall[]>(
          config.method,
          { item: input.item },
        );

        if (!result || result.length === 0) {
          return config.emptyMessage;
        }

        const lines: string[] = [`## ${config.heading} (${result.length})`, ""];
        for (let i = 0; i < result.length; i++) {
          const call = result[i];
          const item = config.callItem(call);
          lines.push(`### ${i + 1}. ${formatHierarchyItemTitle(item)}`);
          lines.push(`  ${formatHierarchyItemLocation(item)}`);
          if (call.fromRanges && call.fromRanges.length > 0) {
            lines.push("  Call sites:");
            for (const r of call.fromRanges) {
              lines.push(`    - ${formatRange(r)}`);
            }
          }
          lines.push("");
        }

        return lines.join("\n");
      } catch (err) {
        return lspToolError(err, config.action);
      }
    },
  });
}

export function createLspIncomingCallsTool(
  clientManager: LspClientManager,
  _docManager?: LspDocumentManager,
) {
  return createCallHierarchyCallsTool<CallHierarchyIncomingCall>({
    description:
      "Retrieve incoming calls (callers) for a call hierarchy item. " +
      "Pass an item returned from lsp_prepare_call_hierarchy.",
    method: "callHierarchy/incomingCalls",
    heading: "Incoming Calls",
    emptyMessage: "No incoming calls found for this item.",
    action: "retrieving incoming calls",
    callItem: (call) => call.from,
  }, clientManager);
}

export function createLspOutgoingCallsTool(
  clientManager: LspClientManager,
  _docManager?: LspDocumentManager,
) {
  return createCallHierarchyCallsTool<CallHierarchyOutgoingCall>({
    description:
      "Retrieve outgoing calls (callees) for a call hierarchy item. " +
      "Pass an item returned from lsp_prepare_call_hierarchy.",
    method: "callHierarchy/outgoingCalls",
    heading: "Outgoing Calls",
    emptyMessage: "No outgoing calls found for this item.",
    action: "retrieving outgoing calls",
    callItem: (call) => call.to,
  }, clientManager);
}

interface TypeHierarchyRelationConfig {
  readonly description: string;
  readonly method: "typeHierarchy/supertypes" | "typeHierarchy/subtypes";
  readonly heading: string;
  readonly emptyMessage: string;
  readonly action: string;
}

function createTypeHierarchyRelationTool(
  config: TypeHierarchyRelationConfig,
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return defineTool({
    description: config.description,
    args: {
      filePath: z.string().describe("Absolute path to the file"),
      line: z.number().int().min(0).describe("Line (0-based)"),
      character: z.number().int().min(0).describe("Character (0-based)"),
    },
    async execute(input) {
      try {
        const doc = await prepareLspDocument(
          input.filePath, docManager, clientManager, "typeHierarchyProvider",
          capabilityNotSupported("type hierarchy"),
        );
        if (typeof doc === "string") return doc;
        const languageId = doc.languageId;
        const uri = doc.uri;

        const prepared = await clientManager.request<TypeHierarchyItem | TypeHierarchyItem[]>(
          "textDocument/prepareTypeHierarchy",
          {
            textDocument: { uri },
            position: { line: input.line, character: input.character },
          },
          languageId,
        );

        const items = responseList(prepared);
        if (items.length === 0) {
          return "No type hierarchy found at the specified position.";
        }

        const result = await clientManager.request<TypeHierarchyItem[]>(
          config.method,
          { item: items[0] },
        );

        if (!result || result.length === 0) {
          return config.emptyMessage;
        }

        const formatted = result
          .map((item) => formatHierarchyItem(item))
          .join("\n\n");
        return `## ${config.heading} (${result.length})\n\n${formatted}`;
      } catch (err) {
        return lspToolError(err, config.action);
      }
    },
  });
}

export function createLspTypeHierarchySupertypesTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createTypeHierarchyRelationTool({
    description:
      "Retrieve supertypes (parent types) for a symbol at the given position. " +
      "Returns parent type hierarchy items.",
    method: "typeHierarchy/supertypes",
    heading: "Supertypes",
    emptyMessage: "No supertypes found for this symbol.",
    action: "retrieving supertypes",
  }, clientManager, docManager);
}

export function createLspTypeHierarchySubtypesTool(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) {
  return createTypeHierarchyRelationTool({
    description:
      "Retrieve subtypes (child types) for a symbol at the given position. " +
      "Returns child type hierarchy items.",
    method: "typeHierarchy/subtypes",
    heading: "Subtypes",
    emptyMessage: "No subtypes found for this symbol.",
    action: "retrieving subtypes",
  }, clientManager, docManager);
}
