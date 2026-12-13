import { existsSync, lstatSync, mkdirSync, readlinkSync, unlinkSync, type Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SKILL_MD } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { createDirSymlink } from "../utils/symlink.ts";

const skillsRoot = fileURLToPath(new URL("../../skills/", import.meta.url));
const builtinSkills = ["rolebox-config"] as const;
const log = createSubLogger("sync");

function builtinSkillSourceDir(name: string): string | undefined {
  return (builtinSkills as readonly string[]).includes(name)
    ? join(skillsRoot, name)
    : undefined;
}

function normalizeLinkTarget(target: string): string {
  return target.replace(/^\\\\\?\\/, "").replace(/^UNC\\/i, "\\\\");
}

/**
 * Whether `linkPath` is a directory symlink pointing directly at the packaged
 * source directory for the managed built-in skill `name`. Intermediate symlink
 * chains, non-symlink entries, and any other target are rejected.
 */
export function isManagedBuiltinSkillLinkPath(name: string, linkPath: string): boolean {
  const source = builtinSkillSourceDir(name);
  if (source === undefined) return false;
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    const target = normalizeLinkTarget(readlinkSync(linkPath));
    return resolve(dirname(linkPath), target) === resolve(source);
  } catch {
    return false;
  }
}

/**
 * Whether `skillFile` was exposed through the rolebox-managed built-in skill
 * directory link at `<globalSkillsDir>/<name>`. Only the exact managed link is
 * accepted: its real path must equal the packaged built-in source directory and
 * `SKILL.md` must be a regular file inside it (no chained symlink escapes).
 */
export async function isManagedBuiltinSkillFile(
  name: string,
  globalSkillsDir: string,
  skillFile: string,
): Promise<boolean> {
  const source = builtinSkillSourceDir(name);
  if (source === undefined) return false;
  const linkPath = join(globalSkillsDir, name);
  if (resolve(dirname(skillFile)) !== resolve(linkPath)) return false;
  if (basename(skillFile) !== SKILL_MD) return false;
  if (!isManagedBuiltinSkillLinkPath(name, linkPath)) return false;
  try {
    const inner = await lstat(skillFile);
    if (!inner.isFile()) return false;
    const [sourceReal, linkReal, fileReal, sourceFileReal] = await Promise.all([
      realpath(source),
      realpath(linkPath),
      realpath(skillFile),
      realpath(join(source, SKILL_MD)),
    ]);
    return linkReal === sourceReal && fileReal === sourceFileReal;
  } catch {
    return false;
  }
}

/**
 * Expose packaged skills through the host's global discovery directory.
 * Existing files/directories are preserved; directory links are refreshed on
 * upgrades. Failures are logged without preventing installation or host startup.
 */
export function syncBuiltinSkills(globalSkillsDir: string): void {
  for (const name of builtinSkills) {
    const source = join(skillsRoot, name);
    if (!existsSync(join(source, SKILL_MD))) continue;
    const destination = join(globalSkillsDir, name);
    try {
      mkdirSync(globalSkillsDir, { recursive: true });
      let existing: Stats | undefined;
      try {
        existing = lstatSync(destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (existing) {
        if (!existing.isSymbolicLink()) {
          log.warn("Built-in skill destination already exists; leaving it unchanged", { destination });
          continue;
        }
        if (isManagedBuiltinSkillLinkPath(name, destination)) continue;
        unlinkSync(destination);
      }
      createDirSymlink(source, destination);
    } catch (error) {
      log.warn("Failed to sync built-in skill", { destination, error: formatError(error) });
    }
  }
}
