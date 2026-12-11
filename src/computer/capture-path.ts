/**
 * Worktree-confined, symlink-rejecting destination checks for screen captures.
 *
 * Captures are written by native helpers, so the path must be validated before
 * the helper runs and the resulting regular file must be tightened through an
 * O_NOFOLLOW descriptor rather than chmod-by-path (which follows symlinks).
 */

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

export class CapturePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapturePathError";
  }
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? (error as { code?: string }).code
    : undefined;
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isEExist(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}

/** True when a path lookup failed because the target does not exist. */
export function isMissingCaptureFileError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

interface CaptureLocation {
  /** Caller-visible absolute path (keeps the worktree lexical prefix). */
  readonly target: string;
  readonly realRoot: string;
  /** Canonical path used for operations (handles a symlinked worktree root). */
  readonly canonicalTarget: string;
  readonly components: readonly string[];
}

function locateCapturePath(worktree: string, path: string): CaptureLocation {
  const root = resolve(worktree);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    throw new CapturePathError(
      `Capture worktree "${worktree}" is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
  for (const base of [root, realRoot]) {
    const inside = relative(base, target);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      continue;
    }
    const components = inside.split(sep);
    return {
      target,
      realRoot,
      canonicalTarget: join(realRoot, ...components),
      components,
    };
  }
  throw new CapturePathError(`Capture path "${path}" escapes the worktree`);
}

function assertDirectoryIdentity(path: string, expectedCanonical: string): void {
  const lst = lstatSync(path);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new CapturePathError(`Capture path component "${path}" is not a regular directory`);
  }
  if (process.platform === "win32") {
    const canonical = realpathSync(path);
    if (canonical.toLowerCase() !== expectedCanonical.toLowerCase()) {
      throw new CapturePathError(`Capture path "${path}" contains a symbolic link`);
    }
    return;
  }
  const fd = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.dev !== lst.dev || stat.ino !== lst.ino) {
      throw new CapturePathError(`Capture path component "${path}" changed while being validated`);
    }
    const canonical = realpathSync(path);
    if (canonical !== expectedCanonical) {
      throw new CapturePathError(`Capture path "${path}" contains a symbolic link`);
    }
  } finally {
    closeSync(fd);
  }
}

function validateExistingChain(location: CaptureLocation): void {
  let current = location.realRoot;
  for (let index = 0; index < location.components.length; index++) {
    const component = location.components[index]!;
    current = join(current, component);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new CapturePathError(
        `Capture path "${location.target}" contains a symbolic link; choose a path without symbolic links below the worktree root`,
      );
    }
    if (stat.isDirectory()) {
      assertDirectoryIdentity(current, current);
    } else if (index < location.components.length - 1) {
      throw new CapturePathError(`Capture path component "${current}" is not a directory`);
    }
  }
}

/** Resolve a capture path and refuse escapes or symlinks below the worktree root. */
export function resolveCapturePath(worktree: string, path: string): string {
  const location = locateCapturePath(worktree, path);
  validateExistingChain(location);
  return location.target;
}

function ensureDirectoryChain(location: CaptureLocation, canonicalDirectory: string): void {
  const inside = relative(location.realRoot, canonicalDirectory);
  if (inside === "") return;
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new CapturePathError(`Capture directory "${canonicalDirectory}" escapes the worktree`);
  }
  let current = location.realRoot;
  for (const component of inside.split(sep)) {
    current = join(current, component);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (!isEExist(error)) throw error;
    }
    assertDirectoryIdentity(current, current);
  }
}

function tightenDirectoryIdentity(path: string, expectedCanonical: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const lst = lstatSync(path);
    if (!stat.isDirectory() || lst.isSymbolicLink() || lst.dev !== stat.dev || lst.ino !== stat.ino) {
      throw new CapturePathError(`Capture directory "${path}" changed while being tightened`);
    }
    if (realpathSync(path) !== expectedCanonical) {
      throw new CapturePathError(`Capture directory "${path}" contains a symbolic link`);
    }
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/**
 * Validate and prepare the destination directory before a capture helper runs.
 * Refuses an existing symlink, non-regular file, or multiply-linked target.
 */
export function prepareCaptureDestination(
  worktree: string,
  targetPath: string,
  tightenExisting = true,
): string {
  const location = locateCapturePath(worktree, targetPath);
  validateExistingChain(location);
  const canonicalParent = dirname(location.canonicalTarget);
  ensureDirectoryChain(location, canonicalParent);
  validateExistingChain(location);
  // Do not tighten the worktree root itself when a custom file sits directly in it.
  if (tightenExisting && canonicalParent !== location.realRoot) {
    tightenDirectoryIdentity(canonicalParent, canonicalParent);
  }

  let stat;
  try {
    stat = lstatSync(location.canonicalTarget);
  } catch (error) {
    if (isEnoent(error)) return location.target;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new CapturePathError(`Capture destination "${location.target}" is a symbolic link`);
  }
  if (!stat.isFile()) {
    throw new CapturePathError(`Capture destination "${location.target}" is not a regular file`);
  }
  if (stat.nlink !== 1) {
    throw new CapturePathError(`Capture destination "${location.target}" has multiple hard links`);
  }
  return location.target;
}

/**
 * Tighten a captured screenshot to 0600 through an O_NOFOLLOW descriptor.
 * Never chmods a path, so a symlink swapped into place cannot redirect the chmod.
 */
export function restrictCaptureFile(worktree: string, targetPath: string): void {
  const location = locateCapturePath(worktree, targetPath);
  resolveCapturePath(worktree, targetPath);
  const canonical = location.canonicalTarget;
  const before = lstatSync(canonical);
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new CapturePathError(`Capture destination "${location.target}" is not a regular file`);
  }
  const flags = constants.O_WRONLY | O_NOFOLLOW;
  const fd = openSync(canonical, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new CapturePathError(`Capture destination "${location.target}" is not a private regular file`);
    }
    const current = lstatSync(canonical);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new CapturePathError(`Capture destination "${location.target}" changed while being opened`);
    }
    // Re-validate the parent chain after opening to catch an intermediate swap.
    resolveCapturePath(worktree, targetPath);
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}
