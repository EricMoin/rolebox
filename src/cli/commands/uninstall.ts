import { defineCommand } from "citty";
import * as clack from "@clack/prompts";
import { findInLock, findAllInLock, removeFromLock } from "../config.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import { linkPointsAtPath } from "../fs-utils.ts";
import { escapeErrorForDisplay, escapeForDisplay, sanitizeErrorForDisplay } from "../display-safety.ts";
import type { LockEntry } from "../types.ts";
import { getRolePath, getSyncTarget } from "../paths.ts";
import {
  existsSync,
  rmSync,
  lstatSync,
  unlinkSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { SYNC_TARGET_VALUES } from "../../constants.ts";
import { assertInteractiveContext, pickInstalledRole } from "../pick.ts";
import type { PromptApi } from "../pick.ts";

/**
 * Interactive flow for `rolebox uninstall` without a role: pick an installed
 * role, confirm, then uninstall. Returns true when an uninstall was performed,
 * false when the user cancelled. `prompts` is injectable for tests.
 */
export async function uninstallInteractive(prompts: PromptApi = clack): Promise<boolean> {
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

  const confirmed = await prompts.confirm({
    message: `Uninstall "${escapeForDisplay(spec)}"?`,
  });
  if (prompts.isCancel(confirmed) || !confirmed) {
    prompts.cancel("Operation cancelled.");
    return false;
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

  for (const target of SYNC_TARGET_VALUES) {
    let syncTarget: string;
    try {
      syncTarget = getSyncTarget(target);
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

export async function uninstall(spec: string): Promise<void> {
  const parsed = parseRoleSpec(spec);
  const roleId = parsed.roleId;
  const roleLabel = displayRoleSpecPart(spec, roleId);

  // A `registry:role` spec selects that source's copy; a bare role selects the
  // only installed copy and refuses to guess when several sources provide one.
  const entries = parsed.registry
    ? [findInLock(roleId, parsed.registry)].filter((e): e is LockEntry => e !== undefined)
    : findAllInLock(roleId);

  if (entries.length === 0) {
    throw new Error(`Role '${roleLabel}' is not installed`);
  }

  if (entries.length > 1) {
    throw new Error(
      `Role '${roleLabel}' is installed from more than one source: ${entries.map((e) => escapeForDisplay(e.registry)).join(", ")} — specify one, e.g. 'rolebox uninstall ${escapeForDisplay(formatRoleSpec({ registry: entries[0]!.registry, roleId }))}'`,
    );
  }

  const entry = entries[0];

  const { registry, version } = entry;
  let rolePath: string;
  try {
    rolePath = getRolePath(registry, roleId, version);
  } catch (error) {
    throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
  }

  // Resolve the links belonging to THIS copy while it is still on disk — a
  // destination can only be attributed reliably while it exists — across every
  // supported target platform (opencode / pi / dsh / codex), since the role may
  // have been synced to any of them.
  const links = collectRoleLinks(rolePath);

  if (existsSync(rolePath)) {
    rmSync(rolePath, { recursive: true, force: true });
  }

  // Best-effort per link: a failed cleanup warns and never aborts the uninstall.
  for (const linkPath of links) {
    try {
      unlinkSync(linkPath);
    } catch {
      console.warn("Warning: Failed to clean up symlink:", escapeForDisplay(linkPath));
    }
  }

  removeFromLock(roleId, registry);

  console.log(`✓ Uninstalled ${roleLabel}@${escapeForDisplay(version)}`);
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
  },
  async run({ args }) {
    if (!args.role) {
      await uninstallInteractive();
      return;
    }
    await uninstall(args.role);
  },
});
