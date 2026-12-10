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
    return resolve(normalizeLinkTarget(readlinkSync(linkPath))) === resolve(targetDir);
  } catch {
    return false;
  }
}

/**
 * Expose a shared skills directory through a plugin-local symlink.
 * Only a symlink is ever created or replaced; a real directory/file is left
 * untouched.
 */
export function ensureSkillsLink(linkPath: string, targetDir: string): void {
  let linkStat: ReturnType<typeof lstatSync> | null = null;
  try {
    linkStat = lstatSync(linkPath);
  } catch {
    linkStat = null;
  }
  if (linkStat === null) {
    createDirSymlink(targetDir, linkPath);
    return;
  }
  if (!linkStat.isSymbolicLink()) return;
  if (linkPointsAt(linkPath, targetDir)) return;
  unlinkSync(linkPath);
  createDirSymlink(targetDir, linkPath);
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

/** Read the `version` field of a package root's package.json. */
export function readPackageVersion(packageRoot: string): string {
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf-8")) as {
    version: string;
  };
  return pkg.version;
}

/** SHA-256 hex digest. */
export function sha256Digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Whether a filesystem entry exists (lstat; throws non-ENOENT errors). */
export function pathExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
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
  try {
    writeFileSync(temporary, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(temporary, filePath);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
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
