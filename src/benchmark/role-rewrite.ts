/**
 * Pure model-route rewriting for materialized git roles.
 *
 * The algorithm is byte-preserving: only top-level (column 0) `model:` lines in
 * files whose basename is exactly `role.yaml` are replaced; every other byte,
 * line ending, executable bit and file is untouched. The same algorithm is
 * mirrored by the rolebox-bench repository's `scripts/roles.mjs`, so keep both
 * copies in lockstep and bump MODEL_REWRITE_VERSION when the algorithm changes.
 */

export const MODEL_REWRITE_VERSION = 1;

/** Plain YAML scalar when the route only uses safe characters; JSON-quoted otherwise. */
export const MODEL_ROUTE_PLAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]*$/;

/** A top-level `model:` key (column 0), optionally with a space/tab separated value. */
const TOP_LEVEL_MODEL_LINE = /^model:(?:[ \t].*)?$/;

export interface RoleModelFile {
  /** POSIX path relative to the role directory. */
  path: string;
  content: Buffer;
  executable: boolean;
}

export interface RoleModelRewriteResult {
  files: RoleModelFile[];
  /** Number of role.yaml files with at least one replaced line. */
  filesChanged: number;
  /** Total number of replaced top-level `model:` lines. */
  linesChanged: number;
  /** Replaced line count per role.yaml path. */
  linesByPath: Map<string, number>;
}

export function roleRoute(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export function yamlScalar(value: string): string {
  return MODEL_ROUTE_PLAIN_PATTERN.test(value) ? value : JSON.stringify(value);
}

function assertRoute(route: string): void {
  if (!route || /[\r\n\0]/.test(route)) {
    throw new Error("The model route is empty or contains characters that cannot be written to role.yaml");
  }
}

/**
 * Rewrite the top-level `model:` lines of one role.yaml buffer.
 *
 * Returns the original buffer unchanged (same object) when the file declares no
 * top-level model line. Throws on non-UTF-8 content or an unusable route; the
 * message never contains role content.
 */
export function rewriteRoleYamlModels(content: Buffer, route: string): { content: Buffer; lines: number } {
  assertRoute(route);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new Error("role.yaml is not valid UTF-8 text");
  }
  const replacement = `model: ${yamlScalar(route)}`;
  let output = "";
  let lines = 0;
  let index = 0;
  while (index < text.length) {
    const newline = text.indexOf("\n", index);
    if (newline === -1) {
      const line = text.slice(index);
      if (TOP_LEVEL_MODEL_LINE.test(line)) {
        output += replacement;
        lines += 1;
      } else {
        output += line;
      }
      index = text.length;
      continue;
    }
    let line = text.slice(index, newline);
    let ending = "\n";
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
      ending = "\r\n";
    }
    if (TOP_LEVEL_MODEL_LINE.test(line)) {
      output += replacement + ending;
      lines += 1;
    } else {
      output += line + ending;
    }
    index = newline + 1;
  }
  if (lines === 0) return { content, lines: 0 };
  return { content: Buffer.from(output, "utf8"), lines };
}

/**
 * Rewrite every role.yaml (root and nested) of a role tree in memory.
 *
 * `route` is the `<provider>/<model>` route of the slot that references the
 * role. Non-role.yaml files and role.yaml files without model lines keep their
 * exact bytes and executable flags.
 */
export function rewriteRoleModels(files: ReadonlyArray<RoleModelFile>, route: string): RoleModelRewriteResult {
  assertRoute(route);
  const rewritten: RoleModelFile[] = [];
  const linesByPath = new Map<string, number>();
  let filesChanged = 0;
  let linesChanged = 0;
  for (const file of files) {
    if (file.path.split("/").pop() !== "role.yaml") {
      rewritten.push(file);
      continue;
    }
    const result = rewriteRoleYamlModels(file.content, route);
    if (result.lines > 0) {
      filesChanged += 1;
      linesChanged += result.lines;
      linesByPath.set(file.path, result.lines);
    }
    rewritten.push(result.lines > 0 ? { ...file, content: result.content } : file);
  }
  return { files: rewritten, filesChanged, linesChanged, linesByPath };
}

/**
 * Throw when a role.yaml declares a top-level string model that the line-based
 * rewrite could not replace (for example a multi-line scalar). The caller
 * supplies the YAML document text parsed with the snapshot's YAML rules.
 */
export function isUnrewritableModel(document: unknown, matchedLines: number): boolean {
  if (matchedLines > 0) return false;
  if (!document || typeof document !== "object" || Array.isArray(document)) return false;
  return typeof (document as Record<string, unknown>).model === "string";
}
