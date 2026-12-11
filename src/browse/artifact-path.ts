import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { browseError } from "./types.ts";
import { InsecureCaptureFileError } from "../utils/capture-artifacts.ts";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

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

interface ArtifactLocation {
  readonly root: string;
  readonly canonicalRoot: string;
  /** Caller-visible absolute path (keeps the worktree lexical prefix). */
  readonly target: string;
  /** Canonical path used for filesystem operations (resolves a symlinked worktree root). */
  readonly canonicalTarget: string;
  readonly components: readonly string[];
}

function locateArtifactPath(worktree: string, path: string): ArtifactLocation {
  const root = resolve(worktree);
  const target = resolve(path);
  const inside = relative(root, target);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw browseError("invalid_arguments", "the artifact path escapes the worktree", "Choose a file inside the worktree.");
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch (error) {
    throw browseError(
      "invalid_arguments",
      "the worktree root is not accessible",
      "Check that the worktree exists and is readable.",
      error,
    );
  }
  const components = inside.split(sep);
  return {
    root,
    canonicalRoot,
    target,
    canonicalTarget: join(canonicalRoot, ...components),
    components,
  };
}

function verifyDirectoryIdentity(path: string, expectedCanonical: string): void {
  const lst = lstatSync(path);
  if (lst.isSymbolicLink()) {
    throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
  }
  if (!lst.isDirectory()) {
    throw browseError("invalid_arguments", "the artifact path contains a non-directory component", "Choose a file path whose parent components are directories.");
  }
  if (process.platform === "win32") {
    const canonical = realpathSync(path);
    if (canonical.toLowerCase() !== expectedCanonical.toLowerCase()) {
      throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
    }
    return;
  }
  const fd = openSync(path, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const current = lstatSync(path);
    if (!stat.isDirectory() || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw browseError("invalid_arguments", "the artifact path changed while being validated", "Choose a path inside the worktree and retry.");
    }
    if (realpathSync(path) !== expectedCanonical) {
      throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
    }
  } finally {
    closeSync(fd);
  }
}

/** Refuse artifact paths outside the worktree or through a symbolic link below its root. */
export function checkedArtifactPath(worktree: string, path: string): string {
  const location = locateArtifactPath(worktree, path);
  let current = location.canonicalRoot;
  for (let index = 0; index < location.components.length; index++) {
    current = join(current, location.components[index]!);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isEnoent(error)) break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
    }
    if (stat.isDirectory()) {
      verifyDirectoryIdentity(current, current);
    } else if (index < location.components.length - 1) {
      throw browseError("invalid_arguments", "the artifact path contains a non-directory component", "Choose a file path whose parent components are directories.");
    }
  }
  return location.target;
}

function ensureCanonicalDirectory(location: ArtifactLocation, canonicalDirectory: string): void {
  const inside = relative(location.canonicalRoot, canonicalDirectory);
  if (inside === "") return;
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw browseError("invalid_arguments", "the artifact directory escapes the worktree", "Choose a path inside the worktree.");
  }
  let current = location.canonicalRoot;
  for (const component of inside.split(sep)) {
    current = join(current, component);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (!isEExist(error)) throw error;
    }
    verifyDirectoryIdentity(current, current);
  }
}

function openVerifiedDirectory(directory: string): number | null {
  if (process.platform === "win32") {
    verifyDirectoryIdentity(directory, directory);
    return null;
  }
  const fd = openSync(directory, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const lst = lstatSync(directory);
    if (!stat.isDirectory() || lst.isSymbolicLink() || lst.dev !== stat.dev || lst.ino !== stat.ino) {
      throw browseError("invalid_arguments", "the artifact directory changed while being validated", "Retry the write.");
    }
    if (realpathSync(directory) !== directory) {
      throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Create an artifact directory (if needed) and tighten it to owner-only, without following symlinks below the worktree root. */
export function ensureArtifactDirectory(worktree: string, directory: string): void {
  checkedArtifactPath(worktree, directory);
  const location = locateArtifactPath(worktree, directory);
  ensureCanonicalDirectory(location, location.canonicalTarget);
  checkedArtifactPath(worktree, directory);
  if (process.platform === "win32") return;
  const fd = openVerifiedDirectory(location.canonicalTarget);
  if (fd === null) return;
  try {
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** Write bytes to a validated, symlink-free private artifact file. */
export function writeArtifactFile(worktree: string, path: string, bytes: Uint8Array): void {
  checkedArtifactPath(worktree, path);
  const location = locateArtifactPath(worktree, path);
  const canonicalFile = location.canonicalTarget;
  const canonicalParent = dirname(canonicalFile);
  ensureCanonicalDirectory(location, canonicalParent);
  checkedArtifactPath(worktree, path);
  const parentFd = openVerifiedDirectory(canonicalParent);
  const fileFlags = constants.O_WRONLY | constants.O_CREAT | O_NOFOLLOW;
  const fileFd = openSync(canonicalFile, fileFlags, 0o600);
  try {
    const stat = fstatSync(fileFd);
    if (!stat.isFile() || stat.nlink !== 1) throw new InsecureCaptureFileError();
    // Re-verify that the path still names this exact file and directory after open.
    const current = lstatSync(canonicalFile);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new InsecureCaptureFileError();
    }
    verifyDirectoryIdentity(canonicalParent, canonicalParent);
    if (realpathSync(canonicalFile) !== canonicalFile) {
      throw browseError("invalid_arguments", "the artifact path contains a symbolic link", "Choose a path without symbolic links below the worktree root.");
    }
    if (process.platform !== "win32") fchmodSync(fileFd, 0o600);
    ftruncateSync(fileFd, 0);
    writeFileSync(fileFd, bytes);
  } finally {
    try {
      closeSync(fileFd);
    } finally {
      if (parentFd !== null) closeSync(parentFd);
    }
  }
}
