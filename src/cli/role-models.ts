/**
 * Role-side model helpers: reading the `model:` field out of rolebox's own
 * `role.yaml` files and classifying a model string as a placeholder that still
 * needs configuration.
 *
 * This module holds NO harness knowledge — where a given tool declares its
 * models lives under `src/platform/model-catalog/`.
 *
 * @module
 */

import { readFileSync, existsSync, writeFileSync, renameSync, rmSync, chmodSync, statSync, realpathSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { dump as dumpYaml } from "js-yaml";
import { parseYamlDocument } from "./schemas.ts";
import { err, ok, type Result } from "../utils/result.ts";
import fg from "fast-glob";
import { toNativePath } from "../utils/paths.ts";
import { escapeErrorForDisplay, sanitizeErrorForDisplay, sanitizeTextForDisplay } from "./display-safety.ts";

// ── Types ──────────────────────────────────────────────────────────

export interface RoleModelEntry {
  /** Absolute path to the role.yaml file */
  path: string;
  /** Role name from the YAML (name field) */
  name: string;
  /** Current model value from the YAML */
  model: string;
}

// ── Placeholder Policy ────────────────────────────────────────────

/** Model literals that always mean "configure me" (case-sensitive). */
const PLACEHOLDER_MODEL_LITERALS = new Set([
  "PLACEHOLDER",
  "YOUR_MODEL_HERE",
  "CHANGE_ME",
  "TODO",
]);

/**
 * Determine whether a model string is a placeholder that needs
 * real configuration before it can be used.
 *
 * The trimmed form is used only for the structural checks — empty,
 * placeholder literal, and bare name. The `knownModels` comparison uses the
 * original `model` string, so membership is exact identity.
 *
 * Returns `true` when:
 * - The trimmed string is empty
 * - The trimmed string matches a known placeholder literal
 *   (`PLACEHOLDER`, `YOUR_MODEL_HERE`, `CHANGE_ME`, `TODO`; case-sensitive)
 * - The trimmed string does NOT contain a `/` separator (bare model names
 *   like `gpt-4o` are likely placeholders since the canonical format
 *   is `provider/model_id`)
 * - `knownModels` is a non-empty list and the original string is not in it
 *   (meaning it refers to a model that has not been configured yet)
 *
 * The membership check is deliberately exact and not trimmed: model strings
 * are consumed verbatim, and `resolveModel` (src/resolver/model-resolver.ts)
 * tests `knownModelIds.has(model)` with the raw string, so a quoted,
 * whitespace-padded YAML value such as `model: " openrouter/x "` can never
 * resolve. Trimming it into a membership match would silence the
 * `rolebox sync` "unconfigured models" warning for a genuinely
 * misconfigured role — the opposite of this module's purpose.
 *
 * An empty `knownModels` array carries no information and is treated like
 * `undefined`: a fully-qualified model falls through to the structural checks
 * instead of being flagged as unconfigured.
 */
export function isPlaceholderModel(
  model: string,
  knownModels?: string[],
): boolean {
  const trimmed = model.trim();

  // Empty or whitespace-only
  if (trimmed.length === 0) return true;

  // Known placeholder literals (case-sensitive)
  if (PLACEHOLDER_MODEL_LITERALS.has(trimmed)) return true;

  // A non-empty list is authoritative: exact identity matches (including bare
  // harness-native tier IDs such as Antigravity's `flash`, `flash_lite`, `pro`)
  // are configured; anything else — including whitespace-padded values — stays
  // flagged because `resolveModel` tests membership with the raw string.
  if (knownModels !== undefined && knownModels.length > 0) {
    return !knownModels.includes(model);
  }

  // Without a known-model list, a bare name without provider is likely a placeholder.
  if (!trimmed.includes("/")) return true;

  return false;
}

// ── Role Scanning ─────────────────────────────────────────────────

/**
 * Recursively scan a role directory for all `role.yaml` files
 * (including those inside `subagents/` subdirectories) and return
 * the model value from each.
 *
 * Skips files that cannot be read or parsed. Returns an empty array
 * when the directory does not exist.
 */
export function scanRoleModels(roleDir: string): RoleModelEntry[] {
  if (!existsSync(roleDir)) return [];

  const files: string[] = fg.sync("**/role.yaml", {
    cwd: roleDir,
    absolute: true,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
  });

  const results: RoleModelEntry[] = [];

  for (const filePath of files) {
    try {
      const raw = readFileSync(filePath, "utf-8");
      const doc = parseYamlDocument(raw) as Record<string, unknown> | undefined;

      if (typeof doc !== "object" || doc === null) continue;

      const roleName =
        typeof doc.name === "string" && doc.name.length > 0
          ? doc.name
          : "unnamed";
      const model =
        typeof doc.model === "string" && doc.model.length > 0
          ? doc.model
          : "";

      results.push({
        // fast-glob applies unixify() (backslashes -> forward slashes) to
        // entries only when `absolute: true` (node_modules/fast-glob/out/
        // providers/transformers/entry.js:15 via out/utils/path.js), so on
        // Windows `filePath` uses forward slashes while join() produces
        // backslashes. Store the real filesystem path (native separators on
        // win32) so consumers' fs access and path joins agree with join-built
        // paths — mirroring src/resolver/skill-resolver.ts:84-88.
        path: toNativePath(filePath),
        name: roleName,
        model,
      });
    } catch {
      // Skip unreadable or malformed files
      continue;
    }
  }

  return results;
}

/**
 * Find all roles within a directory that have placeholder models.
 *
 * Combines `scanRoleModels` and `isPlaceholderModel` to identify
 * roles whose `model` field needs real configuration.
 */
export function findPlaceholderRoles(
  roleDir: string,
  knownModels?: string[],
): RoleModelEntry[] {
  const allRoles = scanRoleModels(roleDir);
  return allRoles.filter((entry) =>
    isPlaceholderModel(entry.model, knownModels),
  );
}


// ── Safe model writes ──────────────────────────────────────────────

const YAML_OPTS = { lineWidth: -1, noRefs: true, sortKeys: false } as const;
const MAX_MODEL_ID_LENGTH = 500;

/** Validate a model identifier typed by a user or passed via --model. */
export function validateModelId(raw: string): Result<string, string> {
  if (typeof raw !== "string") return err("Model identifier must be a string");
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) {
    return err("Model identifier must not contain control characters or newlines");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return err("Model identifier cannot be empty");
  if (trimmed.length > MAX_MODEL_ID_LENGTH) {
    return err(`Model identifier must be at most ${MAX_MODEL_ID_LENGTH} characters`);
  }
  return ok(trimmed);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelScalarLine(model: string): string {
  return dumpYaml({ model }, YAML_OPTS).trimEnd();
}

/** Whether a top-level `model:` line holds a simple single-line scalar. */
function isSimpleModelLine(valueText: string, followingLine: string | undefined): boolean {
  const trimmed = valueText.trim();
  if (/^[|>&*!\[{]/.test(trimmed)) return false;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    let closed = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && trimmed[i + 1] === "'") {
          i++;
          continue;
        }
        closed = true;
        break;
      }
    }
    if (!closed) return false;
  }
  if (followingLine !== undefined && /^\s+\S/.test(followingLine) && !/^\s+#/.test(followingLine)) {
    return false;
  }
  return true;
}

/** Find the byte range of a trailing `# comment` outside quotes. */
function findInlineComment(text: string): string | undefined {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
      return text.slice(i);
    }
  }
  return undefined;
}

interface ComputedModelUpdate {
  requestedPath: string;
  actualPath: string;
  originalContent: string;
  mode: number | undefined;
  newContent: string;
}

function resolveActualPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function computeModelUpdate(filePath: string, newModel: string): ComputedModelUpdate {
  const modelResult = validateModelId(newModel);
  if (!modelResult.ok) {
    throw new Error(`cannot update model in ${sanitizeTextForDisplay(filePath)}: ${modelResult.error}`);
  }
  const model = modelResult.value;
  const actualPath = resolveActualPath(filePath);

  let originalContent: string;
  let mode: number | undefined;
  try {
    originalContent = readFileSync(actualPath, "utf-8");
    mode = statSync(actualPath).mode;
  } catch (error) {
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(filePath)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }

  let doc: unknown;
  try {
    doc = parseYamlDocument(originalContent);
  } catch (error) {
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(filePath)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
  if (!isMapping(doc)) {
    throw new Error(`cannot update model in ${sanitizeTextForDisplay(filePath)}: document is not a mapping`);
  }

  let newContent: string;
  const hasModel = Object.prototype.hasOwnProperty.call(doc, "model");
  const linePattern = /^model[ \t]*:[^\r\n]*/gm;
  const matches = [...originalContent.matchAll(linePattern)];
  const scalarLine = modelScalarLine(model);

  if (hasModel && matches.length === 1) {
    const match = matches[0]!;
    const lineStart = match.index ?? 0;
    const line = match[0];
    const colonIdx = line.indexOf(":");
    const afterColon = line.slice(colonIdx + 1);
    const nextNewline = originalContent.indexOf("\n", lineStart + line.length);
    let followingLine: string | undefined;
    if (nextNewline !== -1) {
      const after = originalContent.slice(nextNewline + 1);
      const end = after.indexOf("\n");
      followingLine = end === -1 ? after : after.slice(0, end);
    }
    if (isSimpleModelLine(afterColon, followingLine)) {
      const comment = findInlineComment(afterColon);
      const replacement = comment === undefined ? scalarLine : `${scalarLine} ${comment}`;
      newContent = originalContent.slice(0, lineStart) + replacement +
        originalContent.slice(lineStart + line.length);
    } else {
      const mutable = { ...(doc as Record<string, unknown>), model };
      newContent = dumpYaml(mutable, YAML_OPTS);
    }
  } else if (hasModel) {
    // Model exists but cannot be located as one simple top-level line (flow
    // style, quoted key, multi-line scalar): fall back to a YAML dump, which
    // may drop comments but stays correct YAML.
    const mutable = { ...(doc as Record<string, unknown>), model };
    newContent = dumpYaml(mutable, YAML_OPTS);
  } else {
    const needsNewline = originalContent.length > 0 && !originalContent.endsWith("\n");
    newContent = originalContent + (needsNewline ? "\n" : "") + scalarLine + "\n";
  }

  let reparsed: unknown;
  try {
    reparsed = parseYamlDocument(newContent);
  } catch (error) {
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(filePath)}: updated document is invalid YAML (${escapeErrorForDisplay(error)})`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
  if (!isMapping(reparsed) || reparsed.model !== model) {
    throw new Error(`cannot update model in ${sanitizeTextForDisplay(filePath)}: updated document did not keep model=${sanitizeTextForDisplay(model)}`);
  }

  return { requestedPath: filePath, actualPath, originalContent, mode, newContent };
}

function writeTempForUpdate(update: ComputedModelUpdate): string {
  const temp = join(dirname(update.actualPath), `.${basename(update.actualPath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(temp, update.newContent, { encoding: "utf-8", flag: "wx" });
    if (update.mode !== undefined) {
      try {
        chmodSync(temp, update.mode & 0o777);
      } catch {
        // Mode preservation is best-effort across filesystems.
      }
    }
    return temp;
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort cleanup of a partially written temp file.
    }
    throw error;
  }
}

/**
 * Update one role.yaml's top-level `model` atomically, preserving comments
 * when the document has a simple block-style top-level model line.
 */
export function updateRoleModelFile(filePath: string, newModel: string): void {
  const update = computeModelUpdate(filePath, newModel);
  let temp: string | undefined;
  try {
    temp = writeTempForUpdate(update);
    renameSync(temp, update.actualPath);
    temp = undefined;
  } catch (error) {
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(filePath)}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  } finally {
    if (temp !== undefined) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

export interface RoleModelUpdate {
  path: string;
  model: string;
}

/**
 * Apply several model updates transactionally-ish: every document is parsed
 * and every temp staged before any rename; on a commit failure already
 * renamed files are restored from their saved content (best-effort).
 */
export function updateRoleModelFiles(updates: RoleModelUpdate[]): void {
  const computed: ComputedModelUpdate[] = [];
  for (const update of updates) {
    computed.push(computeModelUpdate(update.path, update.model));
  }
  const temps = new Map<ComputedModelUpdate, string>();
  let stagingPath: string | undefined;
  try {
    for (const update of computed) {
      stagingPath = update.requestedPath;
      temps.set(update, writeTempForUpdate(update));
      stagingPath = undefined;
    }
  } catch (error) {
    for (const temp of temps.values()) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(stagingPath ?? "(unknown)")}: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }

  const committed: ComputedModelUpdate[] = [];
  try {
    for (const update of computed) {
      const temp = temps.get(update)!;
      renameSync(temp, update.actualPath);
      temps.delete(update);
      committed.push(update);
    }
  } catch (error) {
    for (const update of committed) {
      try {
        writeFileSync(update.actualPath, update.originalContent, "utf-8");
        if (update.mode !== undefined) chmodSync(update.actualPath, update.mode & 0o777);
      } catch {
        // Best-effort restore; the error below names the affected files.
      }
    }
    for (const temp of temps.values()) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    const failedPath = computed[committed.length]?.requestedPath ?? "(unknown)";
    const already = committed.map((entry) => sanitizeTextForDisplay(entry.requestedPath)).join(", ");
    throw new Error(
      `cannot update model in ${sanitizeTextForDisplay(failedPath)}: ${escapeErrorForDisplay(error)}` +
        (already === "" ? "" : `; already updated (restored best-effort): ${already}`),
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
}
