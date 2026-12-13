/**
 * Shared installation file helpers for the host bundle/agent sync adapters.
 *
 * Atomic file replacement, symlink normalization and managed-manifest
 * validation are security-relevant; Codex and Antigravity share one
 * implementation and keep only their host-specific filenames and messages.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDirSymlink } from "../../../utils/symlink.ts";

/** Write pretty JSON with a trailing newline. */
export function writeJsonFile(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

/** Normalize a Windows junction readback path (`\\?\UNC\…` → `\\…`). */
export function normalizeLinkTarget(raw: string): string {
  return raw.replace(/^\\\\\?\\/, "").replace(/^UNC\\/i, "\\\\");
}

/** Whether the existing symlink at `linkPath` already points at `targetDir`. */
export function linkPointsAt(linkPath: string, targetDir: string): boolean {
  try {
    // A relative symlink target is relative to the link's directory, not process.cwd().
    const rawTarget = normalizeLinkTarget(readlinkSync(linkPath));
    return resolve(dirname(linkPath), rawTarget) === resolve(targetDir);
  } catch {
    return false;
  }
}

/** Result of {@link ensureSkillsLink}: a non-symlink entry is preserved and reported. */
export type SkillsLinkStatus = "linked" | "unchanged" | "preserved-non-symlink";

/**
 * Expose a shared skills directory through a plugin-local symlink.
 * Only a symlink is ever created or replaced; a real directory/file is left
 * untouched and reported as `preserved-non-symlink` so callers can warn.
 */
export function ensureSkillsLink(linkPath: string, targetDir: string): SkillsLinkStatus {
  let linkStat: ReturnType<typeof lstatSync> | null = null;
  try {
    linkStat = lstatSync(linkPath);
  } catch {
    linkStat = null;
  }
  if (linkStat === null) {
    createDirSymlink(targetDir, linkPath);
    return "linked";
  }
  if (!linkStat.isSymbolicLink()) return "preserved-non-symlink";
  if (linkPointsAt(linkPath, targetDir)) return "unchanged";
  unlinkSync(linkPath);
  createDirSymlink(targetDir, linkPath);
  return "linked";
}

/** Walk up from a module URL to the package root containing package.json. */
export function resolvePackageRoot(moduleUrl: string): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not resolve the rolebox package root from ${moduleUrl}`);
}

/** Read and validate the `version` field of a package root's package.json. */
export function readPackageVersion(packageRoot: string): string {
  const packagePath = join(packageRoot, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf-8"));
  } catch (error) {
    throw new Error(`Could not read the rolebox package manifest at ${packagePath}`, { cause: error });
  }
  const version = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "version" in parsed
    ? parsed.version
    : undefined;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(`Invalid package version in ${packagePath}`);
  }
  return version;
}

/** SHA-256 hex digest. */
export function sha256Digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** Whether a filesystem entry exists (lstat; throws non-ENOENT errors). */
export function pathExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

export interface ManagedAgentFile {
  name: string;
  sha256: string;
}

/** Whether a managed file still matches its recorded digest. */
export function sameManagedFile(filePath: string, previous: ManagedAgentFile | undefined): boolean {
  try {
    return (
      previous !== undefined &&
      lstatSync(filePath).isFile() &&
      sha256Digest(readFileSync(filePath, "utf-8")) === previous.sha256
    );
  } catch {
    return false;
  }
}

/**
 * Write a 0o600 file atomically via an exclusive temp sibling + rename.
 * Preserves existing permissions policy for generated agent files.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let failed = false;
  try {
    writeFileSync(temporary, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(temporary, filePath);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      // Preserve the original write/rename failure; cleanup is best-effort on that path.
      if (!failed && !hasErrorCode(error, "ENOENT")) throw error;
    }
  }
}

/** Read and validate a host's v1 managed-agent manifest. */
export function readAgentManifest(
  manifestPath: string,
  options: { hostLabel: string; fileNamePattern: RegExp },
): ManagedAgentFile[] {
  const { hostLabel, fileNamePattern } = options;
  if (!pathExists(manifestPath)) return [];
  if (!lstatSync(manifestPath).isFile()) {
    throw new Error(`The ${hostLabel} rolebox agent manifest must be a regular file`);
  }
  const value: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    value.version !== 1 ||
    !("files" in value) ||
    !Array.isArray(value.files)
  ) {
    throw new Error(`Invalid ${hostLabel} rolebox agent manifest`);
  }
  const files: ManagedAgentFile[] = [];
  for (const entry of value.files) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.name !== "string" ||
      !fileNamePattern.test(entry.name) ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      files.some((file) => file.name === entry.name)
    ) {
      throw new Error(`Invalid ${hostLabel} rolebox agent manifest entry`);
    }
    files.push({ name: entry.name, sha256: entry.sha256 });
  }
  return files;
}
