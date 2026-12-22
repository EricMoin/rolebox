/**
 * Subagent parsing logic extracted from role-loader.ts.
 *
 * Contains: resolveSubagentEntry, buildSubAgentFields, parseNestedSubagents,
 * parseInlineSubagents, discoverFileBasedSubagents.
 *
 * @internal — only imported by role-loader.ts
 */

import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import fglob from "fast-glob";
import { parseYamlSafe } from "../utils/yaml.ts";
import { recordRoleDiagnostic } from "../role-diagnostics.ts";
import { resolveEnvVars } from "../resolver/env-resolver.ts";
import { resolveModel } from "../resolver/model-resolver.ts";
import { subagentIdSlug } from "../utils/subagent-id.ts";
import type { SubAgentConfig } from "../types.ts";
import { ROLE_YAML } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import type { Logger, ILogObj } from "../logger.ts";
import { parseMemoryConfig } from "../memory/config.ts";
import { roleToolPreloadField } from "./tool-preload.ts";
import { parseToolsField } from "./tools-field.ts";
import {
  MAX_SUBAGENT_DEPTH,
  isPlainRecord,
  isRealPathContained,
  isValidAgentName,
  resolvePromptFilePath,
} from "./validation.ts";
import {
  parseDescriptionField,
  parseFunctionNameArray,
  parsePermissionField,
  parseSamplingParam,
  parseSkillNameField,
  type FieldWarn,
} from "./field-parsers.ts";

let log: Logger<ILogObj> = createSubLogger("role-loader");

/** Record a diagnostic and emit the legacy logger line only when uncaptured. */
function reportIssue(
  severity: "error" | "warning",
  code: string,
  message: string,
  level: "info" | "warn" = "warn",
  details?: Record<string, unknown>,
): void {
  if (recordRoleDiagnostic({ severity, code, message })) return;
  if (level === "info") {
    if (details === undefined) log.info(message);
    else log.info(message, details);
  } else if (details === undefined) {
    log.warn(message);
  } else {
    log.warn(message, details);
  }
}

/** @internal Test seam — swap the module-level logger for a mock. */
export function setSubagentLogger(mockLogger: Logger<ILogObj>): void {
  log = mockLogger;
}

// ── Shared subagent validation ─────────────────────────────────────────

/**
 * Validate a raw subagent entry's name and resolve its prompt.
 *
 * Returns the resolved prompt string on success, or `null` if the entry
 * should be skipped (validation failure already logged).
 *
 * This is the single source of truth for subagent name + prompt validation,
 * used by inline parsing, nested parsing, and file-based discovery.
 */
async function resolveSubagentEntry(
  entry: Record<string, unknown>,
  contextDir: string,
  context: string,
): Promise<string | null> {
  if (!isValidAgentName(entry.name)) {
    if (typeof entry.name !== "string" || entry.name.trim() === "") {
      reportIssue("error", "schema", `Skipping ${context}: missing or invalid "name"`, "info");
    } else {
      reportIssue(
        "error",
        "schema",
        `Skipping ${context} "${entry.name}": name must be a safe single path segment without "--"`,
        "info",
      );
    }
    return null;
  }

  try {
    parseMemoryConfig(entry.memory);
  } catch (error) {
    reportIssue(
      "error",
      "schema",
      `Skipping ${context} "${entry.name}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  if (
    typeof entry.prompt_file === "string" &&
    entry.prompt_file.trim() !== ""
  ) {
    let promptFilePath: string;
    try {
      promptFilePath = resolvePromptFilePath(contextDir, entry.prompt_file);
    } catch (err) {
      reportIssue(
        "error",
        "prompt",
        `Skipping ${context} "${entry.name}": prompt_file "${entry.prompt_file}" must stay within the declaring directory`,
        "info",
        formatError(err),
      );
      return null;
    }
    try {
      const content = await readFile(promptFilePath, "utf-8");
      return resolveEnvVars(content);
    } catch {
      reportIssue(
        "error",
        "prompt",
        `Skipping ${context} "${entry.name}": prompt_file "${entry.prompt_file}" not found`,
        "info",
      );
      return null;
    }
  }

  if (
    typeof entry.prompt === "string" &&
    entry.prompt.trim() !== ""
  ) {
    return resolveEnvVars(entry.prompt);
  }

  reportIssue(
    "error",
    "prompt",
    `Skipping ${context} "${entry.name}": must provide "prompt" or "prompt_file"`,
    "info",
  );
  return null;
}

// ── Field builders ─────────────────────────────────────────────────────

function buildSubAgentFields(
  entry: Record<string, unknown>,
  resolvedPrompt: string,
): Omit<SubAgentConfig, "subagents"> {
  const warn: FieldWarn = (message, details) => {
    reportIssue("error", "schema", message, "warn", details);
  };
  const memory = parseMemoryConfig(entry.memory);
  const name = entry.name as string;
  const context = `subagent "${name}"`;
  const tools = parseToolsField(entry.tools, `Subagent "${name}"`, warn);
  const skills = parseSkillNameField(entry.skills, context, "skills", warn);
  const opencodeSkills = parseSkillNameField(entry.opencode_skills, context, "opencode_skills", warn);
  const temperature = parseSamplingParam(entry.temperature, context, "temperature", 0, 2, warn);
  const topP = parseSamplingParam(entry.top_p, context, "top_p", 0, 1, warn);
  const description = parseDescriptionField(entry.description, context, warn);
  const permission = parsePermissionField(entry.permission, context, warn);
  const functions = parseFunctionNameArray(entry.functions, context, "functions", warn);
  const disableFunctions = parseFunctionNameArray(
    entry.disable_functions,
    context,
    "disable_functions",
    warn,
  );
  const autoActivate = parseFunctionNameArray(
    entry.auto_activate,
    context,
    "auto_activate",
    warn,
  );
  return {
    name,
    description,
    prompt: resolvedPrompt,
    ...(memory === undefined ? {} : { memory }),
    ...(typeof entry.prompt_file === "string"
      ? { prompt_file: entry.prompt_file }
      : {}),
    ...(typeof entry.model === "string" ? { model: resolveModel(entry.model) } : {}),
    ...(typeof entry.color === "string" ? { color: entry.color } : {}),
    ...(typeof entry.variant === "string"
      ? { variant: entry.variant }
      : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(tools === undefined ? {} : { tools }),
    ...roleToolPreloadField(entry.tool_preload, name, warn),
    ...(skills !== undefined ? { skills } : {}),
    ...(opencodeSkills !== undefined ? { opencode_skills: opencodeSkills } : {}),
    ...(functions !== undefined ? { functions } : {}),
    ...(disableFunctions !== undefined ? { disable_functions: disableFunctions } : {}),
    ...(autoActivate !== undefined ? { auto_activate: autoActivate } : {}),
    ...(typeof entry.locked === "boolean"
      ? { locked: entry.locked }
      : {}),
  };
}

// ── Nested subagent parsing ────────────────────────────────────────────

async function parseNestedSubagents(
  rawArray: unknown[],
  parentDir: string,
  depth: number = 2,
): Promise<SubAgentConfig[]> {
  if (!Array.isArray(rawArray)) return [];
  if (depth > MAX_SUBAGENT_DEPTH) {
    reportIssue(
      "error",
      "schema",
      `Skipping nested subagents beyond max depth ${MAX_SUBAGENT_DEPTH}`,
    );
    return [];
  }
  const subagents: SubAgentConfig[] = [];

  for (const raw of rawArray) {
    if (!isPlainRecord(raw)) continue;
    const entry = raw;

    const subPrompt = await resolveSubagentEntry(
      entry,
      parentDir,
      "nested subagent",
    );
    if (subPrompt === null) continue;

    const config: SubAgentConfig = {
      ...buildSubAgentFields(entry, subPrompt),
    };

    if (entry.subagents !== undefined && !Array.isArray(entry.subagents)) {
      reportIssue(
        "error",
        "schema",
        `Ignoring nested "subagents" from subagent "${entry.name}": must be an array`,
      );
    }
    if (Array.isArray(entry.subagents)) {
      let nestedDir = parentDir;
      if (typeof entry.prompt_file === "string" && entry.prompt_file.trim() !== "") {
        try {
          nestedDir = dirname(resolvePromptFilePath(parentDir, entry.prompt_file));
        } catch {
          nestedDir = parentDir;
        }
      }
      log.info(
        `Preserving nested "subagents" from subagent "${entry.name}"`,
      );
      config.subagents = await parseNestedSubagents(
        entry.subagents,
        nestedDir,
        depth + 1,
      );
    }

    subagents.push(config);
  }

  return subagents;
}

// ── Inline subagent parsing ────────────────────────────────────────────

export async function parseInlineSubagents(
  rawSubagents: unknown,
  yamlPath: string,
  roleId: string,
): Promise<SubAgentConfig[]> {
  if (rawSubagents === undefined) return [];
  if (!Array.isArray(rawSubagents)) {
    reportIssue("error", "schema", `Role "${roleId}": "subagents" must be an array — field ignored`);
    return [];
  }

  let validSubagents: SubAgentConfig[] = [];
  const seenSubagentNames = new Set<string>();

  for (const raw of rawSubagents) {
    if (!isPlainRecord(raw)) continue;
    const entry = raw;

    const subPrompt = await resolveSubagentEntry(
      entry,
      dirname(yamlPath),
      `subagent in "${roleId}"`,
    );
    if (subPrompt === null) continue;

    const subagent: SubAgentConfig = {
      ...buildSubAgentFields(entry, subPrompt),
    };

    if (entry.subagents !== undefined && !Array.isArray(entry.subagents)) {
      reportIssue(
        "error",
        "schema",
        `Ignoring nested "subagents" from subagent "${entry.name}" in "${roleId}": must be an array`,
      );
    }
    if (Array.isArray(entry.subagents)) {
      log.info(
        `Preserving nested "subagents" from subagent "${entry.name}" in "${roleId}"`,
      );
      subagent.subagents = await parseNestedSubagents(
        entry.subagents,
        dirname(yamlPath),
        2,
      );
    }

    const identity = subagentIdSlug(subagent.name);
    if (seenSubagentNames.has(identity)) {
      reportIssue(
        "warning",
        "subagent-duplicate",
        `Duplicate subagent name "${subagent.name}" in "${roleId}": later definition wins`,
        "info",
      );
      validSubagents = validSubagents.filter((s) => subagentIdSlug(s.name) !== identity);
    }
    seenSubagentNames.add(identity);
    validSubagents.push(subagent);
  }

  return validSubagents;
}

// ── File-based subagent discovery ──────────────────────────────────────

export async function discoverFileBasedSubagents(
  roleDir: string,
  roleId: string,
  maxDepth: number = 3,
  currentDepth: number = 0,
): Promise<SubAgentConfig[]> {
  if (currentDepth >= maxDepth) return [];

  let matches: string[];
  try {
    matches = await fglob(`subagents/*/${ROLE_YAML}`, {
      cwd: roleDir,
      absolute: true,
      deep: 2,
    });
  } catch (err) {
    reportIssue(
      "error",
      "subagent-scan",
      `File-based subagent discovery scan failed for role "${roleId}" in ${roleDir}: ${formatError(err).message}`,
      "warn",
      { roleId, roleDir, error: formatError(err).message },
    );
    return [];
  }

  const subagents: SubAgentConfig[] = [];

  for (const yamlPath of matches) {
    const childId = basename(dirname(yamlPath));
    if (!isRealPathContained(roleDir, yamlPath)) {
      reportIssue(
        "error",
        "subagent-path",
        `Skipping file-based subagent "${childId}" in "${roleId}": role.yaml resolves outside the role directory`,
      );
      continue;
    }

    let raw: unknown;
    try {
      const content = await readFile(yamlPath, "utf-8");
      raw = parseYamlSafe(content);
    } catch (err) {
      const formatted = formatError(err);
      reportIssue(
        "error",
        "yaml",
        `Skipping file-based subagent "${childId}" in "${roleId}": invalid YAML: ${formatted.message}`,
        "info",
        formatted,
      );
      continue;
    }

    if (!isPlainRecord(raw)) {
      reportIssue(
        "error",
        "schema",
        `Skipping file-based subagent "${childId}" in "${roleId}": YAML does not contain an object`,
        "info",
      );
      continue;
    }

    const entry = raw;
    const subagentDir = dirname(yamlPath);

    const subPrompt = await resolveSubagentEntry(
      entry,
      subagentDir,
      `file-based subagent "${childId}" in "${roleId}"`,
    );
    if (subPrompt === null) continue;

    const subagent: SubAgentConfig = {
      ...buildSubAgentFields(entry, subPrompt),
    };

    if (entry.subagents !== undefined && !Array.isArray(entry.subagents)) {
      reportIssue(
        "error",
        "schema",
        `Ignoring nested "subagents" from file-based subagent "${entry.name}" in "${roleId}": must be an array`,
      );
    }
    if (Array.isArray(entry.subagents)) {
      log.info(
        `Preserving nested "subagents" from file-based subagent "${entry.name}" in "${roleId}"`,
      );
      subagent.subagents = await parseNestedSubagents(
        entry.subagents,
        subagentDir,
        currentDepth + 2,
      );
    }

    const fileBasedNested = await discoverFileBasedSubagents(
      subagentDir,
      roleId,
      maxDepth,
      currentDepth + 1,
    );

    if (fileBasedNested.length > 0) {
      const nestedMap = new Map<string, SubAgentConfig>();
      for (const sa of fileBasedNested) {
        const slug = subagentIdSlug(sa.name);
        if (nestedMap.has(slug)) {
          reportIssue(
            "warning",
            "subagent-duplicate",
            `Ignoring duplicate file-based nested subagent "${sa.name}" in "${roleId}"`,
            "info",
          );
        }
        nestedMap.set(slug, sa);
      }
      if (subagent.subagents) {
        for (const sa of subagent.subagents) {
          const slug = subagentIdSlug(sa.name);
          if (nestedMap.has(slug)) {
            reportIssue(
              "warning",
              "subagent-shadowed",
              `Inline nested subagent "${sa.name}" in "${roleId}" shadows a file-based definition with the same ID`,
              "info",
            );
          }
          nestedMap.set(slug, sa);
        }
      }
      subagent.subagents = Array.from(nestedMap.values());
    }

    subagents.push(subagent);
  }

  return subagents;
}
