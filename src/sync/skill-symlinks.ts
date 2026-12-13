import path from "node:path";
import { mkdirSync, rmdirSync, readdirSync, unlinkSync, lstatSync, existsSync, readlinkSync } from "node:fs";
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
 * Remove a rolebox-managed entry without ever deleting an unmanaged directory
 * tree recursively. A directory is only removed when it is empty or contains
 * exactly the managed wrapper `SKILL.md`; anything else is refused and left
 * untouched.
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
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      unlinkSync(entryPath);
      return true;
    }
    const names = readdirSync(entryPath);
    const unexpected = names.filter(name => name !== SKILL_MD);
    if (unexpected.length > 0) {
      log.warn("Refusing to remove skill directory containing unmanaged files", {
        ...context,
        path: entryPath,
        unexpected,
      });
      return false;
    }
    if (names.includes(SKILL_MD)) {
      const inner = path.join(entryPath, SKILL_MD);
      if (lstatSync(inner).isDirectory()) {
        log.warn("Refusing to remove nested skill directory", { ...context, path: inner });
        return false;
      }
      unlinkSync(inner);
    }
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
function ensureSymlinkTarget(symlinkPath: string, targetPath: string): "ready" | "unchanged" {
  let stat;
  try {
    stat = lstatSync(symlinkPath);
  } catch (error) {
    if (isEnoent(error)) return "ready";
    throw error;
  }
  if (stat.isSymbolicLink() && readlinkSync(symlinkPath) === targetPath) return "unchanged";
  if (!removeManagedEntry(symlinkPath, { target: targetPath })) {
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
  if (!removeManagedEntry(entryPath, { path: entryPath })) return false;
  mkdirSync(entryPath, { recursive: true });
  return true;
}

function createSkillEntry(entryPath: string, filePath: string): void {
  const isDirectorySkill = path.basename(filePath).toLowerCase() === SKILL_MD.toLowerCase();
  try {
    if (isDirectorySkill) {
      if (ensureSymlinkTarget(entryPath, path.dirname(filePath)) === "ready") {
        createDirSymlink(path.dirname(filePath), entryPath);
      }
    } else {
      if (!prepareWrapperDirectory(entryPath)) return;
      const innerPath = path.join(entryPath, SKILL_MD);
      if (ensureSymlinkTarget(innerPath, filePath) === "ready") {
        createFileSymlink(filePath, innerPath);
      }
    }
  } catch (err) {
    log.warn("Failed to create skill symlink", { entryPath, filePath, error: formatError(err) });
  }
}

/** Validate a rolebox-scoped skill and return its existing file path. */
function eligibleSkillFile(skill: ResolvedSkill): string | undefined {
  if (skill.scope !== SkillScope.Rolebox) return undefined;
  if (!isValidSkillName(skill.name)) {
    log.warn("Skipping skill symlink with invalid name", { name: skill.name });
    return undefined;
  }
  if (!existsSync(skill.filePath)) return undefined;
  return skill.filePath;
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
      if (!entry.startsWith(ROLEBOX_SKILL_PREFIX)) continue;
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
