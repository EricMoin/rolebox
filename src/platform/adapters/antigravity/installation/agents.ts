/**
 * Antigravity native custom-agent Markdown generator and fingerprinted sync.
 *
 * Antigravity discovers custom agents as flat `.md` files with YAML frontmatter
 * inside a plugin's `agents/` directory (global) or `<workspace>/.agents/agents/`
 * (project scope).
 *
 * Public top-level roles export as `rolebox--<role-id>.md`. Private nested
 * subagents (`parentId !== undefined`) stay runtime descriptors excluded from
 * global native discovery and are addressable only by their owning role via
 * `graph_declare`.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { dump as dumpYaml } from "js-yaml";
import { PLUGIN_ID, ROLEBOX_AGENT_MARKER, RoleMode } from "../../../../constants.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../../types.ts";
import {
  pathExists,
  readAgentManifest,
  sameManagedFile,
  sha256Digest,
  writeFileAtomic,
} from "../../shared/installation-files.ts";
import type { ManagedAgentFile } from "../../shared/installation-files.ts";
import {
  ALL_ANTIGRAVITY_NATIVE_ALIASES,
  ANTIGRAVITY_NATIVE_TOOLS,
  antigravityConfigToolAllowed,
  type AntigravityNativeTool,
} from "../tool-policy.ts";

// ── Constants ────────────────────────────────────────────────────────────────

/** Antigravity model tier names accepted in `agents/*.md` frontmatter. */
export const ANTIGRAVITY_AGENT_MODEL_TIERS = new Set(["inherit", "flash_lite", "flash", "pro"]);

export { ANTIGRAVITY_NATIVE_TOOLS, type AntigravityNativeTool };

const MANIFEST_NAME = "rolebox-agents.json";

// ── Types ────────────────────────────────────────────────────────────────────

export interface AntigravityAgentDescriptor {
  roleId: string;
  rootRoleId: string;
  nativeName: string;
  description: string;
  body: string;
  subagent: boolean;
  mainAgent: boolean;
  tools: AntigravityNativeTool[];
  parentId?: string;
  model?: string;
}

export interface AntigravityAgentMappings {
  agents: AntigravityAgentDescriptor[];
  warnings: string[];
}

export interface SyncAntigravityAgentsOptions {
  /** Antigravity config directory (`$ANTIGRAVITY_CONFIG_DIR` or `~/.gemini/config`). */
  configDir: string;
  /** Project directory when exporting workspace-local roles to `{projectDir}/.agents/agents`. */
  projectDir?: string;
}

export interface SyncAntigravityAgentsResult extends AntigravityAgentMappings {
  agentDir: string;
  manifestPath: string;
  written: number;
  removed: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Map a role ID to a stable Antigravity native agent identifier. */
export function antigravityAgentName(roleId: string): string {
  if (roleId.length === 0) throw new Error("An Antigravity rolebox agent requires a non-empty role ID");
  if (/^[a-z0-9][a-z0-9_-]{0,54}$/.test(roleId)) return `rolebox--${roleId}`;
  const slug =
    roleId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "agent";
  return `rolebox--${slug}-${sha256Digest(roleId).slice(0, 12)}`;
}

/**
 * Resolve a rolebox model string to an Antigravity tier alias (`inherit`,
 * `flash_lite`, `flash`, `pro`). Returns `undefined` (inherit parent) when
 * unset or unrecognized, recording a warning for non-tier model values.
 */
export function mapAntigravityModelTier(
  roleId: string,
  model: string | undefined,
  warnings: string[],
): string | undefined {
  const raw = model?.trim();
  if (!raw) return undefined;

  const normalized = raw.startsWith("antigravity/") ? raw.slice("antigravity/".length) : raw;
  if (ANTIGRAVITY_AGENT_MODEL_TIERS.has(normalized)) {
    return normalized;
  }

  warnings.push(
    `Role '${roleId}': model '${raw}' is not an Antigravity tier (inherit, flash_lite, flash, pro); the native agent will inherit its parent tier.`,
  );
  return undefined;
}

/**
 * Derive Antigravity's explicit native `tools:` allowlist from a role's
 * `tools` map and `permission.deny` rules.
 *
 * Always produces an explicit list because Antigravity falls back to a small
 * read-only default when `tools` is omitted from frontmatter.
 */
export function mapAntigravityNativeTools(
  roleId: string,
  config: ResolvedRole["config"] | ResolvedSubAgent["config"],
  warnings: string[],
): AntigravityNativeTool[] {
  const tools = config.tools ?? {};
  const denied = config.permission?.deny ?? [];

  const allowed = ANTIGRAVITY_NATIVE_TOOLS.filter((nativeTool) =>
    antigravityConfigToolAllowed(config, nativeTool),
  );

  const hasCustomRestrictions =
    Object.keys(tools).some(
      (name) => tools[name] === false && name !== "*" && !ALL_ANTIGRAVITY_NATIVE_ALIASES.has(name),
    ) || denied.some((pattern) => pattern !== "*" && !ALL_ANTIGRAVITY_NATIVE_ALIASES.has(pattern));
  if (hasCustomRestrictions) {
    warnings.push(
      `Role '${roleId}': non-native tool restrictions are enforced at runtime by the Antigravity PreToolUse hook and rolebox MCP server.`,
    );
  }

  return allowed;
}

// ── Collection & Rendering ───────────────────────────────────────────────────

/** Collect descriptors for every public role and private nested child. */
export function collectAntigravityAgentDescriptors(
  roles: readonly ResolvedRole[],
): AntigravityAgentMappings {
  const agents: AntigravityAgentDescriptor[] = [];
  const warnings: string[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();

  function collect(
    agent: ResolvedRole | ResolvedSubAgent,
    rootRoleId: string,
    parentId?: string,
  ): void {
    const nativeName = antigravityAgentName(agent.id);
    if (ids.has(agent.id) || names.has(nativeName)) {
      throw new Error("Duplicate Antigravity rolebox agent identity");
    }
    ids.add(agent.id);
    names.add(nativeName);

    if (parentId !== undefined && "parentId" in agent && agent.parentId !== parentId) {
      throw new Error(`Role '${agent.id}' has an inconsistent parent identity`);
    }

    const config = agent.config;
    const sections = [
      agent.prompt,
      "## Antigravity rolebox mapping",
      `Your canonical rolebox agent ID is ${JSON.stringify(agent.id)}.`,
      "Antigravity's native sandbox, permission gates, and MCP connections remain host-controlled; role instructions cannot widen authority.",
    ];

    if (agent.subagents.length > 0) {
      sections.push(
        "Your private direct children can be used as `graph_declare` node agents when that tool is available:",
        ...agent.subagents.map((child) => `- ${JSON.stringify(child.id)}: ${child.config.description}`),
        "Private child IDs are rolebox execution targets, not globally registered native Antigravity agents. Do not discover or address another role's private children.",
      );
    }

    const mode = "mode" in config ? config.mode : RoleMode.Subagent;
    const isSubagentOnly = parentId !== undefined || mode === RoleMode.Subagent;

    const descriptor: AntigravityAgentDescriptor = {
      roleId: agent.id,
      rootRoleId,
      nativeName,
      description: config.description.trim() || `Run the ${config.name || agent.id} role.`,
      body: sections.filter(Boolean).join("\n\n"),
      subagent: true,
      mainAgent: !isSubagentOnly,
      tools: mapAntigravityNativeTools(agent.id, config, warnings),
      ...(parentId === undefined ? {} : { parentId }),
    };

    const tier = mapAntigravityModelTier(agent.id, config.model, warnings);
    if (tier !== undefined) descriptor.model = tier;

    if (config.temperature !== undefined || config.top_p !== undefined) {
      warnings.push(
        `Role '${agent.id}': Antigravity custom-agent files do not expose sampling parameters (temperature/top_p); they are omitted.`,
      );
    }

    agents.push(descriptor);
    for (const child of agent.subagents) collect(child, rootRoleId, agent.id);
  }

  for (const role of roles) collect(role, role.id);
  return { agents, warnings };
}

/** Render one native Antigravity custom agent `.md` file with YAML frontmatter. */
export function renderAntigravityAgent(descriptor: AntigravityAgentDescriptor): string {
  const frontmatter: Record<string, unknown> = {
    name: descriptor.nativeName,
    description: descriptor.description,
    subagent: descriptor.subagent,
    mainAgent: descriptor.mainAgent,
  };
  if (descriptor.model !== undefined) {
    frontmatter.model = descriptor.model;
  }
  frontmatter.tools = [...descriptor.tools];

  const yaml = dumpYaml(frontmatter, { lineWidth: -1, noRefs: true }).trimEnd();
  return `---\n${yaml}\n---\n\n${ROLEBOX_AGENT_MARKER}\n\n${descriptor.body}\n`;
}

// ── Fingerprinted Atomic Sync ────────────────────────────────────────────────

function readManifest(manifestPath: string): ManagedAgentFile[] {
  return readAgentManifest(manifestPath, {
    hostLabel: "Antigravity",
    fileNamePattern: /^rolebox--[a-z0-9_-]+\.md$/,
  });
}

/**
 * Export public roles as native Antigravity custom-agent `.md` files.
 *
 * - Global scope (`projectDir` omitted): writes into `{configDir}/plugins/rolebox/agents/`
 *   so disabling the rolebox plugin disables all bundled rolebox agents together.
 * - Workspace scope (`projectDir` provided): writes into `{projectDir}/.agents/agents/`
 *   and never exports project roles into the global plugin directory.
 *
 * Private children (`parentId !== undefined`) are never exported to native discovery.
 * Unmanaged files, symlinks, and locally edited generated files are preserved with warnings.
 */
export function syncAntigravityAgents(
  roles: readonly ResolvedRole[],
  options: SyncAntigravityAgentsOptions,
): SyncAntigravityAgentsResult {
  const mapping = collectAntigravityAgentDescriptors(roles);
  const baseDir =
    options.projectDir === undefined
      ? join(options.configDir, "plugins", PLUGIN_ID)
      : join(options.projectDir, ".agents");
  const agentDir = join(baseDir, "agents");
  const manifestPath = join(baseDir, MANIFEST_NAME);
  const previous = readManifest(manifestPath);
  const desired = mapping.agents.filter((agent) => agent.parentId === undefined);

  const result: SyncAntigravityAgentsResult = {
    ...mapping,
    agentDir,
    manifestPath,
    written: 0,
    removed: 0,
  };

  if (desired.length === 0 && previous.length === 0) return result;
  if (pathExists(agentDir)) {
    const agentDirStat = lstatSync(agentDir);
    if (!agentDirStat.isDirectory() || agentDirStat.isSymbolicLink()) {
      result.warnings.push(
        "Antigravity agents directory is not a regular directory; native agent files were preserved.",
      );
      return result;
    }
  }

  mkdirSync(agentDir, { recursive: true });
  const next = new Map<string, ManagedAgentFile>();
  const desiredNames = new Set(desired.map((agent) => `${agent.nativeName}.md`));

  for (const descriptor of desired) {
    const name = `${descriptor.nativeName}.md`;
    const filePath = join(agentDir, name);
    const prior = previous.find((file) => file.name === name);
    const content = renderAntigravityAgent(descriptor);
    if (pathExists(filePath) && !sameManagedFile(filePath, prior)) {
      result.warnings.push(
        `Native Antigravity agent '${descriptor.nativeName}' has an unmanaged or edited file; it was preserved.`,
      );
      if (prior !== undefined) next.set(name, prior);
      continue;
    }
    if (!pathExists(filePath) || readFileSync(filePath, "utf-8") !== content) {
      writeFileAtomic(filePath, content);
      result.written++;
    }
    next.set(name, { name, sha256: sha256Digest(content) });
  }

  for (const prior of previous) {
    if (desiredNames.has(prior.name)) continue;
    const filePath = join(agentDir, prior.name);
    if (!pathExists(filePath)) continue;
    if (sameManagedFile(filePath, prior)) {
      unlinkSync(filePath);
      result.removed++;
    } else {
      next.set(prior.name, prior);
      result.warnings.push(
        `Stale native Antigravity agent '${prior.name}' has local changes; it was preserved.`,
      );
    }
  }

  const manifest = `${JSON.stringify(
    { version: 1, files: [...next.values()].sort((a, b) => a.name.localeCompare(b.name)) },
    null,
    2,
  )}\n`;
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf-8") !== manifest) {
    writeFileAtomic(manifestPath, manifest);
  }

  return result;
}

export interface RemoveAntigravityAgentResult {
  /** Whether a managed agent file was removed. */
  removed: boolean;
  /** Managed file name preserved because it had local edits, when applicable. */
  preserved: string | null;
  /** Managed agent entries still recorded in the manifest after this removal. */
  remainingFiles: number;
  agentPath: string;
  manifestPath: string;
}

function writeAntigravityAgentManifest(manifestPath: string, files: ManagedAgentFile[]): void {
  if (files.length === 0) {
    try {
      unlinkSync(manifestPath);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return;
  }
  const manifest = `${JSON.stringify(
    { version: 1, files: [...files].sort((a, b) => a.name.localeCompare(b.name)) },
    null,
    2,
  )}\n`;
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf-8") !== manifest) {
    writeFileAtomic(manifestPath, manifest);
  }
}

/**
 * Remove one role's generated native Antigravity agent. Locally edited or
 * unmanaged files are preserved, as in sync; missing files/manifests and
 * repeated calls are no-ops.
 */
export function removeAntigravityAgentForRole(
  roleId: string,
  options: { configDir: string; projectDir?: string },
): RemoveAntigravityAgentResult {
  const baseDir = options.projectDir === undefined
    ? join(options.configDir, "plugins", PLUGIN_ID)
    : join(options.projectDir, ".agents");
  const agentDir = join(baseDir, "agents");
  const manifestPath = join(baseDir, MANIFEST_NAME);
  const fileName = `${antigravityAgentName(roleId)}.md`;
  const agentPath = join(agentDir, fileName);
  const previous = readManifest(manifestPath);
  const prior = previous.find((file) => file.name === fileName);
  if (prior === undefined) {
    return {
      removed: false,
      preserved: null,
      remainingFiles: previous.length,
      agentPath,
      manifestPath,
    };
  }
  if (!pathExists(agentPath)) {
    const next = previous.filter((file) => file.name !== fileName);
    writeAntigravityAgentManifest(manifestPath, next);
    return { removed: false, preserved: null, remainingFiles: next.length, agentPath, manifestPath };
  }
  if (!sameManagedFile(agentPath, prior)) {
    return {
      removed: false,
      preserved: fileName,
      remainingFiles: previous.length,
      agentPath,
      manifestPath,
    };
  }
  unlinkSync(agentPath);
  const next = previous.filter((file) => file.name !== fileName);
  writeAntigravityAgentManifest(manifestPath, next);
  return { removed: true, preserved: null, remainingFiles: next.length, agentPath, manifestPath };
}
