import type { ChildProcessWithoutNullStreams } from "node:child_process";

// ---------------------------------------------------------------------------
// LSP Protocol Types — subset of the LSP JSON-RPC spec
// ---------------------------------------------------------------------------

/** 0-based line/character position in a text document. */
export interface Position {
  line: number;
  character: number;
}

/** A range in a text document (start is inclusive, end is exclusive). */
export interface Range {
  start: Position;
  end: Position;
}

/** A location inside a resource (document URI + range). */
export interface Location {
  uri: string;
  range: Range;
}

/** Diagnostic severity levels. */
export enum DiagnosticSeverity {
  Error = 1,
  Warning = 2,
  Information = 3,
  Hint = 4,
}

/** Related information for a diagnostic. */
export interface DiagnosticRelatedInformation {
  location: Location;
  message: string;
}

/** A diagnostic (warning, error, hint) in a text document. */
export interface Diagnostic {
  range: Range;
  /** Optional in LSP 3.17 when a server omits it. */
  severity?: DiagnosticSeverity;
  code?: string | number;
  source?: string;
  message: string;
  relatedInformation?: DiagnosticRelatedInformation[];
}

/** Symbol kind enum (1-26). */
export enum SymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

/** Symbol information (workspace symbol result). */
export interface SymbolInformation {
  name: string;
  kind: SymbolKind;
  location: Location;
  containerName?: string;
}

/** Document symbol (hierarchical). */
export interface DocumentSymbol {
  name: string;
  kind: SymbolKind;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
}

/** Completion item kind enum (1-25). */
export enum CompletionItemKind {
  Text = 1,
  Method = 2,
  Function = 3,
  Constructor = 4,
  Field = 5,
  Variable = 6,
  Class = 7,
  Interface = 8,
  Module = 9,
  Property = 10,
  Unit = 11,
  Value = 12,
  Enum = 13,
  Keyword = 14,
  Snippet = 15,
  Color = 16,
  File = 17,
  Reference = 18,
  Folder = 19,
  EnumMember = 20,
  Constant = 21,
  Struct = 22,
  Event = 23,
  Operator = 24,
  TypeParameter = 25,
}

/** Completion item. */
export interface CompletionItem {
  label: string;
  kind?: CompletionItemKind;
  detail?: string;
  documentation?: string | MarkupContent;
  insertText?: string;
  insertTextFormat?: number;
}

/** Markup content (plaintext or markdown). */
export interface MarkupContent {
  kind: "plaintext" | "markdown";
  value: string;
}

/** Marked string (plain string or tagged code block). */
export type MarkedString = string | { language: string; value: string };

/** Hover result. */
export interface Hover {
  contents: MarkupContent | MarkedString | MarkedString[];
}

/** Signature help. */
export interface SignatureHelp {
  signatures: SignatureInformation[];
  activeSignature?: number;
  activeParameter?: number;
}

/** Signature information. */
export interface SignatureInformation {
  label: string;
  documentation?: string | MarkupContent;
  parameters?: ParameterInformation[];
  activeParameter?: number;
}

/** Parameter information. Label may be an inclusive [start, end] slice of the signature label. */
export interface ParameterInformation {
  label: string | [number, number];
  documentation?: string | MarkupContent;
}

/** A text edit (single replacement). */
export interface TextEdit {
  range: Range;
  newText: string;
}

/** Workspace edit (collection of changes). */
export interface WorkspaceEdit {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: unknown[];
}

/** A command to execute. */
export interface Command {
  title: string;
  command: string;
  arguments?: unknown[];
}

/** Code action (quick fix / refactoring). */
export interface CodeAction {
  title: string;
  kind?: string;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;
  edit?: WorkspaceEdit;
  command?: Command;
}

/** Code lens. */
export interface CodeLens {
  range: Range;
  command?: Command;
  data?: unknown;
}

/** Folding range. */
export interface FoldingRange {
  startLine: number;
  endLine: number;
  startCharacter?: number;
  endCharacter?: number;
  kind?: string;
}

/** Selection range. */
export interface SelectionRange {
  range: Range;
  parent?: SelectionRange;
}

/** Inlay hint label part. */
export interface InlayHintLabelPart {
  value: string;
  tooltip?: string;
  location?: Location;
  command?: Command;
}

/** Inlay hint. */
export interface InlayHint {
  position: Position;
  label: string | InlayHintLabelPart[];
  kind?: number;
  textEdits?: TextEdit[];
  paddingLeft?: boolean;
  paddingRight?: boolean;
}

/** Shared shape of call- and type-hierarchy items. */
export interface HierarchyItem {
  name: string;
  kind: SymbolKind;
  uri: string;
  range: Range;
  selectionRange: Range;
  detail?: string;
  data?: unknown;
}

/** Call hierarchy item. */
export interface CallHierarchyItem extends HierarchyItem {}

/** Incoming call (from caller). */
export interface CallHierarchyIncomingCall {
  from: CallHierarchyItem;
  fromRanges: Range[];
}

/** Outgoing call (to callee). */
export interface CallHierarchyOutgoingCall {
  to: CallHierarchyItem;
  fromRanges: Range[];
}

/** Type hierarchy item. */
export interface TypeHierarchyItem extends HierarchyItem {}

/** Semantic tokens (flat array of uint32). */
export interface SemanticTokens {
  data: number[];
}

/** Document link. */
export interface DocumentLink {
  range: Range;
  target?: string;
  tooltip?: string;
}

/** Color information. */
export interface ColorInformation {
  range: Range;
  color: Color;
}

/** RGBA color. */
export interface Color {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

/** Document highlight kind enum. */
export enum DocumentHighlightKind {
  Text = 1,
  Read = 2,
  Write = 3,
}

/** Document highlight. */
export interface DocumentHighlight {
  range: Range;
  kind?: DocumentHighlightKind;
}

/** Semantic-token legend advertised by a server. */
export interface SemanticTokensLegend {
  tokenTypes?: string[];
  tokenModifiers?: string[];
}

/** Capabilities are an open server-defined record with a few known shapes. */
export interface LspCapabilities {
  [key: string]: unknown;
  semanticTokensProvider?: {
    legend?: SemanticTokensLegend;
    [key: string]: unknown;
  } | null;
  completionProvider?: unknown;
  workspaceSymbolProvider?: unknown;
}

/** Pending request entry held until a response/error or timeout. */
export interface LspPendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// Internal server types
// ---------------------------------------------------------------------------

/** Configuration for a single language server. */
export interface LspServerConfig {
  languageId: string;
  command: string;
  args?: string[];
  initializationOptions?: Record<string, unknown>;
  filePatterns: string[];
  extensions: string[];
}

/** Runtime state of a spawned language server. */
export interface LspServerState {
  languageId: string;
  process: ChildProcessWithoutNullStreams | null;
  capabilities: LspCapabilities | null;
  status: "starting" | "running" | "stopping" | "dead" | "failed";
  startedAt: Date;
  pendingRequests: Map<number, LspPendingRequest>;
  diagnosticCache: Map<string, Diagnostic[]>;
  documentVersions?: Map<string, number>;
  closedDocuments?: Set<string>;
  restartCount: number;
}

/** LSP initialize parameters (params of 'initialize' request). */
export interface InitializeParams {
  processId: number | null;
  clientInfo?: { name: string; version?: string };
  locale?: string;
  rootPath?: string | null;
  rootUri: string | null;
  capabilities: Record<string, unknown>;
  initializationOptions?: Record<string, unknown>;
  trace?: "off" | "messages" | "verbose";
  workspaceFolders?: { uri: string; name: string }[] | null;
}

/** LSP initialize result. */
export interface InitializeResult {
  capabilities: LspCapabilities;
  serverInfo?: { name?: string; version?: string };
}
