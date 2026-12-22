import { realpath } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import fg from "fast-glob";
import type { ResolvedReference, ResolvedSkill, SkillMetadata } from "../types.ts";
import { SkillScope, ReferenceScope } from "../constants.ts";
import { resolveAllReferences } from "./reference-resolver.ts";
import { skillDirPath, skillFilePath, toPosixPath, toNativePath } from "../utils/paths.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { parseFrontmatter, validateSkillMetadata } from "./frontmatter.ts";
import { isValidSkillName } from "../utils/skill-name.ts";
import { readTextFile, fileExists } from "../utils/fs.ts";
import { isManagedBuiltinSkillFile } from "../sync/builtin-skills.ts";
import { recordRoleDiagnostic } from "../role-diagnostics.ts";

const log = createSubLogger("skill-resolver");

function reportSkillIssue(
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

interface Candidate {
  scope: ResolvedSkill["scope"];
  pattern: string;
  root: string;
}

// Resolution priority:
//  1. {roleDir}/skills/{name}/SKILL.md  (role-local directory)
//  2. {roleDir}/skills/{name}.md        (role-local single-file)
//  3. {globalSkillsDir}/{name}/SKILL.md (global skills dir, harness-resolved)
//  4. {globalSkillsDir}/{name}.md       (global skills dir, harness-resolved)
function buildCandidates(
  name: string,
  roleDir: string,
  globalSkillsDir: string,
  containmentRoot: string,
): Candidate[] {
  const roleSkillsDir = join(roleDir, "skills");
  return [
    { scope: SkillScope.Rolebox, pattern: skillDirPath(roleSkillsDir, name), root: containmentRoot },
    { scope: SkillScope.Rolebox, pattern: skillFilePath(roleSkillsDir, name), root: containmentRoot },
    { scope: SkillScope.Global, pattern: skillDirPath(globalSkillsDir, name), root: globalSkillsDir },
    { scope: SkillScope.Global, pattern: skillFilePath(globalSkillsDir, name), root: globalSkillsDir },
  ];
}

async function isContainedSkillFile(rootDir: string, filePath: string): Promise<boolean> {
  try {
    const [rootReal, fileReal] = await Promise.all([
      realpath(rootDir),
      realpath(filePath),
    ]);
    const rel = relative(rootReal, fileReal);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Resolve skill names to their file locations using fast-glob.
 *
 * For each skill name the four candidate locations are checked in priority
 * order. The first existing file wins. Skills that cannot be found in any
 * location are logged at info and skipped (no error is thrown).
 *
 * Role-local candidates are located relative to `roleDir` but contained by
 * `containmentRoot` (defaults to `roleDir`). Subagents pass their top-level
 * role directory so a subagent skill may link to a sibling skill inside the
 * same role, while links escaping that directory are still rejected. Global
 * candidates remain contained by `globalSkillsDir`.
 */
export async function resolveSkills(
  skillNames: string[],
  roleDir: string,
  globalSkillsDir: string,
  containmentRoot: string = roleDir,
): Promise<ResolvedSkill[]> {
  if (skillNames.length === 0) return [];

  // Collect all candidate patterns across all skill names for a single batch glob call
  const candidateTasks: { name: string; candidates: Candidate[] }[] = [];
  const seenNames = new Set<string>();
  for (const name of skillNames) {
    if (seenNames.has(name)) continue;
    if (!isValidSkillName(name)) {
      reportSkillIssue(
        "warn",
        "skill-invalid",
        "Skipping invalid skill name",
        `Skipping invalid skill name "${String(name)}"`,
        { name },
      );
      continue;
    }
    seenNames.add(name);
    candidateTasks.push({
      name,
      candidates: buildCandidates(name, roleDir, globalSkillsDir, containmentRoot),
    });
  }
  if (candidateTasks.length === 0) return [];

  // fast-glob only officially supports forward-slash patterns. On win32 the
  // join()-built candidate patterns use backslashes; passing them verbatim
  // makes the static reader return backslash paths (no absolute:true -> no
  // unixify), which then never equal the toPosixPath(candidate.pattern)
  // comparison below. Normalize to forward slashes up front so matchedPaths
  // comes back forward-slash and agrees with the existing comparison. On
  // POSIX toPosixPath is a no-op, so behavior is unchanged there.
  const allPatterns = candidateTasks.flatMap(t => t.candidates.map(c => toPosixPath(c.pattern)));
  let matchedPaths: string[];
  try {
    matchedPaths = await fg(allPatterns, { onlyFiles: true });
  } catch (err) {
    reportSkillIssue(
      "warn",
      "skill-discovery-failed",
      "Skill discovery failed",
      `Skill discovery failed: ${formatError(err).message}`,
      { error: formatError(err) },
    );
    return [];
  }
  const matchSet = new Set(matchedPaths);

  // First pass: determine winner for each skill (fast — no I/O, just Set lookups)
  interface Winner {
    name: string;
    filePath: string;
    scope: ResolvedSkill["scope"];
    root: string;
  }
  const winners: Winner[] = [];
  const notFoundNames: string[] = [];

  for (const { name, candidates } of candidateTasks) {
    let found = false;
    for (const candidate of candidates) {
      // Normalize the join-built pattern to forward slashes so it agrees with
      // fast-glob's always-forward-slash match set on Windows.
      const pattern = toPosixPath(candidate.pattern);
      if (matchSet.has(pattern)) {
        // Store the real filesystem path (native separators on win32), not
        // the glob-normalized pattern: consumers use filePath for actual
        // fs access and path joins (dirname, symlink targets, Pi's
        // resources_discover), which must agree with join-built paths.
        winners.push({
          name,
          filePath: toNativePath(pattern),
          scope: candidate.scope,
          root: candidate.root,
        });
        found = true;
        break;
      }
    }
    if (!found) {
      notFoundNames.push(name);
    }
  }

  // Second pass: read files and resolve references in parallel
  const resolved: ResolvedSkill[] = (await Promise.all(
    winners.map(async ({ name, filePath, scope, root }): Promise<ResolvedSkill | null> => {
      const contained = await isContainedSkillFile(root, filePath);
      const managedBuiltin = !contained
        && scope === SkillScope.Global
        && (await isManagedBuiltinSkillFile(name, globalSkillsDir, filePath));
      if (!contained && !managedBuiltin) {
        reportSkillIssue(
          "warn",
          "skill-path",
          "Skipping skill file that resolves outside its skills directory",
          `Skipping skill "${name}": file resolves outside its skills directory (${filePath})`,
          { name, filePath },
        );
        return null;
      }
      let content: string;
      try {
        content = await readTextFile(filePath);
      } catch (err) {
        // If the file can't be read, keep the skill with empty metadata
        log.debug("Failed to read skill file", { filePath, error: formatError(err) });
        return { name, description: "", scope, filePath, references: [] };
      }
      const { metadata, error: frontmatterError } = parseFrontmatter(content);
      if (frontmatterError !== undefined) {
        reportSkillIssue(
          "warn",
          "skill-frontmatter",
          "Skipping skill with invalid frontmatter",
          `Skipping skill "${name}" (${filePath}): invalid frontmatter: ${frontmatterError}`,
          { name, filePath, error: frontmatterError },
        );
        return null;
      }
      let validMetadata: SkillMetadata;
      try {
        validMetadata = validateSkillMetadata(metadata);
      } catch (err) {
        const formatted = formatError(err);
        reportSkillIssue(
          "warn",
          "skill-frontmatter",
          "Skipping skill with invalid frontmatter",
          `Skipping skill "${name}" (${filePath}): invalid frontmatter: ${formatted.message}`,
          { name, filePath, error: formatted },
        );
        return null;
      }
      const description = validMetadata.description ?? "";
      // Resolve references for this skill from its directory
      const skillDir = dirname(filePath);
      const references: ResolvedReference[] = await resolveAllReferences(
        skillDir,
        ReferenceScope.Skill,
        validMetadata.references,
      );
      return { name, description, scope, filePath, references };
    }),
  )).filter((skill): skill is ResolvedSkill => skill !== null);

  // Log not-found names
  for (const name of notFoundNames) {
    const task = candidateTasks.find(t => t.name === name);
    if (task) {
      const candidatePaths = task.candidates.map(c => c.pattern);
      reportSkillIssue(
        "info",
        "skill-not-found",
        `Skill "${name}" not found. Searched:`,
        `Skill "${name}" not found. Searched: ${candidatePaths.join(", ")}`,
        { candidates: candidatePaths },
      );
    }
  }
  return resolved;
}

/**
 * Read the full SKILL.md content from the resolved skill's file path.
 *
 * @throws If the file cannot be read (e.g. it was deleted since resolution).
 */
export async function loadSkillContent(skill: ResolvedSkill): Promise<string> {
  if (!(await fileExists(skill.filePath))) {
    throw new Error(
      `Skill file not found at "${skill.filePath}" for skill "${skill.name}". ` +
        `The file may have been deleted after resolution.`,
    );
  }

  return readTextFile(skill.filePath);
}
