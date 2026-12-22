import path from "node:path";
import {
  mkdirSync,
  rmdirSync,
  readdirSync,
  unlinkSync,
  lstatSync,
  existsSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import type { ResolvedRole, ResolvedSkill } from "../types.ts";
import { SkillScope, ROLEBOX_SKILL_PREFIX, SKILL_MD } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { createDirSymlink, createFileSymlink } from "../utils/symlink.ts";
import { isValidSkillName } from "../utils/skill-name.ts";

const log = createSubLogger("sync");

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT";
}

/**
 * Remove one of the generated layouts: a directory link or a wrapper whose
 * sole entry is a SKILL.md link. Ordinary files and folders can use the same
 * name, so the rolebox prefix alone is insufficient.
 */
function removeManagedEntry(entryPath: string, context: Record<string, unknown>): boolean {
  let stat;
  try {
    stat = lstatSync(entryPath);
  } catch (error) {
    if (isEnoent(error)) return true;
    log.warn("Failed to inspect skill entry", { ...context, path: entryPath, error: formatError(error) });
    return false;
  }
  try {
    if (stat.isSymbolicLink()) {
      unlinkSync(entryPath);
      return true;
    }
    if (!stat.isDirectory()) return false;
    const names = readdirSync(entryPath);
    if (names.length !== 1 || names[0] !== SKILL_MD) return false;
    const inner = path.join(entryPath, SKILL_MD);
    if (!lstatSync(inner).isSymbolicLink()) return false;
    unlinkSync(inner);
    rmdirSync(entryPath);
    return true;
  } catch (error) {
    if (isEnoent(error)) return true;
    log.warn("Failed to remove skill entry", { ...context, path: entryPath, error: formatError(error) });
    return false;
  }
}

/**
 * Prepare a symlink target path. Returns "unchanged" when the path already is
 * a symlink to `targetPath` (nothing to create), "ready" when the path may be
 * created, and throws when the existing entry cannot safely be replaced.
 */
function ensureSymlinkTarget(
  symlinkPath: string,
  targetPath: string,
  kind: "directory" | "file",
): "ready" | "unchanged" {
  let stat;
  try {
    stat = lstatSync(symlinkPath);
  } catch (error) {
    if (isEnoent(error)) return "ready";
    throw error;
  }
  if (stat.isSymbolicLink()) {
    const existingTarget = path.resolve(path.dirname(symlinkPath), readlinkSync(symlinkPath));
    if (path.relative(existingTarget, targetPath) === "") return "unchanged";
    unlinkSync(symlinkPath);
  } else if (kind === "file" || !removeManagedEntry(symlinkPath, { target: targetPath })) {
    throw new Error(`Refusing to replace unsafe skill entry: ${symlinkPath}`);
  }
  return "ready";
}

/** Ensure a single-file skill wrapper directory is absent or a managed shell. */
function prepareWrapperDirectory(entryPath: string): boolean {
  let stat;
  try {
    stat = lstatSync(entryPath);
  } catch (error) {
    if (isEnoent(error)) {
      mkdirSync(entryPath, { recursive: true });
      return true;
    }
    log.warn("Failed to inspect skill entry", { path: entryPath, error: formatError(error) });
    return false;
  }
  if (stat.isDirectory()) {
    const unexpected = readdirSync(entryPath).filter(name => name !== SKILL_MD);
    if (unexpected.length > 0) {
      log.warn("Refusing to write into skill directory containing unmanaged files", {
        path: entryPath,
        unexpected,
      });
      return false;
    }
    return true;
  }
  if (!removeManagedEntry(entryPath, {})) {
    log.warn("Refusing to replace unmanaged skill entry", { path: entryPath });
    return false;
  }
  mkdirSync(entryPath, { recursive: true });
  return true;
}

function createSkillEntry(entryPath: string, filePath: string): void {
  const isDirectorySkill = path.basename(filePath).toLowerCase() === SKILL_MD.toLowerCase();
  try {
    if (isDirectorySkill) {
      if (ensureSymlinkTarget(entryPath, path.dirname(filePath), "directory") === "ready") {
        createDirSymlink(path.dirname(filePath), entryPath);
      }
    } else {
      if (!prepareWrapperDirectory(entryPath)) return;
      const innerPath = path.join(entryPath, SKILL_MD);
      if (ensureSymlinkTarget(innerPath, filePath, "file") === "ready") {
        createFileSymlink(filePath, innerPath);
      }
    }
  } catch (err) {
    log.warn("Failed to create skill symlink", { entryPath, filePath, error: formatError(err) });
  }
}

/** Strip the `\\?\` prefix Windows junctions store in front of an absolute target. */
function stripWindowsPrefix(target: string): string {
  return target.startsWith("\\\\?\\") ? target.slice(4) : target;
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const normalizedParent = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return candidate === parent || candidate.startsWith(normalizedParent);
}

/** Whether a symlink's destination is the role directory or lies inside it. */
function linkTargetsRole(linkPath: string, rolePath: string): boolean {
  let roleCanonical = path.resolve(rolePath);
  try {
    roleCanonical = realpathSync(rolePath);
  } catch {
    // The role directory may already be gone; compare against its stored path.
  }
  try {
    const target = realpathSync(linkPath);
    return isSameOrInside(target, roleCanonical) || isSameOrInside(target, path.resolve(rolePath));
  } catch {
    // Dangling or unreadable link: fall back to the stored destination.
  }
  try {
    const stored = stripWindowsPrefix(readlinkSync(linkPath));
    const resolved = path.resolve(path.dirname(linkPath), stored);
    return isSameOrInside(resolved, roleCanonical) || isSameOrInside(resolved, path.resolve(rolePath));
  } catch {
    return false;
  }
}

/**
 * Remove rolebox-managed skill links that expose skills from `rolePath` (a
 * directory link, or a single-file wrapper whose `SKILL.md` link points inside
 * it). Links belonging to other roles and built-in skill links (whose target
 * is the packaged skill source) are left untouched. Best-effort and idempotent:
 * missing directories and already-removed entries are no-ops.
 */
export function removeRoleSkillSymlinks(
  globalSkillsDir: string,
  rolePath: string,
  report?: (line: string, level?: "info" | "warn") => void,
): number {
  let entries: string[];
  try {
    entries = readdirSync(globalSkillsDir);
  } catch (error) {
    if (!isEnoent(error)) {
      report?.(`Warning: Failed to read skills directory ${globalSkillsDir}`, "warn");
    }
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    const entryPath = path.join(globalSkillsDir, entry);
    try {
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        if (!linkTargetsRole(entryPath, rolePath)) continue;
        unlinkSync(entryPath);
        removed++;
        continue;
      }
      if (!stat.isDirectory()) continue;
      const names = readdirSync(entryPath);
      if (names.length !== 1 || names[0] !== SKILL_MD) continue;
      const inner = path.join(entryPath, SKILL_MD);
      if (!lstatSync(inner).isSymbolicLink()) continue;
      if (!linkTargetsRole(inner, rolePath)) continue;
      unlinkSync(inner);
      rmdirSync(entryPath);
      removed++;
    } catch (error) {
      if (isEnoent(error)) continue;
      report?.(`Warning: Failed to clean up role skill link ${entryPath}`, "warn");
    }
  }
  return removed;
}

/** Validate a rolebox-scoped skill and return its existing file path. */
function eligibleSkillFile(skill: ResolvedSkill): string | undefined {
  if (skill.scope !== SkillScope.Rolebox) return undefined;
  if (!isValidSkillName(skill.name)) {
    log.warn("Skipping skill symlink with invalid name", { name: skill.name });
    return undefined;
  }
  if (!existsSync(skill.filePath)) return undefined;
  return path.resolve(skill.filePath);
}

/**
 * Sync rolebox skills into ~/.config/opencode/skills/ for oh-my-openagent discovery.
 *
 * oh-my-openagent's loadSkillsFromDir treats symlinks as directories:
 * it resolves them and looks for SKILL.md inside. So:
 * - Directory skills (with SKILL.md): create symlink to the directory
 * - Single-file skills (.md): create a wrapper directory with SKILL.md symlink inside
 */
export function syncSkillSymlinks(resolvedRoles: ResolvedRole[], globalSkillsDir: string): void {
  const entries = new Map<string, string>();
  const root = path.resolve(globalSkillsDir);
  for (const role of resolvedRoles) {
    for (const skill of role.skills) {
      const filePath = eligibleSkillFile(skill);
      if (filePath !== undefined) {
        entries.set(`${ROLEBOX_SKILL_PREFIX}${skill.name}`, filePath);
      }
    }
    for (const sub of role.subagents) {
      for (const skill of sub.skills) {
        const filePath = eligibleSkillFile(skill);
        if (filePath === undefined) continue;
        const entryName = `${ROLEBOX_SKILL_PREFIX}${sub.id}~${skill.name}`;
        const resolvedEntry = path.resolve(globalSkillsDir, entryName);
        if (path.dirname(resolvedEntry) !== root) {
          log.warn("Skipping skill symlink with unsafe subagent id", { subagentId: sub.id });
          continue;
        }
        entries.set(entryName, filePath);
      }
    }
  }

  // Don't materialize a global skills/ directory when there is nothing to sync
  // and none exists yet — that empty folder is the "mystery" folder users see.
  if (entries.size === 0 && !existsSync(globalSkillsDir)) return;

  try {
    mkdirSync(globalSkillsDir, { recursive: true });
  } catch (err) {
    log.debug("Failed to create directory", { dir: globalSkillsDir, error: formatError(err) });
    return;
  }

  try {
    const existing = readdirSync(globalSkillsDir);
    for (const entry of existing) {
      if (!entry.startsWith(ROLEBOX_SKILL_PREFIX) || entries.has(entry)) continue;
      removeManagedEntry(path.join(globalSkillsDir, entry), { entry });
    }
  } catch (err) {
    log.warn("Failed to read skills directory", { dir: globalSkillsDir, error: formatError(err) });
  }

  for (const [entryName, filePath] of entries) {
    const entryPath = path.resolve(globalSkillsDir, entryName);
    if (path.dirname(entryPath) !== root) {
      log.warn("Skipping skill symlink outside the global skills directory", { entryName });
      continue;
    }
    createSkillEntry(entryPath, filePath);
  }
}
