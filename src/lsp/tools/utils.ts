import { existsSync } from "node:fs";
import path from "node:path";
import { getLanguageIdFromExtension } from "../servers.ts";
import type { LspClientManager } from "../client-manager.ts";
import type { LspDocumentManager } from "../document-manager.ts";
import {
  CompletionItemKind,
  DocumentHighlightKind,
  SymbolKind,
  type CompletionItem,
  type DocumentSymbol,
  type Location,
  type MarkupContent,
  type Position,
  type Range,
  type SymbolInformation,
} from "../types.ts";
import { LspLanguageNotConfiguredError, LspRequestTimeoutError } from "../errors.ts";
export { fileUri } from "../uri.ts";

// ---------------------------------------------------------------------------
// Language ID
// ---------------------------------------------------------------------------

/**
 * Resolve language ID from a file path. Throws if the extension is unsupported.
 */
export function extractLanguageId(filePath: string): string {
  const langId = getLanguageIdFromExtension(filePath);
  if (!langId) {
    throw new LspLanguageNotConfiguredError(path.extname(filePath));
  }
  return langId;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * Format a Location as `<uri> L{line}:{character}-L{line}:{character}`.
 */
export function formatLocation(loc: Location): string {
  return formatUriRange(loc.uri, loc.range);
}

/**
 * Format a URI paired with a range as `<uri> L{line}:{character}-…`.
 */
export function formatUriRange(uri: string, range: Range): string {
  return `${uri} ${formatRange(range)}`;
}

/**
 * Format a Position as `L{line}:{character}` (0-based).
 */
export function formatPosition(position: Position): string {
  return `L${position.line}:${position.character}`;
}

/**
 * Format a Range as `L{line}:{char}-L{line}:{char}` (0-based).
 */
export function formatRange(range: Range): string {
  return `${formatPosition(range.start)}-${formatPosition(range.end)}`;
}

/** Extract the plain markdown/plaintext body of LSP documentation. */
export function documentationText(
  documentation: string | MarkupContent | undefined,
): string {
  if (typeof documentation === "string") return documentation;
  if (
    documentation !== null && typeof documentation === "object" &&
    typeof (documentation as { value?: unknown }).value === "string"
  ) {
    return (documentation as { value: string }).value;
  }
  return "";
}

/**
 * Map DiagnosticSeverity number to human-readable label.
 */
export function formatSeverity(severity: number): string {
  switch (severity) {
    case 1: return "Error";
    case 2: return "Warning";
    case 3: return "Information";
    case 4: return "Hint";
    default: return `Unknown(${severity})`;
  }
}

/** Numeric enum reverse table (value -> member name) derived from the enum object. */
function numericEnumNames(enumObject: object): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  for (const [name, value] of Object.entries(enumObject)) {
    if (typeof value === "number") names.set(value, name);
  }
  return names;
}

const SYMBOL_KIND_NAMES = numericEnumNames(SymbolKind);
const COMPLETION_KIND_NAMES = numericEnumNames(CompletionItemKind);
const DOCUMENT_HIGHLIGHT_KIND_NAMES = numericEnumNames(DocumentHighlightKind);

/**
 * Map SymbolKind number to human-readable name.
 */
export function formatSymbolKind(kind: number): string {
  return SYMBOL_KIND_NAMES.get(kind) ?? `SymbolKind(${kind})`;
}

/**
 * Map CompletionItemKind number to human-readable name.
 */
export function formatCompletionKind(kind: number): string {
  return COMPLETION_KIND_NAMES.get(kind) ?? `CompletionKind(${kind})`;
}

/**
 * Map DocumentHighlightKind number to human-readable label.
 */
export function formatDocumentHighlightKind(kind: number): string {
  return DOCUMENT_HIGHLIGHT_KIND_NAMES.get(kind) ?? `Highlight(${kind})`;
}

// ---------------------------------------------------------------------------
// Document sync
// ---------------------------------------------------------------------------

/**
 * Ensure a document is synced with its LSP server. Throws if the file doesn't
 * exist or the language is not supported.
 */
export async function ensureSynced(
  filePath: string,
  docManager: LspDocumentManager,
  client: LspClientManager,
  languageId: string,
): Promise<void> {
  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  await docManager.sync(filePath, client, languageId);
}

/** Human-readable message for any thrown value. */
export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Map an LSP failure to the tool-result convention without matching arbitrary
 * error strings: timeout and unsupported-language errors are structured types.
 */
export function lspToolError(error: unknown, action?: string): string {
  if (error instanceof LspRequestTimeoutError) {
    return `Request timed out after ${error.timeoutMs}ms: ${error.method}. The language server may be slow to respond.`;
  }
  if (error instanceof LspLanguageNotConfiguredError) return error.message;
  return action ? `Error ${action}: ${errorDetail(error)}` : `Error: ${errorDetail(error)}`;
}

/** Prepare a document request: language, sync and advertised capability. */
export async function prepareLspDocument(
  filePath: string,
  docManager: LspDocumentManager,
  client: LspClientManager,
  capabilityPath: string,
  unsupportedMessage: string,
): Promise<{ languageId: string; uri: string } | string> {
  const languageId = extractLanguageId(filePath);
  await ensureSynced(filePath, docManager, client, languageId);
  if (!checkCapability(languageId, client, capabilityPath)) return unsupportedMessage;
  return { languageId, uri: docManager.getUri(filePath) };
}

// ---------------------------------------------------------------------------
// Capability checks
// ---------------------------------------------------------------------------

/**
 * Check whether a server capability object advertises a dotted capability path
 * (e.g. `"textDocument.typeDefinition"`). A missing object, nested non-object,
 * or falsy capability value (`false`/`null`/`undefined`) is unsupported.
 */
export function hasCapability(capabilities: unknown, capabilityPath: string): boolean {
  if (!capabilities) return false;
  let current: unknown = capabilities;
  for (const part of capabilityPath.split(".")) {
    if (current === null || typeof current !== "object") return false;
    current = (current as Record<string, unknown>)[part];
  }
  return current != null && current !== false;
}

/**
 * Check whether the server for a language advertises a dotted capability path.
 */
export function checkCapability(
  languageId: string,
  client: LspClientManager,
  capabilityPath: string,
): boolean {
  return hasCapability(client.getServerCapabilities(languageId), capabilityPath);
}

/**
 * Build a standard error message for an unsupported capability.
 */
export function capabilityNotSupported(feature: string): string {
  return `This language server does not support ${feature}.`;
}

// ---------------------------------------------------------------------------
// Response normalization
// ---------------------------------------------------------------------------

/**
 * Normalize an LSP single-or-array response into a list. Absent/falsy results
 * become an empty list; an array is returned as-is and a single item wraps.
 */
export function responseList<T>(result: T | T[] | null | undefined): T[] {
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

/** Normalize an array-only LSP response; non-arrays become an empty list. */
export function responseArray<T>(result: unknown): T[] {
  return Array.isArray(result) ? result as T[] : [];
}

export interface NormalizedCompletion {
  items: CompletionItem[];
  isIncomplete: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeCompletionItem(value: unknown): CompletionItem | null {
  if (!isRecord(value) || typeof value.label !== "string") return null;
  const item: CompletionItem = { label: value.label };
  if (typeof value.kind === "number") item.kind = value.kind as CompletionItem["kind"];
  if (typeof value.detail === "string") item.detail = value.detail;
  if (typeof value.insertText === "string") item.insertText = value.insertText;
  if (typeof value.insertTextFormat === "number") item.insertTextFormat = value.insertTextFormat;
  if (typeof value.documentation === "string") {
    item.documentation = value.documentation;
  } else if (isRecord(value.documentation) &&
    (value.documentation.kind === "plaintext" || value.documentation.kind === "markdown") &&
    typeof value.documentation.value === "string") {
    item.documentation = {
      kind: value.documentation.kind,
      value: value.documentation.value,
    };
  }
  return item;
}

/** Normalize the two LSP completion response shapes into item list + flag. */
export function normalizeCompletionResponse(
  result: CompletionItem[] | { isIncomplete?: boolean; items?: CompletionItem[] } | null | undefined,
): NormalizedCompletion {
  if (Array.isArray(result)) {
    return {
      items: result.map(sanitizeCompletionItem).filter((item): item is CompletionItem => item !== null),
      isIncomplete: false,
    };
  }
  if (!isRecord(result)) return { items: [], isIncomplete: false };
  const items = Array.isArray(result.items)
    ? result.items.map(sanitizeCompletionItem).filter((item): item is CompletionItem => item !== null)
    : [];
  return {
    items,
    isIncomplete: typeof result.isIncomplete === "boolean" ? result.isIncomplete : false,
  };
}

/** Normalize Location / LocationLink navigation results into plain Locations. */
export function normalizeLocations(result: unknown): Location[] {
  const items = responseList(result);
  const locations: Location[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const directRange = item.range as Range | undefined;
    if (typeof item.uri === "string" && directRange !== undefined) {
      locations.push({ uri: item.uri, range: directRange });
      continue;
    }
    if (typeof item.targetUri === "string") {
      const range = (item.targetSelectionRange ?? item.targetRange) as Range | undefined;
      if (range !== undefined) locations.push({ uri: item.targetUri, range });
    }
  }
  return locations;
}

export type NormalizedDocumentSymbols =
  | { hierarchical: true; symbols: DocumentSymbol[] }
  | { hierarchical: false; symbols: SymbolInformation[] };

/** Distinguish hierarchical DocumentSymbol[] from flat SymbolInformation[]. */
export function normalizeDocumentSymbolResult(result: readonly unknown[]): NormalizedDocumentSymbols {
  const first = result[0] as Record<string, unknown>;
  if ("range" in first && "selectionRange" in first) {
    return { hierarchical: true, symbols: result as DocumentSymbol[] };
  }
  return { hierarchical: false, symbols: result as SymbolInformation[] };
}
