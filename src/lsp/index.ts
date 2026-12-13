export { LspClientManager } from "./client-manager.ts";
export { LspDocumentManager } from "./document-manager.ts";

import { defineTool } from "../platform/ports/tool-factory.ts";
import type { LspClientManager } from "./client-manager.ts";
import type { LspDocumentManager } from "./document-manager.ts";

import * as diagnosticsTools from "./tools/diags.ts";
import * as navigationTools from "./tools/nav.ts";
import * as symbolTools from "./tools/symbols.ts";
import * as renameTools from "./tools/rename.ts";
import * as hoverTools from "./tools/hover.ts";
import * as completionTools from "./tools/completion.ts";
import * as codeActionTools from "./tools/code-actions.ts";
import * as formatTools from "./tools/format.ts";
import * as hierarchyTools from "./tools/hierarchy.ts";
import * as structureTools from "./tools/structure.ts";
import * as lensTools from "./tools/lens.ts";
import * as serverManagementTools from "./tools/server-mgmt.ts";

// Re-exports for consumers. Each tool module exports only its tool factories.
export * from "./tools/diags.ts";
export * from "./tools/nav.ts";
export * from "./tools/symbols.ts";
export * from "./tools/rename.ts";
export * from "./tools/hover.ts";
export * from "./tools/completion.ts";
export * from "./tools/code-actions.ts";
export * from "./tools/format.ts";
export * from "./tools/hierarchy.ts";
export * from "./tools/structure.ts";
export * from "./tools/lens.ts";
export * from "./tools/server-mgmt.ts";

type LspTool = ReturnType<typeof defineTool>;
type LspToolFactory = (
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
) => LspTool;

function clientOnlyFactory(create: (clientManager: LspClientManager) => LspTool): LspToolFactory {
  return (clientManager) => create(clientManager);
}

/**
 * Single source of truth for the LSP tool surface: tool name -> factory.
 * Insertion order is the registration order returned by `createAllLspTools`.
 */
const lspToolFactories = {
  lsp_diagnostics: diagnosticsTools.createLspDiagnosticsTool,
  lsp_goto_definition: navigationTools.createLspGotoDefinitionTool,
  lsp_goto_type_definition: navigationTools.createLspGotoTypeDefinitionTool,
  lsp_goto_implementation: navigationTools.createLspGotoImplementationTool,
  lsp_goto_declaration: navigationTools.createLspGotoDeclarationTool,
  lsp_find_references: navigationTools.createLspFindReferencesTool,
  lsp_document_highlights: navigationTools.createLspDocumentHighlightsTool,
  lsp_document_symbols: symbolTools.createLspDocumentSymbolsTool,
  lsp_workspace_symbols: symbolTools.createLspWorkspaceSymbolsTool,
  lsp_prepare_rename: renameTools.createLspPrepareRenameTool,
  lsp_rename: renameTools.createLspRenameTool,
  lsp_hover: hoverTools.createLspHoverTool,
  lsp_signature_help: hoverTools.createLspSignatureHelpTool,
  lsp_completion: completionTools.createLspCompletionTool,
  lsp_code_actions: codeActionTools.createLspCodeActionsTool,
  lsp_execute_code_action: codeActionTools.createLspExecuteCodeActionTool,
  lsp_format_document: formatTools.createLspFormatDocumentTool,
  lsp_format_range: formatTools.createLspFormatRangeTool,
  lsp_prepare_call_hierarchy: hierarchyTools.createLspPrepareCallHierarchyTool,
  lsp_incoming_calls: hierarchyTools.createLspIncomingCallsTool,
  lsp_outgoing_calls: hierarchyTools.createLspOutgoingCallsTool,
  lsp_type_hierarchy_supertypes: hierarchyTools.createLspTypeHierarchySupertypesTool,
  lsp_type_hierarchy_subtypes: hierarchyTools.createLspTypeHierarchySubtypesTool,
  lsp_folding_ranges: structureTools.createLspFoldingRangesTool,
  lsp_selection_ranges: structureTools.createLspSelectionRangesTool,
  lsp_semantic_tokens: structureTools.createLspSemanticTokensTool,
  lsp_code_lens: lensTools.createLspCodeLensTool,
  lsp_inlay_hints: lensTools.createLspInlayHintsTool,
  lsp_document_links: lensTools.createLspDocumentLinksTool,
  lsp_document_colors: lensTools.createLspDocumentColorsTool,
  lsp_servers: clientOnlyFactory(serverManagementTools.createLspServersTool),
  lsp_restart_server: clientOnlyFactory(serverManagementTools.createLspRestartServerTool),
} as const satisfies Record<string, LspToolFactory>;

/** Known LSP tool names registered by {@link createAllLspTools}. */
export type LspToolName = keyof typeof lspToolFactories;

export function createAllLspTools(
  clientManager: LspClientManager,
  docManager: LspDocumentManager,
): Record<LspToolName, LspTool> & Record<string, LspTool> {
  const tools: Record<string, LspTool> = {};
  for (const [name, create] of Object.entries(lspToolFactories) as Array<[LspToolName, LspToolFactory]>) {
    tools[name] = create(clientManager, docManager);
  }
  return tools as Record<LspToolName, LspTool> & Record<string, LspTool>;
}
