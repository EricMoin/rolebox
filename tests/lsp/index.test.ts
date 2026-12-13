import { describe, expect, it } from "vitest";
import * as lspIndex from "../../src/lsp/index.ts";
import { createAllLspTools, LspClientManager, LspDocumentManager } from "../../src/lsp/index.ts";

const EXPECTED_TOOL_NAMES = [
  "lsp_diagnostics",
  "lsp_goto_definition",
  "lsp_goto_type_definition",
  "lsp_goto_implementation",
  "lsp_goto_declaration",
  "lsp_find_references",
  "lsp_document_highlights",
  "lsp_document_symbols",
  "lsp_workspace_symbols",
  "lsp_prepare_rename",
  "lsp_rename",
  "lsp_hover",
  "lsp_signature_help",
  "lsp_completion",
  "lsp_code_actions",
  "lsp_execute_code_action",
  "lsp_format_document",
  "lsp_format_range",
  "lsp_prepare_call_hierarchy",
  "lsp_incoming_calls",
  "lsp_outgoing_calls",
  "lsp_type_hierarchy_supertypes",
  "lsp_type_hierarchy_subtypes",
  "lsp_folding_ranges",
  "lsp_selection_ranges",
  "lsp_semantic_tokens",
  "lsp_code_lens",
  "lsp_inlay_hints",
  "lsp_document_links",
  "lsp_document_colors",
  "lsp_servers",
  "lsp_restart_server",
];

const EXPECTED_FACTORY_EXPORTS = [
  "createLspDiagnosticsTool",
  "createLspGotoDefinitionTool",
  "createLspGotoTypeDefinitionTool",
  "createLspGotoImplementationTool",
  "createLspGotoDeclarationTool",
  "createLspFindReferencesTool",
  "createLspDocumentHighlightsTool",
  "createLspDocumentSymbolsTool",
  "createLspWorkspaceSymbolsTool",
  "createLspPrepareRenameTool",
  "createLspRenameTool",
  "createLspHoverTool",
  "createLspSignatureHelpTool",
  "createLspCompletionTool",
  "createLspCodeActionsTool",
  "createLspExecuteCodeActionTool",
  "createLspFormatDocumentTool",
  "createLspFormatRangeTool",
  "createLspPrepareCallHierarchyTool",
  "createLspIncomingCallsTool",
  "createLspOutgoingCallsTool",
  "createLspTypeHierarchySupertypesTool",
  "createLspTypeHierarchySubtypesTool",
  "createLspFoldingRangesTool",
  "createLspSelectionRangesTool",
  "createLspSemanticTokensTool",
  "createLspCodeLensTool",
  "createLspInlayHintsTool",
  "createLspDocumentLinksTool",
  "createLspDocumentColorsTool",
  "createLspServersTool",
  "createLspRestartServerTool",
];

describe("createAllLspTools", () => {
  it("registers the complete LSP tool surface in stable order", () => {
    const tools = createAllLspTools(new LspClientManager(process.cwd()), new LspDocumentManager());
    expect(Object.keys(tools)).toEqual(EXPECTED_TOOL_NAMES);
    for (const name of EXPECTED_TOOL_NAMES) {
      const tool = tools[name]!;
      expect(tool.description.length).toBeGreaterThan(0);
      expect(typeof tool.execute).toBe("function");
    }
  });

  it("re-exports every tool factory by name", () => {
    for (const name of EXPECTED_FACTORY_EXPORTS) {
      expect(typeof (lspIndex as Record<string, unknown>)[name]).toBe("function");
    }
  });
});
