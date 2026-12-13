import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve as pathResolve, sep } from "node:path";
import { resolveWithinRoot } from "../utils/workspace-path.ts";
import { subagentIdSlug } from "../utils/subagent-id.ts";

const SAFE_COMPONENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AGENT_DISPLAY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const MAX_NAME_LENGTH = 200;

/** Maximum nested subagent hierarchy depth (top-level child = level 1). */
export const MAX_SUBAGENT_DEPTH = 3;

/** True for a plain YAML/JSON mapping (not an array, Date, Map or class). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** A top-level role ID is a single safe directory-name component. */
export function isValidRoleId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_NAME_LENGTH &&
    id.trim() === id &&
    id !== "." &&
    id !== ".." &&
    !id.includes("--") &&
    SAFE_COMPONENT_RE.test(id)
  );
}

/**
 * Validate a subagent display name and the hierarchical slug derived from it.
 *
 * Display names may contain single spaces (e.g. "Evidence Reader"), but they
 * must remain one safe path component and their slug must not contain the
 * `--` subagent ID separator or any path/traversal characters.
 */
export function isValidAgentName(name: unknown): name is string {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > MAX_NAME_LENGTH ||
    name.trim() !== name ||
    name === "." ||
    name === ".." ||
    name.includes("--") ||
    !AGENT_DISPLAY_NAME_RE.test(name)
  ) {
    return false;
  }
  const slug = subagentIdSlug(name);
  return (
    slug.length > 0 &&
    slug.length <= MAX_NAME_LENGTH &&
    slug !== "." &&
    slug !== ".." &&
    !slug.includes("--") &&
    SAFE_COMPONENT_RE.test(slug)
  );
}

/**
 * Resolve a `prompt_file` relative to its declaring directory, rejecting
 * lexical escapes and symlinks that leave the directory.
 */
export function resolvePromptFilePath(contextDir: string, promptFile: string): string {
  return resolveWithinRoot(contextDir, promptFile);
}

/**
 * True when `candidate` exists and its real path stays strictly inside the
 * real path of `rootDir` (a symlink must not redirect it outside).
 */
export function isRealPathContained(rootDir: string, candidate: string): boolean {
  try {
    const rootReal = realpathSync(pathResolve(rootDir));
    const candidateReal = realpathSync(candidate);
    const rel = relative(rootReal, candidateReal);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}
