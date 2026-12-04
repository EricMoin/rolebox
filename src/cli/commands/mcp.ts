import { defineCommand } from "citty";

/**
 * rolebox mcp — run the rolebox MCP server on stdio.
 *
 * Defaults to the Codex MCP server for backwards compatibility; pass
 * `--harness antigravity` (or positional `antigravity`) to run the Antigravity
 * MCP server. Entry modules are loaded lazily from module scope so tsc's
 * `rewriteRelativeImportExtensions` rewrites their `.ts` specifiers cleanly.
 */

function loadCodexEntry() {
  return import("../../entries/codex.ts");
}

function loadAntigravityEntry() {
  return import("../../entries/antigravity.ts");
}

export default defineCommand({
  meta: {
    name: "mcp",
    description: "Run the rolebox MCP server on stdio (codex | antigravity)",
  },
  args: {
    target: {
      type: "positional",
      description: "Target harness: codex or antigravity (default: codex)",
      required: false,
    },
    harness: {
      type: "string",
      description: "Target harness: codex or antigravity (default: codex)",
    },
  },
  async run({ args }) {
    const selected = (args.harness ?? args.target ?? "codex").trim().toLowerCase();
    if (selected === "codex") {
      const { main } = await loadCodexEntry();
      await main();
      return;
    }
    if (selected === "antigravity") {
      const { main } = await loadAntigravityEntry();
      await main();
      return;
    }
    throw new Error(`Unknown MCP harness: "${selected}". Supported: codex, antigravity`);
  },
});
