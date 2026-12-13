import yaml from "js-yaml";
import type { FunctionMetadata, SkillMetadata } from "../types.ts";

/** Raised when known frontmatter fields have the wrong shape. */
export class FrontmatterShapeError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid frontmatter: ${issues.join("; ")}`);
    this.name = "FrontmatterShapeError";
    this.issues = issues;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function checkStringField(raw: Record<string, unknown>, key: string, issues: string[]): void {
  if (raw[key] !== undefined && typeof raw[key] !== "string") {
    issues.push(`${key} must be a string`);
  }
}

function checkCondition(
  value: unknown,
  path: string,
  issues: string[],
  depth = 0,
): void {
  if (depth > 20) {
    issues.push(`${path} is nested too deeply`);
    return;
  }
  if (typeof value === "string") {
    if (value.trim() === "") issues.push(`${path} must not be empty`);
    return;
  }
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be a condition string or all/any/not object`);
    return;
  }
  const keys = Object.keys(value).filter((key) => key === "all" || key === "any" || key === "not");
  if (keys.length !== 1) {
    issues.push(`${path} must contain exactly one of all/any/not`);
    return;
  }
  const key = keys[0];
  if (key === "not") {
    checkCondition(value.not, `${path}.not`, issues, depth + 1);
    return;
  }
  const list = value[key];
  if (!Array.isArray(list)) {
    issues.push(`${path}.${key} must be an array`);
    return;
  }
  for (let i = 0; i < list.length; i++) {
    checkCondition(list[i], `${path}.${key}[${i}]`, issues, depth + 1);
  }
}

function checkObserveSpec(spec: unknown, path: string, issues: string[]): void {
  if (!isPlainRecord(spec)) {
    issues.push(`${path} must be an object`);
    return;
  }
  if (typeof spec.on !== "string" || spec.on.trim() === "") {
    issues.push(`${path}.on must be a non-empty string`);
  }
  for (const key of ["tool", "inject", "set_evidence", "capture_artifact", "capture_payload_as"]) {
    if (spec[key] !== undefined && typeof spec[key] !== "string") {
      issues.push(`${path}.${key} must be a string`);
    }
  }
  for (const key of ["sync_todos"]) {
    if (spec[key] !== undefined && typeof spec[key] !== "boolean") {
      issues.push(`${path}.${key} must be a boolean`);
    }
  }
  if (spec.when !== undefined) checkCondition(spec.when, `${path}.when`, issues);
  if (spec.when_output !== undefined) {
    if (!isPlainRecord(spec.when_output)) {
      issues.push(`${path}.when_output must be an object`);
    } else {
      for (const key of ["contains", "not_contains"]) {
        const val = spec.when_output[key];
        if (val !== undefined && typeof val !== "string") {
          issues.push(`${path}.when_output.${key} must be a string`);
        }
      }
    }
  }
  if (spec.when_args !== undefined) {
    if (!isPlainRecord(spec.when_args)) {
      issues.push(`${path}.when_args must be an object`);
    } else {
      for (const key of ["match", "not_match"]) {
        const val = spec.when_args[key];
        if (val !== undefined && !isPlainRecord(val)) {
          issues.push(`${path}.when_args.${key} must be an object`);
        }
      }
    }
  }
}

function checkTransition(spec: unknown, path: string, issues: string[]): void {
  if (!isPlainRecord(spec)) {
    issues.push(`${path} must be an object`);
    return;
  }
  checkCondition(spec.when, `${path}.when`, issues);
  for (const key of ["activate", "deactivate"]) {
    if (spec[key] !== undefined && !isStringArray(spec[key])) {
      issues.push(`${path}.${key} must be an array of strings`);
    }
  }
}

function parseReferenceDeclarations(
  value: unknown,
  path: string,
  issues: string[],
): Record<string, string | { path: string; description?: string }> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be a mapping of name to path or {path, description}`);
    return undefined;
  }
  const out: Record<string, string | { path: string; description?: string }> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      if (entry.trim() === "") issues.push(`${path}.${name} path must not be empty`);
      else out[name] = entry;
      continue;
    }
    if (!isPlainRecord(entry) || typeof entry.path !== "string" || entry.path.trim() === "") {
      issues.push(`${path}.${name} must be a path string or an object with a path`);
      continue;
    }
    if (entry.description !== undefined && typeof entry.description !== "string") {
      issues.push(`${path}.${name}.description must be a string`);
      continue;
    }
    out[name] = {
      path: entry.path,
      ...(entry.description === undefined ? {} : { description: entry.description }),
    };
  }
  return out;
}

/**
 * Validate the known SKILL.md frontmatter fields. Unknown keys are preserved
 * for forward compatibility; malformed known fields throw instead of leaking
 * wrong types into runtime consumers.
 */
export function validateSkillMetadata(raw: Record<string, unknown>): SkillMetadata {
  const issues: string[] = [];
  for (const key of ["name", "description", "model", "license", "compatibility"]) {
    checkStringField(raw, key, issues);
  }
  const allowedTools = raw["allowed-tools"];
  if (
    allowedTools !== undefined &&
    typeof allowedTools !== "string" &&
    !isStringArray(allowedTools)
  ) {
    issues.push("allowed-tools must be a string or an array of strings");
  }
  const references = parseReferenceDeclarations(raw.references, "references", issues);
  if (issues.length > 0) throw new FrontmatterShapeError(issues);
  const out: Record<string, unknown> = { ...raw };
  if (references !== undefined) out.references = references;
  return out as SkillMetadata;
}

/**
 * Validate the known function frontmatter fields and normalise scalar
 * parameter defaults to strings.
 */
export function validateFunctionMetadata(raw: Record<string, unknown>): FunctionMetadata {
  const issues: string[] = [];
  for (const key of ["name", "description", "phase", "produces", "consumes", "handlers"]) {
    checkStringField(raw, key, issues);
  }
  if (raw.priority !== undefined && (typeof raw.priority !== "number" || !Number.isFinite(raw.priority))) {
    issues.push("priority must be a finite number");
  }
  for (const key of ["requires", "requires_evidence"]) {
    if (raw[key] !== undefined && !isStringArray(raw[key])) {
      issues.push(`${key} must be an array of strings`);
    }
  }
  for (const key of ["state_schema_version", "continue_max"]) {
    if (raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isFinite(raw[key]))) {
      issues.push(`${key} must be a finite number`);
    }
  }
  if (raw.gate !== undefined) checkCondition(raw.gate, "gate", issues);
  if (raw.continue_until !== undefined) checkCondition(raw.continue_until, "continue_until", issues);

  let params: Record<string, string> | undefined;
  if (raw.params !== undefined) {
    if (!isPlainRecord(raw.params)) {
      issues.push("params must be a mapping of name to scalar default");
    } else {
      params = {};
      for (const [name, value] of Object.entries(raw.params)) {
        if (typeof value === "string") params[name] = value;
        else if (typeof value === "number" || typeof value === "boolean") params[name] = String(value);
        else issues.push(`params.${name} must be a string, number or boolean`);
      }
    }
  }
  if (raw.observe !== undefined) {
    if (!Array.isArray(raw.observe)) issues.push("observe must be an array");
    else raw.observe.forEach((spec, i) => checkObserveSpec(spec, `observe[${i}]`, issues));
  }
  if (raw.transitions !== undefined) {
    if (!Array.isArray(raw.transitions)) issues.push("transitions must be an array");
    else raw.transitions.forEach((spec, i) => checkTransition(spec, `transitions[${i}]`, issues));
  }
  if (issues.length > 0) throw new FrontmatterShapeError(issues);

  const out: Record<string, unknown> = { ...raw };
  if (params !== undefined) out.params = params;
  return out as FunctionMetadata;
}

export interface FrontmatterParseResult {
  /** Parsed frontmatter mapping (empty when absent or malformed). */
  metadata: Record<string, unknown>;
  /** Markdown body after the closing delimiter, or full content when absent. */
  body: string;
  /**
   * Set when frontmatter delimiters were present but the YAML could not be
   * parsed into a mapping. Consumers that require typed metadata must reject
   * (and warn about) this state instead of silently treating it as `{}`.
   */
  error?: string;
}

/** Describe a YAML parse failure without leaking a snippet of user content. */
function describeFrontmatterError(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const reason = (error as { reason?: unknown }).reason;
    const mark = (error as { mark?: { line?: unknown; column?: unknown } }).mark;
    if (typeof reason === "string") {
      const where = mark && typeof mark.line === "number" && typeof mark.column === "number"
        ? ` (line ${mark.line + 1}, column ${mark.column + 1})`
        : "";
      return `invalid YAML frontmatter: ${reason.replace(/[\u0000-\u001f\u007f]/g, " ")}${where}`;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return `invalid YAML frontmatter: ${message.split("\n")[0] ?? "parse error"}`.replace(/[\u0000-\u001f\u007f]/g, " ");
}

/**
 * Parse YAML frontmatter from markdown content.
 *
 * Frontmatter is delimited by `---` lines at the very start of the file.
 *
 * @returns `metadata` — parsed frontmatter keys (empty object if none/invalid)
 *          `body`    — everything after the closing `---` (or the entire
 *                      content when no frontmatter is present).
 *          `error`   — present when frontmatter YAML is syntactically invalid
 *                      or not a mapping; callers must decide warn/reject.
 *
 * @remarks This only parses YAML and returns the raw mapping. Callers must
 * run {@link validateSkillMetadata} or {@link validateFunctionMetadata}
 * before using typed metadata fields.
 */
const DELIMITER_LINE_RE = /^---[ \t]*$/;

export function parseFrontmatter(content: string): FrontmatterParseResult {
  // Normalize Windows CRLF line endings to LF. git's `core.autocrlf` on
  // Windows checks out .md files with CRLF, which would otherwise break the
  // delimiter-line matching and leave stray `\r` chars in the body.
  content = content.replace(/\r\n/g, "\n");

  const trimmed = content.trimStart();
  const firstNewline = trimmed.indexOf("\n");
  const openingLine = firstNewline === -1 ? trimmed : trimmed.slice(0, firstNewline);
  if (!DELIMITER_LINE_RE.test(openingLine)) {
    return { metadata: {}, body: content };
  }
  if (firstNewline === -1) {
    return { metadata: {}, body: content };
  }

  let lineStart = firstNewline + 1;
  while (lineStart <= trimmed.length) {
    const nextNewline = trimmed.indexOf("\n", lineStart);
    const lineEnd = nextNewline === -1 ? trimmed.length : nextNewline;
    const line = trimmed.slice(lineStart, lineEnd);
    if (DELIMITER_LINE_RE.test(line)) {
      const yamlStr = trimmed.slice(firstNewline + 1, lineStart);
      const bodyStart = nextNewline === -1 ? trimmed.length : nextNewline + 1;
      const body = trimmed.slice(bodyStart);
      try {
        const parsed = yaml.load(yamlStr);
        if (isPlainRecord(parsed)) {
          return { metadata: parsed, body };
        }
        if (parsed === undefined || parsed === null) {
          return { metadata: {}, body };
        }
        return {
          metadata: {},
          body,
          error: "invalid YAML frontmatter: frontmatter must be a mapping",
        };
      } catch (error) {
        return { metadata: {}, body, error: describeFrontmatterError(error) };
      }
    }
    if (nextNewline === -1) break;
    lineStart = nextNewline + 1;
  }

  return { metadata: {}, body: content };
}
