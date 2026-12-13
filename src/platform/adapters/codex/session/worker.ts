/** Worker launch config, tool gating, inventory verification and result projection. */

import { codexRecord } from "../app-server/app-server.ts";
import type { CodexRecord, CodexRpc } from "../app-server/app-server.ts";
import type { CodexAgentDescriptor } from "../installation/agents.ts";
import type { McpToolDescriptor, McpToolCallResult } from "../mcp/tool-factory.ts";
import { createCodexPagination, readCodexNextCursor } from "../pagination.ts";
import { WORKER_TOOLS } from "./types.ts";

export function buildWorkerConfig(
  effective: CodexRecord,
  descriptor?: CodexAgentDescriptor,
  parentReasoningEffort?: string,
): CodexRecord {
  const servers = codexRecord(effective.mcp_servers) ?? {};
  return {
    "features.plugins": false,
    "agents.enabled": false,
    "features.multi_agent": false,
    "features.multi_agent_v2": false,
    "features.request_permissions_tool": false,
    "features.apps": false,
    "features.hooks": false,
    "features.image_generation": false,
    "features.memories": false,
    "features.shell_snapshot": false,
    "features.shell_snapshot_v2": false,
    "features.goals": false,
    web_search: "disabled",
    notify: [],
    mcp_servers: Object.fromEntries(Object.keys(servers).map(name => [name, { enabled: false }])),
    ...(descriptor?.reasoningEffort ?? parentReasoningEffort
      ? { model_reasoning_effort: descriptor?.reasoningEffort ?? parentReasoningEffort } : {}),
    ...Object.fromEntries(Object.keys(descriptor?.features ?? {}).map(feature => [`features.${feature}`, false])),
  };
}

export async function verifyWorkerToolInventory(rpc: CodexRpc, threadId: string): Promise<void> {
  const pagination = createCodexPagination("mcpServerStatus/list");
  let cursor: string | undefined;
  try {
    do {
      const inventory = await rpc.request("mcpServerStatus/list", {
        threadId,
        detail: "toolsAndAuthOnly",
        ...(cursor ? { cursor } : {}),
      });
      if (!Array.isArray(inventory.data) || inventory.data.some(value => {
        const server = codexRecord(value);
        return server?.runtimeStatus !== "disabled" || !codexRecord(server.tools) ||
          Object.keys(server.tools as CodexRecord).length > 0 ||
          !Array.isArray(server.resources) || server.resources.length > 0 ||
          !Array.isArray(server.resourceTemplates) || server.resourceTemplates.length > 0;
      })) {
        throw new Error("Codex worker MCP tools could not be disabled; execution was refused before starting the model");
      }
      cursor = readCodexNextCursor(inventory, pagination);
    } while (cursor);
  } catch (error) {
    if (error instanceof Error && error.message.includes("could not be disabled")) throw error;
    throw new Error(`Codex worker tool inventory could not be verified: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function buildWorkerDescriptors(
  descriptors: Record<string, McpToolDescriptor>,
  isAllowed: (name: string) => boolean,
): CodexRecord[] {
  return Object.entries(descriptors)
    .filter(([name]) => WORKER_TOOLS.has(name) && isAllowed(name))
    .map(([name, descriptor]) => ({
      type: "function",
      name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
    }));
}

export function projectDynamicToolResult(result: McpToolCallResult): CodexRecord {
  return {
    success: !result.isError,
    contentItems: result.content.map(block => block.type === "text"
      ? { type: "inputText", text: block.text }
      : { type: "inputImage", imageUrl: `data:${block.mimeType};base64,${block.data}` }),
  };
}
