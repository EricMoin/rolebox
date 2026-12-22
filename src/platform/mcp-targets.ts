/**
 * Host targets that expose a `rolebox mcp` stdio server entry.
 *
 * Kept free of platform adapter imports so static CLI help metadata and the
 * platform registry (which attaches each loader to its descriptor) share one
 * list without loading the runtime adapter graph.
 *
 * @module
 */

import { SyncTarget, SYNC_TARGET_VALUES } from "../constants.ts";

/** A lazy loader for one host's stdio MCP server entry. */
export type McpEntryLoader = () => Promise<{ main: () => Promise<void> }>;

/** Host-specific MCP server loaders, keyed by sync target id. */
export const MCP_ENTRY_LOADERS: Partial<Record<SyncTarget, McpEntryLoader>> = {
  [SyncTarget.Codex]: () => import("../entries/codex.ts"),
  [SyncTarget.Antigravity]: () => import("../entries/antigravity.ts"),
};

/** MCP-capable sync targets in canonical display order. */
export const MCP_TARGET_IDS: readonly SyncTarget[] = SYNC_TARGET_VALUES.filter(
  (id) => MCP_ENTRY_LOADERS[id] !== undefined,
);
