import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { uniqueTmpPath } from "./tmp-path.ts";

/** Why a caller-supplied export path was refused. */
export type WorkspacePathErrorCode =
  | "workspace-root-unavailable"
  | "empty-path"
  | "outside-workspace";

/** A refusal to turn caller input into a path inside the declared root. */
export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = "WorkspacePathError";
    this.code = code;
  }
}

/**
 * Resolve one caller-supplied path against a workspace root.
 *
 * Relative paths resolve from the root and absolute paths are accepted only
 * when they point strictly inside it (the root directory itself is refused as a
 * file target). A `..` segment that escapes the root —
 * and a relative answer that is itself absolute, as Windows drive changes can
 * produce — is refused by name. The nearest existing ancestor's symlinks are
 * resolved as a second gate, so an in-tree symlink cannot redirect the path
 * outside. This remains a path check, not an OS sandbox: a concurrent swap
 * between the check and the write is outside what a lexical/realpath gate can
 * close.
 */
export function resolveWithinRoot(root: string, candidate: string): string {
  if (root.length === 0) {
    throw new WorkspacePathError(
      "workspace-root-unavailable",
      "the tool has no workspace root to resolve the export path against",
    );
  }
  if (candidate.length === 0) {
    throw new WorkspacePathError("empty-path", "the export path is empty");
  }
  const base = resolve(root);
  const full = resolve(base, candidate);
  const rel = relative(base, full);
  if (rel.length === 0) {
    throw new WorkspacePathError(
      "outside-workspace",
      `"${candidate}" resolves to the workspace root itself, not a file path inside it`,
    );
  }
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspacePathError(
      "outside-workspace",
      `"${candidate}" resolves outside the workspace root`,
    );
  }
  // Resolve the nearest existing ancestor's symlinks: a link inside the root
  // must not turn an in-tree path into an out-of-tree file.
  const rootReal = realpathOrResolved(base);
  let probe = full;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let probeReal: string | undefined;
  try {
    probeReal = realpathSync(probe);
  } catch {
    probeReal = undefined;
  }
  if (probeReal !== undefined) {
    const realRel = relative(rootReal, probeReal);
    if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
      throw new WorkspacePathError(
        "outside-workspace",
        `"${candidate}" resolves outside the workspace root through a symlink`,
      );
    }
  }
  return full;
}

/** Resolve the root's real identity when it exists; used by the symlink gate. */
function realpathOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
/**
 * Atomically write `content` to one path inside `root`.
 *
 * Parent directories are created, the bytes land through a unique sibling
 * temp file with owner-only permissions, and the rename replaces the target
 * without a shared fixed `.tmp` name other writers could race.
 */
export function writeFileWithinRoot(
  root: string,
  candidate: string,
  content: string,
  options: { readonly mode?: number } = {},
): string {
  const fullPath = resolveWithinRoot(root, candidate);
  mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
  const temporary = uniqueTmpPath(fullPath);
  let failure: unknown;
  try {
    writeFileSync(temporary, content, {
      encoding: "utf-8",
      mode: options.mode ?? 0o600,
      flag: "wx",
    });
    renameSync(temporary, fullPath);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      if (failure === undefined) throw cleanupError;
      // Preserve the write/rename failure; attach the cleanup failure as its
      // cause so diagnosis is not lost either.
      if (failure instanceof Error && failure.cause === undefined) {
        try {
          Object.defineProperty(failure, "cause", {
            value: cleanupError,
            configurable: true,
            writable: true,
          });
        } catch {
          // Non-extensible thrown value: keep the original failure.
        }
      }
    }
  }
  return fullPath;
}
