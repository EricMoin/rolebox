import { realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import type { FunctionMetadata, ResolvedFunction } from "../types.ts";
import { FunctionSource } from "../constants.ts";
import { FrontmatterShapeError, parseFrontmatter, validateFunctionMetadata } from "../resolver/frontmatter.ts";
import { functionPath, toPosixPath } from "../utils/paths.ts";
import type { FunctionCall } from "./parser.ts";
import { createSubLogger, formatError } from "../logger.ts";
import { readTextFile, fileExists } from "../utils/fs.ts";
import { isValidFunctionName } from "./names.ts";
import { recordRoleDiagnostic } from "../role-diagnostics.ts";

const log = createSubLogger("function-resolver");

function reportFunctionIssue(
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

/** True when an existing candidate file's real path stays inside its root. */
async function isContainedExistingFile(rootDir: string, filePath: string): Promise<boolean> {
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
 * Resolve function names to their file locations using fileExists().
 *
 * For each function name, three candidate locations are checked in priority
 * order. The first existing valid file wins. Functions whose body is empty
 * after frontmatter or whose frontmatter is invalid are skipped. Functions
 * that cannot be resolved are logged with the searched paths, and a function
 * whose candidate definitions existed but were all skipped is reported as
 * found-but-skipped rather than not found.
 *
 * Resolution priority:
 *  1. {roleDir}/functions/{name}.md  (role-local)
 *  2. {globalFunctionsDir}/{name}.md (global)
 *  3. {builtinDir}/{name}.md         (built-in)
 */
export async function resolveFunctions(
  names: string[],
  roleDir: string,
  globalFunctionsDir: string,
  builtinDir: string,
): Promise<ResolvedFunction[]> {
  const resolved: ResolvedFunction[] = [];

  for (const name of names) {
    if (!isValidFunctionName(name)) {
      const message = `Skipping invalid function name "${String(name)}"`;
      reportFunctionIssue("warn", "function-invalid", message, message);
      continue;
    }
    const roleFunctionsDir = join(roleDir, "functions");
    const candidates: { source: ResolvedFunction["source"]; root: string; path: string }[] = [
      { source: FunctionSource.RoleLocal, root: roleDir, path: functionPath(roleFunctionsDir, name) },
      { source: FunctionSource.Global, root: globalFunctionsDir, path: functionPath(globalFunctionsDir, name) },
      { source: FunctionSource.BuiltIn, root: builtinDir, path: functionPath(builtinDir, name) },
    ];

    // Parallel existence checks — all three candidates checked concurrently
    const existsResults = await Promise.all(
      candidates.map(c => fileExists(c.path)),
    );

    let matched = false;
    let skippedExistingCandidates = 0;

    for (let i = 0; i < candidates.length; i++) {
      if (!existsResults[i]) {
        continue;
      }
      if (!(await isContainedExistingFile(candidates[i].root, candidates[i].path))) {
        skippedExistingCandidates++;
        reportFunctionIssue(
          "warn",
          "function-path",
          `Skipping function "${name}": file resolves outside its function directory`,
          `Skipping function "${name}": ${candidates[i].path} resolves outside its function directory`,
          { file: candidates[i].path },
        );
        continue;
      }

      let content: string;
      try {
        content = await readTextFile(candidates[i].path);
      } catch (err) {
        skippedExistingCandidates++;
        reportFunctionIssue(
          "warn",
          "function-invalid",
          `Skipping function "${name}": failed to read candidate file`,
          `Skipping function "${name}": failed to read ${candidates[i].path}: ${formatError(err).message}`,
          { file: candidates[i].path, error: formatError(err).message },
        );
        continue;
      }

      const { metadata, body, error: frontmatterError } = parseFrontmatter(content);
      if (frontmatterError !== undefined) {
        skippedExistingCandidates++;
        reportFunctionIssue(
          "warn",
          "function-frontmatter",
          `Skipping function "${name}": invalid frontmatter`,
          `Skipping function "${name}" (${candidates[i].path}): invalid frontmatter: ${frontmatterError}`,
          { file: candidates[i].path, error: frontmatterError },
        );
        continue;
      }

      if (body.trim() === "") {
        skippedExistingCandidates++;
        reportFunctionIssue(
          "warn",
          "function-empty",
          `Skipping function "${name}": candidate body is empty`,
          `Skipping function "${name}" (${candidates[i].path}): candidate body is empty`,
          { file: candidates[i].path },
        );
        continue;
      }

      let m: FunctionMetadata;
      try {
        m = validateFunctionMetadata(metadata);
      } catch (err) {
        skippedExistingCandidates++;
        const reason = err instanceof Error ? err.message : String(err);
        reportFunctionIssue(
          "warn",
          "function-frontmatter",
          `Skipping function "${name}": invalid frontmatter`,
          `Skipping function "${name}" (${candidates[i].path}): invalid frontmatter: ${reason}`,
          { file: candidates[i].path, error: reason },
        );
        continue;
      }
      resolved.push({
        name: m.name ?? name,
        description: m.description ?? "",
        content: body,
        filePath: toPosixPath(candidates[i].path),
        source: candidates[i].source,
        params: m.params,
        phase: m.phase,
        priority: m.priority,
        requires: m.requires,
        produces: m.produces,
        consumes: m.consumes,
        gate: m.gate,
        continue_until: m.continue_until,
        requires_evidence: m.requires_evidence,
        observe: m.observe,
        transitions: m.transitions,
        state_schema_version: m.state_schema_version,
        continue_max: m.continue_max,
        handlers: m.handlers,
      });

      matched = true;
      break;
    }

    if (!matched) {
      const roleFuncDir = join(roleDir, "functions");
      const searched =
        `Searched:\n` +
        `  1. ${functionPath(roleFuncDir, name)}\n` +
        `  2. ${functionPath(globalFunctionsDir, name)}\n` +
        `  3. ${functionPath(builtinDir, name)}`;
      if (skippedExistingCandidates > 0) {
        const message = `Function "${name}" was found but every matching definition was skipped (${skippedExistingCandidates} invalid candidate(s)). ${searched}`;
        reportFunctionIssue("info", "function-not-found", message, message);
      } else {
        const message =
          `Function "${name}" not found. ${searched}\n` +
          `Create the file at any of these locations to enable this function.`;
        reportFunctionIssue("info", "function-not-found", message, message);
      }
    }
  }

  return resolved;
}

/**
 * Apply parameter substitution to a function's content.
 *
 * Replaces `{param_name}` placeholders with values from the activation call.
 * Positional args (from colon syntax) are mapped to param declaration order.
 * Missing params fall back to their declared default values.
 * Unresolved placeholders (no value, no default) are left as-is.
 */
export function applyParams(
  fn: ResolvedFunction,
  call: FunctionCall,
): string {
  if (!fn.params || Object.keys(fn.params).length === 0) {
    return fn.content;
  }

  const paramNames = Object.keys(fn.params);
  const resolved: Record<string, string> = {};

  // Map positional args (_0, _1, ...) to declared param order
  for (let i = 0; i < paramNames.length; i++) {
    const paramName = paramNames[i];
    if (call.args[paramName] !== undefined) {
      // Named arg takes priority
      resolved[paramName] = call.args[paramName];
    } else if (call.args[`_${i}`] !== undefined) {
      // Positional arg by index
      resolved[paramName] = call.args[`_${i}`];
    } else {
      // Fall back to default from frontmatter
      resolved[paramName] = fn.params[paramName];
    }
  }

  let content = fn.content;
  for (const [key, value] of Object.entries(resolved)) {
    if (value !== undefined && value !== "") {
      content = content.replaceAll(`{${key}}`, () => value);
    }
  }

  return content;
}

/**
 * Read a function file and return its validated name/description metadata and
 * body content.
 *
 * @throws If the file cannot be read or its frontmatter is invalid.
 */
export async function loadFunctionContent(
  filePath: string,
): Promise<{
  metadata: Pick<FunctionMetadata, "name"> & { description: string };
  content: string;
}> {
  if (!(await fileExists(filePath))) {
    throw new Error(
      `Function file not found at "${filePath}". ` +
        `The file may have been deleted.`,
    );
  }

  const content = await readTextFile(filePath);
  const { metadata, body, error: frontmatterError } = parseFrontmatter(content);
  if (frontmatterError !== undefined) {
    throw new FrontmatterShapeError([frontmatterError]);
  }
  const validated = validateFunctionMetadata(metadata);

  return {
    metadata: {
      name: validated.name,
      description: validated.description ?? "",
    },
    content: body,
  };
}
