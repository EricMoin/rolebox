/**
 * Static metadata for the root CLI command list.
 *
 * The lazy loaders stay lazy: help, version and unknown-command rendering read
 * `TOP_LEVEL_COMMANDS` without importing any command module, while normal
 * dispatch resolves only the selected loader. Descriptions here must match the
 * command modules' `meta.description` so rendered help is unchanged.
 *
 * @module
 */

import { defineCommand } from "citty";
import type { CommandDef } from "citty";
import { SYNC_TARGET_VALUES } from "../constants.ts";
import { MCP_TARGET_IDS } from "../platform/mcp-targets.ts";

export interface TopLevelCommandEntry {
  readonly name: string;
  readonly description: string;
  readonly load: () => Promise<CommandDef<any>>;
}

export const TOP_LEVEL_COMMANDS: readonly TopLevelCommandEntry[] = [
  {
    name: "init",
    description: "Scaffold a new role interactively",
    load: () => import("./commands/init.ts").then((mod) => mod.default),
  },
  {
    name: "install",
    description: "Install a role from a registry",
    load: () => import("./commands/install.ts").then((mod) => mod.default),
  },
  {
    name: "uninstall",
    description: "Remove an installed role",
    load: () => import("./commands/uninstall.ts").then((mod) => mod.default),
  },
  {
    name: "sync",
    description: `Deploy roles to target tool (${SYNC_TARGET_VALUES.join(" | ")})`,
    load: () => import("./commands/sync.ts").then((mod) => mod.default),
  },
  {
    name: "list",
    description: "Show installed roles",
    load: () => import("./commands/list.ts").then((mod) => mod.default),
  },
  {
    name: "search",
    description: "Search available roles in registries",
    load: () => import("./commands/search.ts").then((mod) => mod.default),
  },
  {
    name: "update",
    description: "Update installed roles to latest versions",
    load: () => import("./commands/update.ts").then((mod) => mod.default),
  },
  {
    name: "registry",
    description: "Manage role sources (list, add, show, update, ref, refresh, remove, default, cache)",
    load: () => import("./commands/registry.ts").then((mod) => mod.default),
  },
  {
    name: "status",
    description: "Show overall health and agent harness integration",
    load: () => import("./commands/status.ts").then((mod) => mod.default),
  },
  {
    name: "info",
    description: "Show detailed info for an installed role",
    load: () => import("./commands/info.ts").then((mod) => mod.default),
  },
  {
    name: "doctor",
    description: "Diagnose installed roles and local role directories",
    load: () => import("./commands/doctor.ts").then((mod) => mod.default),
  },
  {
    name: "config",
    description: "Configure models for a role and its subagents",
    load: () => import("./commands/config.ts").then((mod) => mod.default),
  },
  {
    name: "monitor",
    description: "Show runtime dispatch activity and activated roles for the current project",
    load: () => import("./commands/monitor.ts").then((mod) => mod.default),
  },
  {
    name: "logs",
    description: "Read the rolebox log files: query records, list files, prune rotated copies",
    load: () => import("./commands/logs.ts").then((mod) => mod.default),
  },
  {
    name: "memory",
    description: "Manage rolebox memory store",
    load: () => import("./commands/memory.ts").then((mod) => mod.default),
  },
  {
    name: "checkpoint",
    description: "Manage dispatch checkpoints",
    load: () => import("./commands/checkpoint.ts").then((mod) => mod.default),
  },
  {
    name: "mcp",
    description: `Run the rolebox MCP server on stdio (${MCP_TARGET_IDS.join(" | ")})`,
    load: () => import("./commands/mcp.ts").then((mod) => mod.default),
  },
  {
    name: "host",
    description: "Manage harness host connections and IPC adapters",
    load: () => import("./commands/host.ts").then((mod) => mod.default),
  },
  {
    name: "bench",
    description: "Run trusted local role benchmarks on dsh",
    load: () => import("./commands/bench.ts").then((mod) => mod.default),
  },
];

/** Fresh loader map for the root command definition. */
export function createTopLevelSubCommands(): Record<string, () => Promise<CommandDef<any>>> {
  const subCommands: Record<string, () => Promise<CommandDef<any>>> = {};
  for (const entry of TOP_LEVEL_COMMANDS) {
    subCommands[entry.name] = entry.load;
  }
  return subCommands;
}

/** Metadata-only subcommands used for root usage rendering (no loaders). */
export function createStaticTopLevelSubCommands(): Record<string, CommandDef<any>> {
  const subCommands: Record<string, CommandDef<any>> = {};
  for (const entry of TOP_LEVEL_COMMANDS) {
    subCommands[entry.name] = defineCommand({
      meta: { name: entry.name, description: entry.description },
    });
  }
  return subCommands;
}

export function isTopLevelCommandName(name: string): boolean {
  return TOP_LEVEL_COMMANDS.some((entry) => entry.name === name);
}
