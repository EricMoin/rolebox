import { defineCommand } from "citty";
import { loadLock, removeEntryFromLock, removeFromLock } from "../config.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import {
  formatLockEntrySelector,
  isLocalLockEntry,
  isRegistryLockEntry,
  lockEntryIdentityKey,
  lockEntrySourceLabel,
} from "../lock-entries.ts";
import { findDiscoveredLocalRoles, isHarnessRoleboxRoot } from "../local-roles.ts";
import { linkPointsAtPath } from "../fs-utils.ts";
import { escapeErrorForDisplay, escapeForDisplay, sanitizeErrorForDisplay } from "../display-safety.ts";
import type { LockEntry, RegistryLockEntry } from "../types.ts";
import { getRolePath, getSyncTarget } from "../paths.ts";
import {
  existsSync,
  rmSync,
  lstatSync,
  unlinkSync,
  readdirSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";
import { pickInstalledRole } from "../pick.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import {
  assertInteractiveContext,
  confirmDestructiveAction,
  realPrompts,
  type PromptApi,
} from "../support/prompt.ts";

/**
 * Interactive flow for `rolebox uninstall` without a role: pick an installed
 * role, confirm, then uninstall. Returns true when an uninstall was performed,
 * false when the user cancelled. `prompts` is injectable for tests.
 */
export async function uninstallInteractive(
  prompts: PromptApi = realPrompts,
  yes = false,
): Promise<boolean> {
  assertInteractiveContext(
    "uninstall",
    "Pass the role explicitly, e.g. `rolebox uninstall software-architect`.",
  );

  prompts.intro("rolebox uninstall");
  const spec = await pickInstalledRole("Select a role to uninstall:", prompts);
  if (!spec) {
    prompts.cancel("Operation cancelled.");
    return false;
  }

  if (!yes) {
    const confirmed = await prompts.confirm({
      message: `Uninstall "${escapeForDisplay(spec)}"?`,
    });
    if (prompts.isCancel(confirmed) || !confirmed) {
      prompts.cancel("Operation cancelled.");
      return false;
    }
  }

  prompts.outro("Uninstalling…");
  await uninstall(spec);
  return true;
}

/**
 * Collect every sync link across the supported targets (opencode / pi / dsh /
 * codex) whose destination is `rolePath` or lies inside it.
 *
 * This must run BEFORE the role directory is removed: a link's identity is its
 * destination, and once the directory is gone a live-looking link becomes
 * dangling and can no longer be attributed reliably. A missing target directory
 * and an unknown target are both skipped, never errors — cleanup is best-effort.
 */
function collectRoleLinks(rolePath: string): string[] {
  const links: string[] = [];

  for (const platform of PLATFORM_REGISTRY) {
    let syncTarget: string;
    try {
      syncTarget = getSyncTarget(platform.id);
    } catch {
      // Unknown target — nothing to scan.
      continue;
    }

    let names: string[];
    try {
      names = readdirSync(syncTarget);
    } catch {
      // Target directory missing or unreadable — nothing to scan.
      continue;
    }

    for (const name of names) {
      const linkPath = join(syncTarget, name);
      try {
        // Only symlinks are ours; a real directory or file at a target path is
        // the user's (or another tool's) and is never touched.
        if (!lstatSync(linkPath).isSymbolicLink()) continue;
      } catch {
        // Unreadable entry — leave it alone.
        continue;
      }
      if (linkPointsAtPath(linkPath, rolePath)) {
        links.push(linkPath);
      }
    }
  }

  return links;
}

/**
 * Workspaces whose project-scope host artifacts can belong to this role:
 * the workspace containing a local source (`<workspace>/rolebox/<role>`) and
 * the current workspace when its `rolebox/` tree contains the role. Only those
 * workspace-scope native-agent files (managed and fingerprinted) are cleaned.
 */
function collectWorkspaceDirs(roleId: string, rolePath: string): string[] {
  const dirs = new Set<string>();
  const parent = dirname(rolePath);
  if (basename(parent) === "rolebox" && !isHarnessRoleboxRoot(parent)) {
    dirs.add(resolve(dirname(parent)));
  }
  const cwdRolePath = join(process.cwd(), "rolebox", roleId);
  try {
    if (existsSync(cwdRolePath) || lstatSync(cwdRolePath, { throwIfNoEntry: false }) !== undefined) {
      dirs.add(resolve(process.cwd()));
    }
  } catch {
    // Best-effort workspace detection.
  }
  return [...dirs];
}

export async function uninstall(
  spec: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const jsonOutput = options.json === true;
  const parsed = parseRoleSpec(spec);
  const roleId = parsed.roleId;
  const roleLabel = displayRoleSpecPart(spec, roleId);

  const lock = loadLock();
  const allForRole = lock.roles.filter((entry) => entry.role === roleId);
  let entries: LockEntry[];
  if (parsed.registry === "local") {
    entries = allForRole.filter(isLocalLockEntry);
    if (entries.length === 0) {
      entries = allForRole.filter(
        (entry): entry is RegistryLockEntry =>
          isRegistryLockEntry(entry) && entry.registry === "local",
      );
    }
  } else if (parsed.registry !== undefined) {
    entries = allForRole.filter(
      (entry): entry is RegistryLockEntry =>
        isRegistryLockEntry(entry) && entry.registry === parsed.registry,
    );
  } else {
    entries = allForRole;
  }

  if (entries.length === 0) {
    const discovered =
      parsed.registry === undefined || parsed.registry === "local"
        ? findDiscoveredLocalRoles(roleId, { lock })
        : [];
    if (discovered.length > 0) {
      throw new Error(
        `Role '${roleLabel}' is not installed — found an unmanaged local directory at ${discovered.map((role) => escapeForDisplay(role.sourcePath)).join(", ")}; uninstall only removes managed registrations and never deletes authored role directories`,
      );
    }
    throw new Error(`Role '${roleLabel}' is not installed`);
  }

  if (parsed.version !== undefined) {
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
      `Role '${roleLabel}' is installed from more than one source: ${entries.map((e) => escapeForDisplay(lockEntrySourceLabel(e))).join(", ")} — specify one, e.g. 'rolebox uninstall ${escapeForDisplay(example)}'`,
    );
  }

  const entry = entries[0]!;
  const local = isLocalLockEntry(entry);
  const registry = isRegistryLockEntry(entry) ? entry.registry : "local";
  const version = isRegistryLockEntry(entry) ? entry.version : "local";
  let rolePath: string;
  if (isLocalLockEntry(entry)) {
    rolePath = entry.sourcePath;
  } else {
    try {
      rolePath = getRolePath(entry.registry, roleId, entry.version);
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
  }

  // Resolve the links belonging to THIS copy while it is still on disk — a
  // destination can only be attributed reliably while it exists — across every
  // supported target platform, since the role may have been synced to any of
  // them.
  const links = collectRoleLinks(rolePath);
  const workspaceDirs = collectWorkspaceDirs(roleId, rolePath);

  // Host-derived artifacts (native agents, plugin bundles/registrations,
  // settings entries, role skill links) are cleaned while the role directory
  // still exists so link ownership can be resolved. Shared host integration is
  // only removed once no other lock entries remain.
  const entryKey = lockEntryIdentityKey(entry);
  const remainingRoleIds = loadLock().roles
    .filter((candidate) => lockEntryIdentityKey(candidate) !== entryKey)
    .map((candidate) => candidate.role);
  const messages: Array<{ level: "info" | "warn"; message: string }> = [];
  const removedLinks: string[] = [];
  const report = (line: string, level: "info" | "warn" = "info"): void => {
    if (jsonOutput) {
      messages.push({ level, message: line });
      return;
    }
    const safeLine = escapeForDisplay(line);
    if (level === "warn") writeWarningLine(safeLine);
    else writeStdoutLine(safeLine);
  };
  const warn = (line: string): void => {
    if (jsonOutput) messages.push({ level: "warn", message: line });
    else writeWarningLine(line);
  };
  for (const platform of PLATFORM_REGISTRY) {
    const hook = platform.postUninstall;
    if (hook === undefined) continue;
    try {
      await hook({
        roleId,
        rolePath,
        remainingRoleIds,
        ...(workspaceDirs.length > 0 ? { workspaceDirs } : {}),
        report,
      });
    } catch (error) {
      warn(
        `Warning: Failed to clean up ${escapeForDisplay(platform.label)} artifacts: ${escapeErrorForDisplay(error)}`,
      );
    }
  }

  if (!local && existsSync(rolePath)) {
    rmSync(rolePath, { recursive: true, force: true });
  }

  // Best-effort per link: a failed cleanup warns and never aborts the uninstall.
  for (const linkPath of links) {
    try {
      unlinkSync(linkPath);
      removedLinks.push(linkPath);
    } catch {
      warn(`Warning: Failed to clean up symlink: ${escapeForDisplay(linkPath)}`);
    }
  }

  if (local) {
    removeEntryFromLock(entry);
  } else {
    removeFromLock(roleId, entry.registry);
  }

  if (jsonOutput) {
    if (local) {
      writeJson({
        role: roleId,
        source: "local",
        sourcePath: entry.sourcePath,
        spec: `local:${roleId}`,
        status: "uninstalled",
        sourcePreserved: true,
        removedLinks,
        messages,
      });
    } else {
      writeJson({
        role: roleId,
        registry,
        version,
        spec: formatRoleSpec({ registry, roleId, version }),
        status: "uninstalled",
        removedLinks,
        messages,
      });
    }
  } else if (local) {
    writeStdoutLine(
      `✓ Uninstalled local role ${roleLabel} (source preserved at ${escapeForDisplay(entry.sourcePath)})`,
    );
  } else {
    writeStdoutLine(`✓ Uninstalled ${roleLabel}@${escapeForDisplay(version)}`);
  }
}

export default defineCommand({
  meta: {
    name: "uninstall",
    description: "Remove an installed role",
  },
  args: {
    role: {
      type: "positional",
      description: "Role ID to uninstall. Omit for interactive selection",
      required: false,
    },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Skip the confirmation prompt (required when stdin is not a TTY)",
    },
    json: {
      type: "boolean",
      description: "Output the uninstall result as JSON (requires --yes)",
    },
  },
  async run({ args }) {
    const yes = args.yes === true;
    if (!args.role) {
      if (args.json) {
        throw new Error(
          "`rolebox uninstall --json` requires an explicit role specifier so the JSON output stays machine-readable. Use `rolebox uninstall <role> --json --yes`.",
        );
      }
      await uninstallInteractive(undefined, yes);
      return;
    }
    const jsonOutput = args.json === true;
    const confirmed = await confirmDestructiveAction({
      yes,
      message: `Uninstall ${displayRoleSpecPart(args.role, args.role)}?`,
      nonInteractiveMessage: jsonOutput
        ? "`uninstall --json` is non-interactive; re-run with --yes to remove the role."
        : "Uninstall requires an interactive terminal for confirmation. Re-run with --yes to remove the role.",
      ...(jsonOutput ? { isInteractive: () => false } : {}),
    });
    if (!confirmed) return;
    await uninstall(args.role, { json: jsonOutput });
  },
});
