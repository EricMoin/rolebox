import { realpath } from "node:fs/promises";
import { resolve as pathResolve, relative, basename, extname, isAbsolute, sep } from "node:path";
import fg from "fast-glob";
import type { ReferenceEntry, ResolvedReference } from "../types.ts";
import type { ReferenceScope } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { readTextFile, fileExists } from "../utils/fs.ts";
import { toPosixPath } from "../utils/paths.ts";
import { resolveWithinRoot } from "../utils/workspace-path.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { recordRoleDiagnostic } from "../role-diagnostics.ts";

const log = createSubLogger("reference-resolver");

function reportReferenceIssue(
  level: "info" | "warn",
  code: string,
  message: string,
  diagnosticMessage: string,
  details?: Record<string, unknown>,
): void {
  if (recordRoleDiagnostic({ severity: "error", code, message: diagnosticMessage })) return;
  if (level === "warn") {
    if (details === undefined) log.warn(message);
    else log.warn(message, details);
  } else if (details === undefined) {
    log.info(message);
  } else {
    log.info(message, details);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Derive a human-readable name from a reference file path.
 * "theory/core-principles.md" → "theory/core-principles"
 */
function deriveNameFromPath(relPath: string): string {
  // Normalize to forward slashes first so the extension strip and the
  // "references/" prefix regex behave identically on every platform (a
  // Windows-style backslash path would otherwise skip both). The derived name
  // is an identifier, so forward-slash separators are the correct contract.
  const posixPath = toPosixPath(relPath);
  const ext = extname(posixPath);
  const withoutExt = ext ? posixPath.slice(0, -ext.length) : posixPath;
  // Strip leading "references/" prefix if present
  return withoutExt.replace(/^references\//, "");
}

/**
 * Generate a fallback description from a filename.
 * "core-principles" → "Core Principles"
 */
function deriveDescriptionFromName(name: string): string {
  const filename = basename(name);
  return filename
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Extract description from a markdown file's YAML frontmatter.
 * Returns undefined if no frontmatter or no description field. The file is
 * read on every resolution so a hot reload sees edited descriptions.
 */
async function extractFrontmatterDescription(
  filePath: string,
): Promise<string | undefined> {
  try {
    const content = await readTextFile(filePath);
    const { metadata, error } = parseFrontmatter(content);
    if (error !== undefined) {
      log.debug("Failed to parse file frontmatter", { path: filePath, error });
      return undefined;
    }
    if (typeof metadata.description === "string") {
      return metadata.description;
    }
  } catch (err) {
    // File unreadable — skip
    log.debug("Failed to read file", { path: filePath, error: formatError(err) });
  }
  return undefined;
}

/**
 * Verify a resolved file's real path stays inside the declaring root real
 * path. Returns the original (lexical) candidate on success so display paths
 * keep their caller-visible spelling.
 */
async function containedRealPath(rootDir: string, candidate: string): Promise<string | null> {
  try {
    const [rootReal, candidateReal] = await Promise.all([
      realpath(pathResolve(rootDir)),
      realpath(candidate),
    ]);
    const rel = relative(rootReal, candidateReal);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Auto-discover all .md files in a `references/` directory.
 * Returns resolved references with descriptions from frontmatter or auto-generated.
 */
export async function discoverReferences(
  baseDir: string,
  scope: ReferenceScope,
): Promise<ResolvedReference[]> {
  const refsDir = pathResolve(baseDir, "references");
  let matches: string[];

  try {
    matches = await fg("**/*.md", {
      cwd: refsDir,
      absolute: true,
      onlyFiles: true,
    });
  } catch {
    return [];
  }

  // Batch-read all discovered files with Promise.all.
  const resolved = (await Promise.all(
    matches.map(async (filePath) => {
      if ((await containedRealPath(baseDir, filePath)) === null) {
        reportReferenceIssue(
          "warn",
          "reference-path",
          "Skipping reference outside the declaring directory",
          `Skipping reference outside the declaring directory: ${filePath}`,
          { path: filePath },
        );
        return null;
      }
      const relativePath = toPosixPath(relative(baseDir, filePath));
      const name = deriveNameFromPath(relativePath);
      const frontmatterDesc = await extractFrontmatterDescription(filePath);
      const description = frontmatterDesc ?? deriveDescriptionFromName(name);
      return {
        name,
        filePath: toPosixPath(filePath),
        description,
        scope,
        relativePath,
      };
    }),
  )).filter((reference): reference is ResolvedReference => reference !== null);

  // Sort for deterministic output
  resolved.sort((a, b) => a.name.localeCompare(b.name));
  return resolved;
}

/**
 * Resolve explicit reference declarations from role.yaml or SKILL.md frontmatter.
 * Merges with auto-discovered references, with explicit entries taking priority
 * for description overrides.
 */
export async function resolveExplicitReferences(
  declarations: Record<string, string | ReferenceEntry>,
  baseDir: string,
  scope: ReferenceScope,
): Promise<ResolvedReference[]> {
  const resolved: ResolvedReference[] = [];
  if (!isPlainRecord(declarations)) {
    reportReferenceIssue(
      "warn",
      "reference-invalid",
      "Skipping malformed references declaration: expected a mapping",
      "Skipping malformed references declaration: expected a mapping",
    );
    return resolved;
  }

  for (const [key, value] of Object.entries(declarations)) {
    const entry: ReferenceEntry =
      typeof value === "string" ? { path: value } : value;
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.path !== "string" ||
      entry.path.trim() === "" ||
      (entry.description !== undefined && typeof entry.description !== "string")
    ) {
      reportReferenceIssue(
        "warn",
        "reference-invalid",
        `Skipping reference "${key}": invalid declaration`,
        `Skipping reference "${key}": invalid declaration (expected a path string or { path, description })`,
      );
      continue;
    }

    let filePath: string;
    try {
      filePath = resolveWithinRoot(baseDir, entry.path);
    } catch (err) {
      reportReferenceIssue(
        "warn",
        "reference-path",
        `Skipping reference "${key}": path escapes the declaring directory`,
        `Skipping reference "${key}": path "${entry.path}" escapes the declaring directory`,
        { path: entry.path, error: formatError(err) },
      );
      continue;
    }

    try {
      if (!(await fileExists(filePath))) {
        reportReferenceIssue(
          "info",
          "reference-missing",
          `Skipping reference "${key}": file not found at "${entry.path}"`,
          `Reference "${key}": file not found at "${entry.path}" (resolved to ${filePath})`,
        );
        continue;
      }
    } catch (err) {
      log.debug("Failed to check file existence", { path: filePath, error: formatError(err) });
      continue;
    }
    if ((await containedRealPath(baseDir, filePath)) === null) {
      reportReferenceIssue(
        "warn",
        "reference-path",
        `Skipping reference "${key}": path escapes the declaring directory through a symlink`,
        `Skipping reference "${key}": path "${entry.path}" escapes the declaring directory through a symlink`,
        { path: entry.path },
      );
      continue;
    }

    const relativePath = toPosixPath(relative(baseDir, filePath));
    const name = key;
    let description: string;

    if (entry.description) {
      description = entry.description;
    } else {
      const frontmatterDesc = await extractFrontmatterDescription(filePath);
      description = frontmatterDesc ?? deriveDescriptionFromName(name);
    }

    resolved.push({
      name,
      filePath: toPosixPath(filePath),
      description,
      scope,
      relativePath,
    });
  }

  return resolved;
}

/**
 * Resolve all references for a given directory:
 * 1. Auto-discover references/ directory
 * 2. Apply explicit declarations as overrides (for descriptions)
 * 3. Merge with explicit-only entries (files outside references/)
 *
 * Deduplication: explicit entries override auto-discovered ones by filePath.
 */
export async function resolveAllReferences(
  baseDir: string,
  scope: ReferenceScope,
  explicitDeclarations?: Record<string, string | ReferenceEntry>,
): Promise<ResolvedReference[]> {
  const discovered = await discoverReferences(baseDir, scope);

  if (explicitDeclarations === undefined || explicitDeclarations === null) {
    return discovered;
  }
  if (!isPlainRecord(explicitDeclarations)) {
    reportReferenceIssue(
      "warn",
      "reference-invalid",
      "Skipping malformed references declaration: expected a mapping",
      "Skipping malformed references declaration: expected a mapping",
    );
    return discovered;
  }
  if (Object.keys(explicitDeclarations).length === 0) {
    return discovered;
  }

  const explicit = await resolveExplicitReferences(
    explicitDeclarations,
    baseDir,
    scope,
  );

  // Build a map keyed by absolute filePath for deduplication
  const byPath = new Map<string, ResolvedReference>();

  // Key the map on the forward-slash-normalized filePath so discovered refs
  // (fast-glob → forward slashes) and explicit refs (path.resolve → native
  // separators) collapse to the same key on Windows. Without this, the same
  // file would appear twice and the dedup would silently fail.
  for (const ref of discovered) {
    byPath.set(toPosixPath(ref.filePath), ref);
  }

  // Explicit entries override discovered ones (for description enrichment)
  for (const ref of explicit) {
    byPath.set(toPosixPath(ref.filePath), ref);
  }

  const merged = Array.from(byPath.values());
  merged.sort((a, b) => a.name.localeCompare(b.name));
  return merged;
}
