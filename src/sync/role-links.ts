/**
 * Ownership and cleanup helpers for role symlinks deployed into a sync target.
 *
 * @module
 */

import { lstatSync, readdirSync, readlinkSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Strip the `\\?\` prefix Windows junctions store in front of an absolute target. */
function stripWindowsPrefix(target: string): string {
  return target.startsWith("\\\\?\\") ? target.slice(4) : target;
}

/**
 * Base name of the backup `sync --relink` copies a divergent role directory to:
 * `<role>.backup-<ISO timestamp>`, with `:` and `.` replaced by `-` so Windows
 * accepts the filename.
 */
export function syncBackupBaseName(role: string, date: Date = new Date()): string {
  return `${role}.backup-${date.toISOString().replace(/[:.]/g, "-")}`;
}

/**
 * Whether a directory entry is a rolebox-generated `sync --relink` backup
 * (`<role>.backup-<timestamp>`, with an optional collision suffix `-<n>`).
 * Discovery uses this to exclude backups from unmanaged local roles.
 */
export function isRoleboxSyncBackupName(name: string): boolean {
  return /\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d+)?$/.test(name);
}

function isSameOrInside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Whether a symlink's stored destination resolves to `rootDir` or a path inside
 * it. Works for dangling links (where `realpath`/`stat` cannot resolve the
 * destination) by reading the link target directly.
 */
export function linkTargetIsWithin(linkPath: string, rootDir: string): boolean {
  let stored: string;
  try {
    stored = readlinkSync(linkPath);
  } catch {
    return false;
  }
  const resolvedTarget = resolve(dirname(linkPath), stripWindowsPrefix(stored));
  return isSameOrInside(resolvedTarget, resolve(rootDir));
}

/**
 * Remove dangling symlinks in `targetDir` whose destination lies under
 * `rolesDir` (rolebox's installed-role store). Unrelated dangling symlinks and
 * valid links are left untouched. Best-effort: missing/unreadable target dirs
 * and per-entry failures never throw.
 */
export function removeStaleRoleLinks(targetDir: string, rolesDir: string): number {
  let entries: string[];
  try {
    entries = readdirSync(targetDir);
  } catch {
    return 0;
  }

  let cleaned = 0;
  for (const entry of entries) {
    const fullPath = join(targetDir, entry);
    try {
      const linkStat = lstatSync(fullPath);
      if (!linkStat.isSymbolicLink()) continue;
      try {
        statSync(fullPath);
        continue;
      } catch {
        // Dangling link: remove only when it points into rolebox's role store.
      }
      if (!linkTargetIsWithin(fullPath, rolesDir)) continue;
      unlinkSync(fullPath);
      cleaned++;
    } catch {
      continue;
    }
  }
  return cleaned;
}
