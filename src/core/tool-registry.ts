/**
 * Services that expose a tool map implement this.
 *
 * Tool assembly is explicit: ToolService reads the platform-independent tool
 * maps it needs (LSP tools, session client, dispatch context) rather than
 * iterating every registered contributor. The return type stays open so each
 * host keeps its native tool definition shape.
 */
import type { CanonicalToolDef } from "../platform/types.ts";

export interface ToolContributor {
  /** Returns a map of tool name → tool definition. */
  getTools(): Record<string, CanonicalToolDef>;
}
