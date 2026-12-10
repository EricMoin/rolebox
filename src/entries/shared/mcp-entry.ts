/**
 * Shared bootstrap + stdio lifecycle for harness MCP entries (Codex,
 * Antigravity). Each entry supplies only its platform runtime, native-agent
 * sync and MCP instructions; directory/runtime initialization, project
 * config application, skill sync, gates, package version, signal handling and
 * direct-entry detection live here once.
 */

import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installProtocolStdoutGuard } from "../../platform/adapters/codex/mcp/stdout-guard.ts";
import {
  resolveRoleboxDirectories,
  initializeRoleboxRuntime,
  type RoleboxDirectories,
} from "../../platform/factory.ts";
import { applyProjectConfig, loadProjectConfig } from "../../project-config.ts";
import { resolveComputerUseGate, type ComputerUseGate } from "../../loader/computer-use-gate.ts";
import { resolveBrowseUseGate, type BrowseUseGate } from "../../loader/browse-use-gate.ts";
import { buildComputerContext } from "../../computer/context.ts";
import { buildBrowseContext } from "../../browse/context.ts";
import { roleFunctionsMap } from "../../resolver/registry.ts";
import { syncSkillSymlinks } from "../../sync/skill-symlinks.ts";
import { configureLogDirectory, createSubLogger, formatError } from "../../logger.ts";
import type { ResolvedRole } from "../../types.ts";

export interface McpNativeSyncInput {
  resolvedRoles: ResolvedRole[];
  directories: RoleboxDirectories;
  workingDir: string;
  projectDir: boolean;
}

export interface McpRoleboxBootOptions {
  workingDir: string;
  platformId: string;
  computerUse?: boolean;
  browseUse?: boolean;
  log: ReturnType<typeof createSubLogger>;
  syncNativeAgents(input: McpNativeSyncInput): { warnings: string[] } | Promise<{ warnings: string[] }>;
}

export interface McpRoleboxBoot {
  directories: RoleboxDirectories;
  resolvedRoles: ResolvedRole[];
  discovered: number;
  resolved: number;
  skipped: number;
  computerUseGate: ComputerUseGate;
  browseUseGate: BrowseUseGate;
}

/** Initialize the shared role runtime for one MCP entry. */
export async function bootRoleboxMcp(options: McpRoleboxBootOptions): Promise<McpRoleboxBoot> {
  const { workingDir, log } = options;
  configureLogDirectory(workingDir);

  const directories = resolveRoleboxDirectories({ workingDir, platformId: options.platformId });
  const { resolvedRoles, discovered, resolved, skipped } = await initializeRoleboxRuntime({
    directories,
    roleFunctionsMap,
  });

  // Project config is applied uniformly on every MCP harness before native
  // agent files are generated, so Codex and Antigravity cannot disagree.
  const projectConfig = loadProjectConfig(workingDir);
  if (projectConfig) applyProjectConfig(resolvedRoles, projectConfig);

  syncSkillSymlinks(resolvedRoles, directories.globalSkillsDir);
  const native = await options.syncNativeAgents({
    resolvedRoles,
    directories,
    workingDir,
    projectDir: directories.roleboxDir === join(workingDir, "rolebox"),
  });
  for (const warning of native.warnings) log.warn(warning);

  const computerUseGate = resolveComputerUseGate({
    hostOverride: options.computerUse,
    workspaceDir: workingDir,
  });
  const browseUseGate = resolveBrowseUseGate({
    hostOverride: options.browseUse,
    workspaceDir: workingDir,
  });
  return {
    directories,
    resolvedRoles,
    discovered,
    resolved,
    skipped,
    computerUseGate,
    browseUseGate,
  };
}

/** Read the package version for MCP serverInfo; never fails the boot. */
export function resolveMcpPackageVersion(): string {
  try {
    const pkgUrl = new URL("../../../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf-8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Compose the MCP instructions from the gates' registered tool families. */
export function buildMcpToolInstructions(
  tools: Record<string, unknown>,
  platformSections: readonly unknown[],
): string {
  const names = Object.keys(tools);
  return [
    buildComputerContext({ tools: names }),
    buildBrowseContext({ tools: names }),
    ...platformSections,
  ].filter((section): section is string => typeof section === "string" && section.length > 0).join("\n\n");
}

/** Structural stdio MCP server surface used by the shared runner. */
export interface McpStdioServer {
  serve(): Promise<void>;
  close(): void;
}

/** Install the stdout guard, serve the MCP server and wire signals. */
export async function serveMcpStdio(
  start: (output: NodeJS.WritableStream) => Promise<McpStdioServer>,
): Promise<void> {
  const guard = installProtocolStdoutGuard();
  const server = await start(guard.stream);
  const interrupt = () => {
    server.close();
    process.stdin.destroy();
    process.exitCode = 130;
  };
  const terminate = () => {
    server.close();
    process.stdin.destroy();
    process.exitCode = 143;
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    await server.serve();
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    server.close();
  }
}

function isDirectEntryPoint(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/** Run an entry's main only when launched directly, with a visible fatal line. */
export function runDirectEntry(options: {
  metaUrl: string;
  label: string;
  main: () => Promise<void>;
}): boolean {
  if (!isDirectEntryPoint(options.metaUrl)) return false;
  void options.main().catch((error: unknown) => {
    process.stderr.write(`[rolebox ${options.label}] fatal: ${formatError(error).message}\n`);
    process.exitCode = 1;
  });
  return true;
}

export const mcpEntryLog = (label: string) => createSubLogger(label);
