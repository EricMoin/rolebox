import { defineCommand } from "citty";
import { SyncTarget } from "../../constants.ts";
import { MCP_TARGET_IDS } from "../../platform/mcp-targets.ts";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";

/**
 * rolebox mcp — run the rolebox MCP server on stdio.
 *
 * Defaults to the Codex MCP server for backwards compatibility; pass
 * `--harness antigravity` (or positional `antigravity`) to run the Antigravity
 * MCP server. Supported harnesses come from platform descriptors that declare
 * an `mcpEntry` hook (attached from the shared MCP target map), so adding an
 * MCP-capable host does not require editing this command's dispatch.
 */

function mcpPlatforms() {
  return PLATFORM_REGISTRY.filter(
    (platform): platform is typeof platform & { mcpEntry: NonNullable<typeof platform.mcpEntry> } =>
      platform.mcpEntry !== undefined,
  );
}

export default defineCommand({
  meta: {
    name: "mcp",
    description: `Run the rolebox MCP server on stdio (${MCP_TARGET_IDS.join(" | ")})`,
  },
  args: {
    target: {
      type: "positional",
      description: `Target harness: ${MCP_TARGET_IDS.join(", ")} (default: ${SyncTarget.Codex})`,
      required: false,
    },
    harness: {
      type: "string",
      description: `Target harness: ${MCP_TARGET_IDS.join(", ")} (default: ${SyncTarget.Codex})`,
    },
  },
  async run({ args }) {
    const selected = (args.harness ?? args.target ?? SyncTarget.Codex).trim().toLowerCase();
    const supported = mcpPlatforms();
    const platform = supported.find((candidate) => candidate.id === selected);
    if (platform === undefined) {
      throw new Error(
        `Unknown MCP harness: "${selected}". Supported: ${supported.map((candidate) => candidate.id).join(", ")}`,
      );
    }
    const { main } = await platform.mcpEntry();
    await main();
  },
});
