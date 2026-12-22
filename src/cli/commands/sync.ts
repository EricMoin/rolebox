import { defineCommand } from "citty";
import { loadLock } from "../config.ts";
import {
  assertSafePathSegment,
  getSyncTarget,
  getTargetSkillsDir,
  getRolePath,
  getRolesDir,
} from "../paths.ts";
import { syncBuiltinSkills } from "../../sync/builtin-skills.ts";
import { removeStaleRoleLinks, syncBackupBaseName } from "../../sync/role-links.ts";
import { SyncTarget } from "../../constants.ts";
import { scanModelsForTarget } from "../../platform/model-catalog/index.ts";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";
import { findPlaceholderRoles } from "../role-models.ts";
import { formatLockEntrySelector, isLocalLockEntry } from "../lock-entries.ts";
import { rolePathsEqual } from "../local-roles.ts";
import { escapeErrorForDisplay, escapeForDisplay, sanitizeErrorForDisplay } from "../display-safety.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import type { RoleModelEntry } from "../role-models.ts";
import type { LockEntry } from "../types.ts";
import {
  existsSync,
  mkdirSync,
  lstatSync,
  unlinkSync,
  cpSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createDirSymlink } from "../../utils/symlink.ts";

const SYNC_TARGET_IDS = PLATFORM_REGISTRY.map((platform) => platform.id);

function formatTargetList(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join("");
  return `${ids.slice(0, -1).join(", ")}, or ${ids[ids.length - 1]}`;
}

/**
 * Build a filesystem-safe, collision-free backup path beside the target:
 * `<role>.backup-<ISO>`. Colons and dots in the ISO timestamp are replaced
 * with hyphens because Windows forbids `:` in filenames. A numeric suffix is
 * appended on the (astronomically unlikely) millisecond collision so a backup
 * can never overwrite an earlier one.
 */
function makeBackupPath(syncTarget: string, role: string): string {
  const base = syncBackupBaseName(role);
  let backupPath = join(syncTarget, base);
  let n = 1;
  while (existsSync(backupPath)) {
    backupPath = join(syncTarget, `${base}-${n}`);
    n++;
  }
  return backupPath;
}

/**
 * Deploy every locked role into the sync target as a symlink to its shared
 * source.
 *
 * `relink` defaults to `false`: a real (non-symlink) directory at a target
 * path is only reported, never mutated. Passing `relink: true` opts into the
 * destructive reconciliation — the divergent directory is copied to a
 * timestamped backup beside the target BEFORE the original is removed, then
 * the correct symlink is created.
 */
export async function sync(
  target: string,
  relink = false,
  options: { json?: boolean } = {},
): Promise<void> {
  const jsonOutput = options.json === true;
  const messages: Array<{ level: "info" | "warn"; message: string }> = [];
  const out = (line: string): void => {
    if (!jsonOutput) writeStdoutLine(line);
  };
  const syncTarget = getSyncTarget(target);
  const lock = loadLock();

  // One harness target can only hold one directory per role ID. Several
  // registry copies of the same role ID cannot be deployed at once without
  // silently overwriting one another, so refuse before touching the target.
  const byRole = new Map<string, typeof lock.roles>();
  for (const entry of lock.roles) {
    const list = byRole.get(entry.role);
    if (list) list.push(entry);
    else byRole.set(entry.role, [entry]);
  }
  for (const [role, entries] of byRole) {
    if (entries.length < 2) continue;
    const specs = entries
      .map((entry) => escapeForDisplay(formatLockEntrySelector(entry)))
      .join(", ");
    throw new Error(
      `Role '${escapeForDisplay(role)}' is installed from more than one source (${specs}); sync can only deploy one copy per role ID. Remove one with e.g. \`rolebox uninstall ${escapeForDisplay(formatLockEntrySelector(entries[0]!))}\`.`,
    );
  }

  // Validate every lock entry's paths before creating the target directory or
  // touching built-in skills, so a damaged lock cannot leave partial changes.
  const skillsDir = getTargetSkillsDir(target);
  const plans: Array<{
    entry: LockEntry;
    sourcePath: string;
    targetPath: string;
    active: boolean;
  }> = [];
  for (const entry of lock.roles) {
    let sourcePath: string;
    let targetPath: string;
    try {
      assertSafePathSegment(entry.role, "roleId");
      targetPath = join(syncTarget, entry.role);
      sourcePath = isLocalLockEntry(entry)
        ? resolve(entry.sourcePath)
        : getRolePath(entry.registry, entry.role, entry.version);
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
    plans.push({
      entry,
      sourcePath,
      targetPath,
      active: rolePathsEqual(sourcePath, targetPath),
    });
  }

  mkdirSync(syncTarget, { recursive: true });
  syncBuiltinSkills(skillsDir);

  let synced = 0;
  let skipped = 0;
  const activeRoles: { role: string; path: string }[] = [];
  const unlinkedDirs: { role: string; path: string }[] = [];
  const relinkedDirs: { role: string; target: string; backup: string }[] = [];

  for (const { entry, sourcePath, targetPath, active } of plans) {
    const { role } = entry;

    if (!existsSync(sourcePath)) {
      const missingMessage = isLocalLockEntry(entry)
        ? `Warning: source for local role '${escapeForDisplay(role)}' not found at ${escapeForDisplay(sourcePath)}, skipping. Restore the source directory or unregister it with \`rolebox uninstall ${escapeForDisplay(role)} --yes\`.`
        : `Warning: source for '${escapeForDisplay(role)}' not found at ${escapeForDisplay(sourcePath)}, skipping. Try reinstalling: rolebox install ${escapeForDisplay(role)}`;
      writeWarningLine(missingMessage);
      skipped++;
      continue;
    }

    if (active) {
      // The authored local role already sits in this target's rolebox tree.
      // Nothing to link and nothing to change.
      activeRoles.push({ role, path: targetPath });
      continue;
    }

    // lstatSync (not existsSync): existsSync follows symlinks and misses broken ones
    let targetStat;
    try {
      targetStat = lstatSync(targetPath);
    } catch {
      targetStat = null;
    }

    if (targetStat === null) {
      createDirSymlink(sourcePath, targetPath);
      synced++;
    } else if (targetStat.isSymbolicLink()) {
      unlinkSync(targetPath);
      createDirSymlink(sourcePath, targetPath);
      synced++;
    } else if (targetStat.isDirectory()) {
      if (!relink) {
        // Default behavior: report only, never mutate a divergent directory.
        writeWarningLine(
          `Warning: '${escapeForDisplay(targetPath)}' is a regular directory, skipping`,
        );
        unlinkedDirs.push({ role, path: targetPath });
        skipped++;
      } else {
        // Opt-in reconciliation. Copy to a timestamped backup BESIDE the
        // target BEFORE removing the original, so a failed copy leaves the
        // divergent directory fully intact. Record the backup before mutation
        // so a failed removal/symlink still reports where the original lives.
        const backupPath = makeBackupPath(syncTarget, role);
        cpSync(targetPath, backupPath, { recursive: true });
        relinkedDirs.push({ role, target: targetPath, backup: backupPath });
        try {
          rmSync(targetPath, { recursive: true, force: true });
          createDirSymlink(sourcePath, targetPath);
        } catch (error) {
          const roleLabel = escapeForDisplay(role);
          const backupLabel = escapeForDisplay(backupPath);
          writeWarningLine(
            `Warning: failed to relink '${roleLabel}' at ${escapeForDisplay(targetPath)}: ${escapeErrorForDisplay(error)}. The original directory was backed up at ${backupLabel}.`,
          );
          throw new Error(
            `Failed to relink '${roleLabel}'; the original directory was backed up at ${backupLabel}: ${escapeErrorForDisplay(error)}`,
            { cause: sanitizeErrorForDisplay(error) },
          );
        }
        synced++;
      }
    } else {
      writeWarningLine(
        `Warning: '${escapeForDisplay(targetPath)}' is a regular file, skipping`,
      );
      skipped++;
    }
  }

  const cleaned = removeStaleRoleLinks(syncTarget, getRolesDir());

  const parts: string[] = [`Synced ${synced} roles to ${escapeForDisplay(target)}`];
  if (activeRoles.length > 0) parts.push(`${activeRoles.length} active`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (cleaned > 0) parts.push(`${cleaned} cleaned`);
  out(parts.join(", "));

  if (activeRoles.length > 0) {
    out("");
    out("Already active in this target (no sync needed):");
    for (const { role, path } of activeRoles) {
      out(`   ${escapeForDisplay(role)}: ${escapeForDisplay(path)}`);
    }
  }

  // ── Host-owned post-sync/install step ───────────────────────────────
  // A target whose integration needs more than role symlinks declares a
  // `postSync` hook on its platform descriptor (Codex writes its plugin
  // bundle and registers it in `config.toml`). The CLI stays neutral: it asks
  // the descriptor for the target and calls the hook when one is declared.
  const descriptor = PLATFORM_REGISTRY.find((p) => p.id === target);
  const report = (line: string, level: "info" | "warn" = "info"): void => {
    if (jsonOutput) {
      messages.push({ level, message: line });
      return;
    }
    const safeLine = escapeForDisplay(line);
    if (level === "warn") writeWarningLine(safeLine);
    else writeStdoutLine(safeLine);
  };
  await descriptor?.postSync?.({ syncTarget, report });

  // ── Relinked role directories ───────────────────────────────────────
  // Only populated by an explicit `--relink`. The original directory was
  // copied to `backup` before the symlink replaced it, so no local edits are
  // lost. Both paths are reported so the user can find the backup.
  if (relinkedDirs.length > 0) {
    out("");
    out("↻ Relinked divergent role directories:");
    for (const { role, target: tPath, backup } of relinkedDirs) {
      out(`   ${escapeForDisplay(role)}: backup → ${escapeForDisplay(backup)}`);
      out(`   ${escapeForDisplay(role)}: symlink → ${escapeForDisplay(tPath)}`);
    }
  }

  // ── Unlinked role directories ───────────────────────────────────────
  // A regular directory at a target path shadows the shared source, so this
  // role diverges from every other platform and never receives updates.
  // Detection is read-only here; `--relink` performs the reconciliation.
  if (unlinkedDirs.length > 0) {
    out("");
    writeWarningLine("⚠  Role directories not tracked by rolebox detected:");
    for (const { role, path } of unlinkedDirs) {
      writeWarningLine(`   ${escapeForDisplay(role)}: ${escapeForDisplay(path)}`);
    }
    out("");
    out(
      "   These directories are NOT tracked by rolebox and will never receive",
    );
    out(
      "   updates from other platforms. To repair, back up any local changes, then run:",
    );
    out(`   rolebox sync ${target} --relink`);
  }

  // ── Placeholder detection ───────────────────────────────────────────
  // The project cwd contributes opencode's project-level documents: a model
  // declared only in the project must not be reported as unconfigured.
  const availableModels = scanModelsForTarget(target, {
    projectDir: process.cwd(),
  });
  const knownModelIds = availableModels.flatMap((m) =>
    !m.id.includes("/") && m.provider ? [m.id, `${m.provider}/${m.id}`] : [m.id],
  );

  // Scan each synced role for placeholder models
  const rolesWithPlaceholders: { role: string; entries: RoleModelEntry[] }[] = [];

  for (const entry of lock.roles) {
    const roleTargetPath = join(syncTarget, entry.role);
    if (!existsSync(roleTargetPath)) continue;

    const placeholders = findPlaceholderRoles(roleTargetPath, knownModelIds);
    if (placeholders.length > 0) {
      rolesWithPlaceholders.push({ role: entry.role, entries: placeholders });
    }
  }

  if (rolesWithPlaceholders.length > 0) {
    out("");
    writeWarningLine("⚠  Roles with unconfigured models detected:");
    for (const { role, entries } of rolesWithPlaceholders) {
      const models = [...new Set(entries.map((e) => e.model))].map(escapeForDisplay).join(", ");
      writeWarningLine(`   ${escapeForDisplay(role)}: ${models}`);
    }
    out("");
    out("   Run `rolebox config <role-name>` to configure models interactively.");
  }

  if (jsonOutput) {
    writeJson({
      target,
      synced,
      skipped,
      cleaned,
      ...(activeRoles.length > 0 ? { active: activeRoles } : {}),
      relinked: relinkedDirs.map(({ role, target: targetPath, backup }) => ({
        role,
        target: targetPath,
        backup,
      })),
      unlinked: unlinkedDirs.map(({ role, path }) => ({ role, path })),
      placeholderModels: rolesWithPlaceholders.map(({ role, entries }) => ({
        role,
        models: [...new Set(entries.map((entry) => entry.model))],
      })),
      messages,
    });
  }

  if (skipped > 0) {
    process.exitCode = 1;
  }
}

export default defineCommand({
  meta: {
    name: "sync",
    description: `Deploy roles to target tool (${SYNC_TARGET_IDS.join(" | ")})`,
  },
  args: {
    target: {
      type: "positional",
      description: `Sync target: ${formatTargetList(SYNC_TARGET_IDS)} (default: ${SyncTarget.Opencode})`,
      default: SyncTarget.Opencode,
    },
    relink: {
      type: "boolean",
      description:
        "Reconcile divergent real directories: copy each to a timestamped backup beside the target, then replace it with the correct symlink",
    },
    json: {
      type: "boolean",
      description: "Output the sync result as JSON",
    },
  },
  async run({ args }) {
    await sync(args.target, args.relink ?? false, { json: args.json });
  },
});
