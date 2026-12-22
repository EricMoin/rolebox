import { defineCommand } from "citty";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadLock } from "../config.ts";
import { parseYamlDocument } from "../schemas.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import {
  formatLockEntrySelector,
  isLocalLockEntry,
  isRegistryLockEntry,
  lockEntrySourceLabel,
} from "../lock-entries.ts";
import { findDiscoveredLocalRoles, rolePathsEqual } from "../local-roles.ts";
import type { DiscoveredLocalRole } from "../local-roles.ts";
import type { LocalLockEntry, LockEntry, RegistryLockEntry } from "../types.ts";
import { getSyncTarget, getRolePath, getTargetConfigDir } from "../paths.ts";
import { linkPointsAtPath } from "../fs-utils.ts";
import { computeIntegrity } from "../registry-client.ts";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  sanitizeErrorForDisplay,
} from "../display-safety.ts";
import { pickInstalledRole } from "../pick.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import {
  assertInteractiveContext,
  realPrompts,
  type PromptApi,
} from "../support/prompt.ts";
import { inspectRoleDirectory } from "../role-inspect.ts";
import type { RoleDiagnostic } from "../../role-diagnostics.ts";
import { DEFAULT_FUNCTIONS, RoleMode, ROLE_YAML } from "../../constants.ts";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";
import {
  bold,
  dim,
  green,
  yellow,
  red,
  cyan,
  SYM_OK,
  SYM_FAIL,
  SYM_WARN,
  printHeader,
  printField,
  checkSymlink,
  shortenPath,
} from "../format.ts";

type RawRole = Record<string, unknown>;

interface InfoSubagent {
  name: string;
  description?: string;
  id?: string;
  model?: string;
}

interface InfoJson {
  role: string;
  source: "registry" | "local";
  managed: boolean;
  name?: string;
  description?: string;
  version?: string;
  registry?: string;
  installedAt?: string;
  integrity?: string;
  sourcePath?: string;
  location?: string;
  path: string;
  model?: string;
  mode?: string;
  temperature?: number;
  top_p?: number;
  variant?: string;
  color?: string;
  skills: string[];
  functions: string[];
  disable_functions?: string[];
  subagents: InfoSubagent[];
  prompt?: string;
  prompt_file?: string;
  permission?: unknown;
  tools?: unknown;
  memory?: unknown;
  hooks?: unknown;
  extensions?: unknown;
  graph?: unknown;
  dispatch?: unknown;
  notifications?: unknown;
  copilot?: unknown;
  references?: unknown;
  tool_preload?: unknown;
  auto_activate?: unknown;
  opencode_skills?: unknown;
  exports?: unknown;
  open_roles?: unknown;
  locked?: boolean;
  open?: boolean;
  roleVersion?: string;
  resolution: { passed: boolean; issues: RoleDiagnostic[] };
  /**
   * @deprecated Retained for backward compatibility; populated only when an
   * opencode target is registered.
   */
  sync: { synced: boolean; symlinkValid: boolean };
  syncTargets: Array<{ target: string; label: string; present: boolean; synced: boolean; symlinkValid: boolean; active?: boolean; linkPath: string }>;
  integrityCheck?: { passed: boolean; expected: string; actual: string };
}

export interface InfoOptions {
  /** Harness target whose model catalog and global assets are resolved. */
  target?: string;
}

export async function info(
  spec: string,
  jsonOutput: boolean,
  checkIntegrity: boolean,
  options: InfoOptions = {},
): Promise<void> {
  const parsed = parseRoleSpec(spec);
  const roleId = parsed.roleId;
  const roleLabel = displayRoleSpecPart(spec, roleId);

  // A `registry:role` spec selects that source's copy; `local:role` selects a
  // local registration (or a registry literally named local for compat); a
  // bare role selects the only registered copy and falls back to a read-only
  // unmanaged local role discovered in a runtime-active location.
  const lock = loadLock();
  const allForRole = lock.roles.filter((entry) => entry.role === roleId);
  let entries: LockEntry[];
  let discoveredCandidates: DiscoveredLocalRole[] = [];
  if (parsed.registry === "local") {
    entries = allForRole.filter(isLocalLockEntry);
    if (entries.length === 0) {
      entries = allForRole.filter(
        (entry): entry is RegistryLockEntry =>
          isRegistryLockEntry(entry) && entry.registry === "local",
      );
    }
    if (entries.length === 0) {
      discoveredCandidates = findDiscoveredLocalRoles(roleId, { lock });
    }
  } else if (parsed.registry !== undefined) {
    entries = allForRole.filter(
      (entry): entry is RegistryLockEntry =>
        isRegistryLockEntry(entry) && entry.registry === parsed.registry,
    );
  } else {
    entries = allForRole;
    if (entries.length === 0) {
      discoveredCandidates = findDiscoveredLocalRoles(roleId, { lock });
    }
  }

  if (entries.length > 0 && parsed.version !== undefined) {
    const matching = entries.filter(
      (entry): entry is RegistryLockEntry =>
        isRegistryLockEntry(entry) && entry.version === parsed.version,
    );
    if (matching.length === 0) {
      const versions = entries
        .filter(isRegistryLockEntry)
        .map((entry) => escapeForDisplay(entry.version));
      if (versions.length === 0) {
        throw new Error(
          `Role '${roleLabel}' is a local role and has no versions; remove the @version specifier.`,
        );
      }
      throw new Error(
        `Role '${roleLabel}' is installed at version(s) ${versions.join(", ")}, not requested version '${escapeForDisplay(parsed.version)}'.`,
      );
    }
    entries = matching;
  }

  if (entries.length > 1) {
    const first = entries[0]!;
    const example =
      parsed.version !== undefined && isRegistryLockEntry(first)
        ? formatRoleSpec({ registry: first.registry, roleId, version: parsed.version })
        : formatLockEntrySelector(first);
    throw new Error(
      `Role '${roleLabel}' is installed from more than one source: ${entries.map((e) => escapeForDisplay(lockEntrySourceLabel(e))).join(", ")} — specify one, e.g. 'rolebox info ${escapeForDisplay(example)}'`,
    );
  }

  if (entries.length === 0) {
    if (discoveredCandidates.length === 0) {
      throw new Error(`Role "${roleLabel}" is not installed. Run \`rolebox list\` to see installed roles.`);
    }
    if (parsed.version !== undefined) {
      throw new Error(
        `Role '${roleLabel}' is a local role and has no versions; remove the @version specifier.`,
      );
    }
    if (discoveredCandidates.length > 1) {
      throw new Error(
        `Role '${roleLabel}' has more than one unmanaged local copy: ${discoveredCandidates.map((role) => escapeForDisplay(role.sourcePath)).join(", ")}. Remove the extra copy or inspect it from its workspace.`,
      );
    }
  }

  const entry = entries[0];
  const discovered = discoveredCandidates[0];
  const role = entry?.role ?? discovered!.role;
  const sourceKind: "registry" | "local" = entry
    ? isLocalLockEntry(entry)
      ? "local"
      : "registry"
    : "local";
  const managed = entry !== undefined;
  const registryName = entry && isRegistryLockEntry(entry) ? entry.registry : undefined;
  const version = entry && isRegistryLockEntry(entry) ? entry.version : undefined;
  const installedAt = entry?.installedAt;
  const integrity = entry && isRegistryLockEntry(entry) ? entry.integrity : undefined;
  const sourcePath =
    entry && isLocalLockEntry(entry)
      ? entry.sourcePath
      : discovered?.sourcePath;
  const location = discovered?.location;

  let rolePath: string;
  let rolePathUnavailable = false;
  let rolePathErrorReason = "";
  if (entry === undefined || isLocalLockEntry(entry)) {
    rolePath = sourcePath!;
  } else {
    try {
      rolePath = getRolePath(entry.registry, entry.role, entry.version);
    } catch (err) {
      // A damaged lock can carry an unusable path segment; still show its
      // metadata (escaped) instead of failing the whole command.
      rolePath = "(invalid role path)";
      rolePathUnavailable = true;
      rolePathErrorReason = err instanceof Error ? err.message : String(err);
      writeWarningLine(
        `Warning: cannot resolve the installed path for ${escapeForDisplay(entry.registry)}:${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}: ${escapeErrorForDisplay(err)}`,
      );
    }
  }
  const roleYamlPath = join(rolePath, ROLE_YAML);

  let rawRoleConfig: RawRole = {};
  if (!rolePathUnavailable && existsSync(roleYamlPath)) {
    try {
      rawRoleConfig = parseRoleYaml(readFileSync(roleYamlPath, "utf-8"));
    } catch (err) {
      writeWarningLine(
        `Warning: Failed to load role YAML: ${escapeForDisplay(roleYamlPath)} ${escapeErrorForDisplay(err)}`,
      );
      rawRoleConfig = {};
    }
  }

  // Resolve the effective configuration through the runtime loader/resolvers.
  const inspection = rolePathUnavailable
    ? null
    : await inspectRoleDirectory({
        roleId: role,
        roleDir: rolePath,
        target: options.target,
      });
  const loaded = inspection?.config ?? null;
  const resolved = inspection?.resolved ?? null;

  let resolution: { passed: boolean; issues: RoleDiagnostic[] };
  if (rolePathUnavailable) {
    resolution = {
      passed: false,
      issues: [{
        severity: "error",
        code: "invalid-role-path",
        message: `Cannot resolve the installed role path: ${rolePathErrorReason}`,
      }],
    };
  } else if (inspection !== null) {
    resolution = { passed: inspection.passed, issues: inspection.issues };
  } else {
    resolution = {
      passed: false,
      issues: [{ severity: "error", code: "role-directory-missing", message: `Role directory not found: ${rolePath}` }],
    };
  }

  // Compute sync status for EVERY registered platform — registry-driven, so a
  // new harness is reported here automatically. A local role whose authored
  // source is this target's role path is reported as active (no sync needed).
  const syncTargets = PLATFORM_REGISTRY.map((platform) => {
    const linkPath = join(getSyncTarget(platform.id), role);
    const present = existsSync(getTargetConfigDir(platform.id));
    if (sourceKind === "local" && sourcePath !== undefined) {
      const active = rolePathsEqual(sourcePath, linkPath);
      const sym = checkSymlink(linkPath, role);
      const isLink = sym.exists && sym.isSymlink;
      const pointsAtSource = isLink && linkPointsAtPath(linkPath, sourcePath);
      return {
        target: platform.id,
        label: platform.label,
        present,
        synced: active || pointsAtSource,
        symlinkValid: !active && pointsAtSource && sym.targetExists,
        ...(active ? { active: true } : {}),
        linkPath,
      };
    }
    const sym = checkSymlink(linkPath, role);
    const tSynced = sym.exists && sym.isSymlink;
    return {
      target: platform.id,
      label: platform.label,
      present,
      synced: tSynced,
      symlinkValid: tSynced && sym.targetExists,
      linkPath,
    };
  });
  // opencode remains the backward-compatible top-level `sync` field. When no
  // opencode target is registered it is reported as unsynced — never borrowed
  // from another target's state.
  const opencodeSync = syncTargets.find((t) => t.target === "opencode");
  const synced = opencodeSync?.synced ?? false;
  const symlinkValid = opencodeSync?.symlinkValid ?? false;

  const rawSkills = [
    ...(rawStringArray(rawRoleConfig, "skills") ?? []),
    ...(rawStringArray(rawRoleConfig, "opencode_skills") ?? []),
  ];
  const allSkills = resolved
    ? resolved.skills.map((skill) => skill.name)
    : rawSkills;
  const allFunctions = resolved
    ? resolved.functions.map((fn) => fn.name)
    : rawStringArray(rawRoleConfig, "functions") ?? [...DEFAULT_FUNCTIONS];
  const disableFunctions = loaded
    ? loaded.disable_functions
    : rawStringArray(rawRoleConfig, "disable_functions");
  const subagents: InfoSubagent[] = resolved
    ? resolved.subagents.map((sub) => ({
        name: sub.config.name,
        ...(sub.config.description ? { description: sub.config.description } : {}),
        id: sub.id,
        ...(sub.config.model ? { model: sub.config.model } : {}),
      }))
    : [
        ...rawSubagents(rawRoleConfig),
        ...(rolePathUnavailable ? [] : discoverFileSubagents(rolePath)),
      ];

  const model = loaded ? loaded.model : rawString(rawRoleConfig, "model");
  const mode = loaded
    ? loaded.mode ?? RoleMode.Primary
    : rawString(rawRoleConfig, "mode") ?? RoleMode.Primary;
  const temperature = loaded ? loaded.temperature : rawNumber(rawRoleConfig, "temperature");
  const topP = loaded ? loaded.top_p : rawNumber(rawRoleConfig, "top_p");
  const variant = loaded ? loaded.variant : rawString(rawRoleConfig, "variant");
  const color = loaded ? loaded.color : rawString(rawRoleConfig, "color");
  const name = loaded ? loaded.name : rawString(rawRoleConfig, "name");
  const description = loaded ? loaded.description : rawString(rawRoleConfig, "description");
  const prompt = loaded ? loaded.prompt : rawString(rawRoleConfig, "prompt");
  const promptFile = loaded ? loaded.prompt_file : rawString(rawRoleConfig, "prompt_file");
  const permission = loaded ? loaded.permission : rawRoleConfig.permission;
  const tools = loaded ? loaded.tools : rawRoleConfig.tools;
  const memory = loaded ? loaded.memory : rawRoleConfig.memory;
  const hooks = loaded ? loaded.hooks : rawRoleConfig.hooks;
  const extensions = loaded ? loaded.extensions : rawRoleConfig.extensions;
  const graph = loaded ? loaded.graph : rawRoleConfig.graph;
  const dispatch = loaded ? loaded.dispatch : rawRoleConfig.dispatch;
  const notifications = loaded ? loaded.notifications : rawRoleConfig.notifications;
  const copilot = loaded ? loaded.copilot : rawRoleConfig.copilot;
  const references = loaded ? loaded.references : rawRoleConfig.references;
  const toolPreload = loaded ? loaded.tool_preload : rawStringArray(rawRoleConfig, "tool_preload") ?? rawRoleConfig.tool_preload;
  const autoActivate = loaded ? loaded.auto_activate : rawStringArray(rawRoleConfig, "auto_activate") ?? rawRoleConfig.auto_activate;
  const opencodeSkills = loaded ? loaded.opencode_skills : rawStringArray(rawRoleConfig, "opencode_skills") ?? rawRoleConfig.opencode_skills;
  const exportsField = loaded ? loaded.exports : rawStringArray(rawRoleConfig, "exports") ?? rawRoleConfig.exports;
  const openRoles = loaded ? loaded.open_roles : rawStringArray(rawRoleConfig, "open_roles") ?? rawRoleConfig.open_roles;
  const locked = loaded ? loaded.locked : rawBoolean(rawRoleConfig, "locked");
  const open = loaded ? loaded.open : rawBoolean(rawRoleConfig, "open");
  const roleVersion = loaded ? loaded.version : rawString(rawRoleConfig, "version");

  let integrityResult: { passed: boolean; expected: string; actual: string } | undefined;
  if (checkIntegrity && sourceKind === "registry" && integrity !== undefined) {
    if (rolePathUnavailable || !existsSync(rolePath)) {
      // The check cannot be performed when the installed directory is missing.
      integrityResult = { passed: false, expected: integrity, actual: "" };
    } else {
      let actual: string;
      try {
        actual = await computeIntegrity(rolePath);
      } catch (error) {
        throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
      }
      integrityResult = {
        passed: actual === integrity,
        expected: integrity,
        actual,
      };
    }
  }

  if (jsonOutput) {
    const output: InfoJson = {
      role,
      source: sourceKind,
      managed,
      name,
      description,
      ...(version !== undefined ? { version } : {}),
      ...(registryName !== undefined ? { registry: registryName } : {}),
      ...(installedAt !== undefined ? { installedAt } : {}),
      ...(integrity !== undefined ? { integrity } : {}),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(location !== undefined ? { location } : {}),
      path: rolePath,
      ...(model !== undefined ? { model } : {}),
      mode,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(color !== undefined ? { color } : {}),
      skills: allSkills,
      functions: allFunctions,
      ...(disableFunctions !== undefined ? { disable_functions: disableFunctions } : {}),
      subagents,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(promptFile !== undefined ? { prompt_file: promptFile } : {}),
      ...(permission !== undefined ? { permission } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(memory !== undefined ? { memory } : {}),
      ...(hooks !== undefined ? { hooks } : {}),
      ...(extensions !== undefined ? { extensions } : {}),
      ...(graph !== undefined ? { graph } : {}),
      ...(dispatch !== undefined ? { dispatch } : {}),
      ...(notifications !== undefined ? { notifications } : {}),
      ...(copilot !== undefined ? { copilot } : {}),
      ...(references !== undefined ? { references } : {}),
      ...(toolPreload !== undefined ? { tool_preload: toolPreload } : {}),
      ...(autoActivate !== undefined ? { auto_activate: autoActivate } : {}),
      ...(opencodeSkills !== undefined ? { opencode_skills: opencodeSkills } : {}),
      ...(exportsField !== undefined ? { exports: exportsField } : {}),
      ...(openRoles !== undefined ? { open_roles: openRoles } : {}),
      ...(locked !== undefined ? { locked } : {}),
      ...(open !== undefined ? { open } : {}),
      ...(roleVersion !== undefined ? { roleVersion } : {}),
      resolution,
      sync: { synced, symlinkValid },
      syncTargets: syncTargets.map((t) => ({
        target: t.target,
        label: t.label,
        present: t.present,
        synced: t.synced,
        symlinkValid: t.symlinkValid,
        ...("active" in t && t.active ? { active: true } : {}),
        linkPath: t.linkPath,
      })),
      ...(integrityResult ? { integrityCheck: integrityResult } : {}),
    };
    writeJson(output);
    if (integrityResult && !integrityResult.passed) {
      process.exitCode = 1;
    }
    if (checkIntegrity && !resolution.passed) {
      process.exitCode = 1;
    }
    return;
  }

  // Role header
  writeStdoutLine("");
  writeStdoutLine(`${bold(escapeForDisplay(role))}`);

  // Basic info
  printHeader("Details");
  if (name) printField("Name", escapeForDisplay(name));
  if (description) printField("Description", escapeForDisplay(description));
  if (version !== undefined) printField("Version", escapeForDisplay(version));
  if (registryName !== undefined) printField("Registry", escapeForDisplay(registryName));
  if (sourceKind === "local") {
    printField(
      "Source",
      managed ? "local" : `local (unmanaged${location ? `: ${escapeForDisplay(location)}` : ""})`,
    );
  }
  if (installedAt !== undefined) printField("Installed", escapeForDisplay(installedAt));
  if (integrity !== undefined) printField("Integrity", dim(escapeForDisplay(integrity)));
  printField("Path", escapeForDisplay(shortenPath(rolePath)));

  // Model config
  const hasModelSection =
    model !== undefined ||
    (loaded ? loaded.mode : rawString(rawRoleConfig, "mode")) !== undefined ||
    temperature !== undefined ||
    topP !== undefined ||
    variant !== undefined ||
    color !== undefined;
  if (hasModelSection) {
    printHeader("Model");
    if (model) printField("Model", escapeForDisplay(model));
    printField("Mode", escapeForDisplay(mode));
    if (temperature != null) printField("Temperature", escapeForDisplay(String(temperature)));
    if (topP != null) printField("Top P", escapeForDisplay(String(topP)));
    if (variant) printField("Variant", escapeForDisplay(variant));
    if (color) printField("Color", escapeForDisplay(color));
  }

  // Skills
  if (allSkills.length > 0) {
    printHeader(`Skills (${allSkills.length})`);
    const maxShow = 10;
    const shown = allSkills.slice(0, maxShow);
    for (const skill of shown) {
      writeStdoutLine(`    ${dim("•")} ${escapeForDisplay(skill)}`);
    }
    if (allSkills.length > maxShow) {
      writeStdoutLine(`    ${dim(`... and ${allSkills.length - maxShow} more`)}`);
    }
  }

  // Functions
  printHeader(`Functions (${allFunctions.length})`);
  writeStdoutLine(`    ${allFunctions.map(escapeForDisplay).join(", ")}`);
  if (disableFunctions && disableFunctions.length > 0) {
    writeStdoutLine(`    ${dim("disabled:")} ${disableFunctions.map(escapeForDisplay).join(", ")}`);
  }

  // Subagents
  if (subagents.length > 0) {
    printHeader(`Subagents (${subagents.length})`);
    for (const sub of subagents) {
      const desc = sub.description ? dim(` — ${escapeForDisplay(sub.description)}`) : "";
      const id = sub.id ? dim(` (${escapeForDisplay(sub.id)})`) : "";
      writeStdoutLine(`    ${dim("•")} ${escapeForDisplay(sub.name)}${id}${desc}`);
    }
  }

  // Permissions and tools
  if (permission !== undefined || tools !== undefined) {
    printHeader("Permissions");
    if (permission !== undefined) {
      if (isPlainRecord(permission)) {
        const allow = rawStringArray(permission, "allow");
        const deny = rawStringArray(permission, "deny");
        if (allow !== undefined) printField("Allow", allow.map(escapeForDisplay).join(", ") || dim("(none)"));
        if (deny !== undefined) printField("Deny", deny.map(escapeForDisplay).join(", ") || dim("(none)"));
        if (allow === undefined && deny === undefined) {
          printField("Permission", escapeForDisplay(formatConfigValue(permission)));
        }
      } else {
        printField("Permission", escapeForDisplay(formatConfigValue(permission)));
      }
    }
    if (tools !== undefined) {
      printField("Tools", escapeForDisplay(formatConfigValue(tools)));
    }
  }

  // Other configured role fields
  const allConfigEntries: Array<[string, unknown]> = [
    ["Prompt file", promptFile],
    ["Memory", memory],
    ["Hooks", hooks],
    ["Extensions", extensions],
    ["Graph", graph],
    ["Dispatch", dispatch],
    ["Notifications", notifications],
    ["Copilot", copilot],
    ["References", references],
    ["Tool preload", toolPreload],
    ["Auto-activate", autoActivate],
    ["Locked", locked],
    ["Open", open],
    ["Role version", roleVersion],
  ];
  const configEntries = allConfigEntries.filter(([, value]) => value !== undefined);
  if (configEntries.length > 0) {
    printHeader("Configuration");
    for (const [label, value] of configEntries) {
      printField(label, escapeForDisplay(formatConfigValue(value)));
    }
  }

  // Sync status — per target (opencode, pi, dsh)
  printHeader("Sync");
  for (const t of syncTargets) {
    const label = t.label.padEnd(9);
    if ("active" in t && t.active) {
      writeStdoutLine(`  ${green(SYM_OK)} ${label} Active directory at ${dim(escapeForDisplay(shortenPath(t.linkPath)))}`);
    } else if (t.symlinkValid) {
      writeStdoutLine(`  ${green(SYM_OK)} ${label} Symlinked to ${dim(escapeForDisplay(shortenPath(t.linkPath)))}`);
    } else if (t.synced) {
      writeStdoutLine(`  ${yellow(SYM_WARN)} ${label} symlink exists but target is ${red("missing")}`);
    } else {
      const hint = t.present ? cyan(`rolebox sync ${t.target}`) : dim(escapeForDisplay(`${t.label} not detected`));
      writeStdoutLine(`  ${red(SYM_FAIL)} ${label} Not synced ${dim("—")} ${hint}`);
    }
  }

  // Effective-configuration diagnostics
  if (resolution.issues.length > 0 || checkIntegrity) {
    printHeader("Resolution");
    for (const issue of resolution.issues) {
      const sym = issue.severity === "error" ? red(SYM_FAIL) : yellow(SYM_WARN);
      const asset = issue.asset ? `${dim(escapeForDisplay(issue.asset))}: ` : "";
      writeStdoutLine(
        `  ${sym} ${dim(`[${escapeForDisplay(issue.code)}]`)} ${asset}${escapeForDisplay(issue.message)}`,
      );
    }
    if (checkIntegrity) {
      if (resolution.passed) {
        writeStdoutLine(`  ${green(SYM_OK)} Resolution check ${green("passed")}`);
      } else {
        writeStdoutLine(`  ${red(SYM_FAIL)} Resolution check ${red("FAILED")}`);
      }
    }
  }

  // Integrity check
  if (integrityResult) {
    writeStdoutLine("");
    if (integrityResult.passed) {
      writeStdoutLine(`  ${green(SYM_OK)} Integrity check ${green("passed")}`);
    } else {
      writeStdoutLine(`  ${red(SYM_FAIL)} Integrity check ${red("FAILED")}`);
      writeStdoutLine(`    Expected: ${dim(escapeForDisplay(integrityResult.expected))}`);
      writeStdoutLine(
        `    Actual:   ${dim(integrityResult.actual === "" ? "(role directory missing)" : escapeForDisplay(integrityResult.actual))}`,
      );
      process.exitCode = 1;
    }
  }
  if (checkIntegrity && !resolution.passed) {
    process.exitCode = 1;
  }

  writeStdoutLine("");
}

// ── Helpers ──────────────────────────────────────────────────────

/** Parse role.yaml through the display-safe YAML parser (no source snippets). */
function parseRoleYaml(raw: string): RawRole {
  const parsed = parseYamlDocument(raw);
  return isPlainRecord(parsed) ? parsed : {};
}

function isPlainRecord(value: unknown): value is RawRole {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rawString(raw: RawRole, key: string): string | undefined {
  const value = raw[key];
  return typeof value === "string" ? value : undefined;
}

function rawNumber(raw: RawRole, key: string): number | undefined {
  const value = raw[key];
  return typeof value === "number" ? value : undefined;
}

function rawBoolean(raw: RawRole, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === "boolean" ? value : undefined;
}

function rawStringArray(raw: RawRole, key: string): string[] | undefined {
  const value = raw[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

function rawSubagents(raw: RawRole): InfoSubagent[] {
  const value = raw.subagents;
  if (!Array.isArray(value)) return [];
  return value
    .filter(isPlainRecord)
    .map((entry) => ({
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : "unnamed",
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
    }));
}

function formatConfigValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const json = JSON.stringify(value);
    return json ?? String(value);
  } catch {
    return String(value);
  }
}

function discoverFileSubagents(rolePath: string): InfoSubagent[] {
  const subagentsDir = join(rolePath, "subagents");
  if (!existsSync(subagentsDir)) return [];

  const results: InfoSubagent[] = [];
  try {
    const entries = readdirSync(subagentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subRoleYaml = join(subagentsDir, entry.name, ROLE_YAML);
      if (existsSync(subRoleYaml)) {
        try {
          const config = parseRoleYaml(readFileSync(subRoleYaml, "utf-8"));
          const name = rawString(config, "name") || entry.name;
          const description = rawString(config, "description");
          results.push({ name, ...(description !== undefined ? { description } : {}) });
        } catch (err) {
          writeWarningLine(
            `Warning: Failed to load subagent YAML: ${escapeForDisplay(subRoleYaml)} ${escapeErrorForDisplay(err)}`,
          );
          results.push({ name: entry.name });
        }
      }
    }
  } catch (err) {
    // Best-effort — subagent discovery should not crash info.
    writeWarningLine(
      `Warning: Failed to list subagent directories: ${escapeForDisplay(subagentsDir)} ${escapeErrorForDisplay(err)}`,
    );
  }
  return results;
}

/**
 * Interactive flow for `rolebox info` without a role: pick an installed role
 * and return its composite spec (`registry:role`), or undefined when cancelled.
 * `prompts` is injectable for tests.
 */
export async function infoInteractive(prompts: PromptApi = realPrompts): Promise<string | undefined> {
  assertInteractiveContext(
    "info",
    "Pass the role explicitly, e.g. `rolebox info software-architect`.",
  );

  prompts.intro("rolebox info");
  const picked = await pickInstalledRole("Select a role to inspect:", prompts);
  if (!picked) {
    prompts.cancel("Operation cancelled.");
    return undefined;
  }
  prompts.outro("");
  return picked;
}

export default defineCommand({
  meta: {
    name: "info",
    description: "Show detailed info for an installed role",
  },
  args: {
    role: {
      type: "positional",
      description: "Role ID to inspect. Omit for interactive selection",
      required: false,
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
    check: {
      type: "boolean",
      description: "Verify integrity and effective configuration resolution",
    },
    target: {
      type: "string",
      description: "Harness target whose model catalog and global assets are resolved (default: opencode)",
    },
  },
  async run({ args }) {
    // JSON output must stay machine-readable — an interactive picker would
    // pollute stdout, so require an explicit role in that mode.
    if (!args.role && args.json) {
      throw new Error(
        "`rolebox info --json` requires an explicit role so the JSON output stays machine-readable. Use `rolebox info <role> --json`.",
      );
    }

    let roleId: string | undefined = args.role;
    if (!roleId) {
      roleId = await infoInteractive();
      if (!roleId) return;
    }

    await info(roleId, args.json ?? false, args.check ?? false, {
      target: args.target,
    });
  },
});
