/**
 * YAML role loader for rolebox.
 *
 * Scans a rolebox directory for role definitions (role.yaml files)
 * and returns a Map of parsed and validated RoleConfig objects keyed
 * by their directory name (roleId).
 *
 * Handles: YAML parsing, prompt_file loading, env var resolution,
 * graceful skip-on-error, and empty-directory / nonexistent-directory cases.
 */

import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import fglob from "fast-glob";
import yaml from "js-yaml";
import { resolveEnvVarsDeep, resolveEnvVars } from "../resolver/env-resolver.ts";
import { resolveModel } from "../resolver/model-resolver.ts";
import { subagentIdSlug } from "../utils/subagent-id.ts";
import type { RoleConfig, SubAgentConfig, DispatchRoleConfig, GraphRoleConfig, MemoryConfig } from "../types.ts";
import { parseMemoryConfig } from "../memory/config.ts";
import { parseNotificationConfig, validateNotificationConfig } from "../notifications/config.ts";
import type { NotificationConfig } from "../notifications/types.ts";
import type { ExtensionConfig } from "../extensions/types.ts";
import { roleToolPreloadField } from "./tool-preload.ts";
import { parseToolsField } from "./tools-field.ts";
import { RoleMode, ROLE_MODE_VALUES, INHERITABLE_FIELDS, ROLE_YAML } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import type { Logger, ILogObj } from "../logger.ts";
import {
  parseInlineSubagents,
  discoverFileBasedSubagents,
  setSubagentLogger,
} from "./subagents.ts";
import { isPlainRecord, isRealPathContained, isValidRoleId, resolvePromptFilePath } from "./validation.ts";
import {
  formatFieldValue,
  parseCopilotField,
  parseDescriptionField,
  parseFunctionNameArray,
  parseHooksField,
  parsePermissionField,
  parseReferencesField,
  parseRoleIdArray,
  parseSamplingParam,
  parseSkillNameField,
  type FieldWarn,
} from "./field-parsers.ts";

let log: Logger<ILogObj> = createSubLogger("role-loader");

/** @internal Test seam — swap the module-level logger for a mock. */
export function __setLoggerForTest(mockLogger: Logger<ILogObj>): void {
  log = mockLogger;
  setSubagentLogger(mockLogger);
}

export function validateRoleId(id: string): boolean {
  return isValidRoleId(id);
}

// ── Public API ─────────────────────────────────────────────────────────

export async function discoverRoles(
  roleboxDir: string,
): Promise<Map<string, RoleConfig>> {
  const roles = new Map<string, RoleConfig>();

  let matches: string[];
  try {
    matches = await fglob(`**/${ROLE_YAML}`, {
      cwd: roleboxDir,
      absolute: true,
      deep: 2,
    });
  } catch (err) {
    log.warn("Role discovery scan failed", {
      directory: roleboxDir,
      error: formatError(err).message,
    });
    return roles;
  }

  for (const yamlPath of matches) {
    const roleId = basename(dirname(yamlPath));

    if (!validateRoleId(roleId)) {
      log.info(
        `Skipping "${roleId}": role ID must be a single safe directory name and must not contain "--". Rename the directory to avoid the "--" separator.`,
      );
      continue;
    }

    // A role directory may be a symlink or junction to the shared role source
    // created by `rolebox sync`. Bound the manifest to that role directory's
    // resolved real path so a role.yaml redirecting elsewhere is still rejected.
    if (!isRealPathContained(dirname(yamlPath), yamlPath)) {
      log.warn(
        `Skipping "${roleId}": role.yaml resolves outside the role directory`,
      );
      continue;
    }
    try {
      const config = await loadOneRole(yamlPath, roleId);
      if (config !== null) {
        roles.set(roleId, config);
      }
    } catch (err) {
      log.error(
        `Skipping "${roleId}": unexpected error during load`,
        formatError(err),
      );
    }
  }

  return roles;
}

// ── Inheritance ────────────────────────────────────────────────────────

export interface InheritanceResult {
  config: SubAgentConfig;
  inheritedFields: string[];
}

export function applyInheritance(
  parent: RoleConfig,
  child: SubAgentConfig,
): SubAgentConfig;
export function applyInheritance(
  parent: RoleConfig,
  child: SubAgentConfig,
  trackInheritance: true,
): InheritanceResult;
export function applyInheritance(
  parent: RoleConfig,
  child: SubAgentConfig,
  trackInheritance?: boolean,
): SubAgentConfig | InheritanceResult {
  const inheritedFields: string[] = [];

  const merged: Record<string, unknown> = {
    name: child.name,
    description: child.description,
    prompt: child.prompt,
    ...(child.prompt_file !== undefined
      ? { prompt_file: child.prompt_file }
      : {}),
    ...(child.skills !== undefined ? { skills: child.skills } : {}),
    ...(child.tool_preload !== undefined ? { tool_preload: child.tool_preload } : {}),
    ...(child.opencode_skills !== undefined
      ? { opencode_skills: child.opencode_skills }
      : {}),
    ...(child.functions !== undefined
      ? { functions: child.functions }
      : {}),
    ...(child.disable_functions !== undefined
      ? { disable_functions: child.disable_functions }
      : {}),
    ...(child.subagents !== undefined
      ? { subagents: child.subagents }
      : {}),
    ...(child.auto_activate !== undefined
      ? { auto_activate: child.auto_activate }
      : {}),
    ...(child.locked !== undefined
      ? { locked: child.locked }
      : {}),
  };

  for (const key of INHERITABLE_FIELDS) {
    const childVal = child[key];
    const parentVal = parent[key];
    const resolved = childVal ?? parentVal;
    if (resolved !== undefined) {
      merged[key] = resolved;
    }
    if (childVal === undefined && parentVal !== undefined) {
      inheritedFields.push(key);
    }
  }

  const config = Object.fromEntries(
    Object.entries(merged).filter(([, v]) => v !== undefined),
  ) as unknown as SubAgentConfig;

  if (config.subagents) {
    config.subagents = config.subagents.map((nested) => inheritSubagentMemory(nested, config.memory));
  }

  if (trackInheritance) {
    return { config, inheritedFields };
  }
  return config;
}

function inheritSubagentMemory(child: SubAgentConfig, parentMemory: MemoryConfig | undefined): SubAgentConfig {
  const memory = child.memory ?? parentMemory;
  return {
    ...child,
    ...(memory === undefined ? {} : { memory }),
    ...(child.subagents === undefined ? {} : {
      subagents: child.subagents.map((nested) => inheritSubagentMemory(nested, memory)),
    }),
  };
}

// ── Dispatch parsing ───────────────────────────────────────────────────

const ENV_PLACEHOLDER_EXACT = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const NUMERIC_STRING = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Accept only finite positive numbers as dispatch values.
 *
 * The one tolerated string form is a value that was originally an exact
 * `{env:VAR}` placeholder (documented env interpolation) and resolved to a
 * numeric string; arbitrary YAML numeric strings, booleans and Infinity are
 * rejected so `true` cannot become 1ms and `.inf` cannot disable a budget cap.
 */
function parseDispatchPositiveNumber(resolved: unknown, rawValue: unknown): number | undefined {
  if (typeof resolved === "number") {
    return Number.isFinite(resolved) && resolved > 0 ? resolved : undefined;
  }
  if (
    typeof resolved === "string" &&
    typeof rawValue === "string" &&
    ENV_PLACEHOLDER_EXACT.test(rawValue.trim()) &&
    NUMERIC_STRING.test(resolved.trim())
  ) {
    const num = Number(resolved.trim());
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }
  return undefined;
}

function parseDispatchConfig(
  raw: unknown,
  roleId: string,
  rawOriginal?: unknown,
): DispatchRoleConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    log.warn(`Skipping "${roleId}" dispatch: must be an object — field ignored`);
    return undefined;
  }
  const original = isPlainRecord(rawOriginal) ? rawOriginal : undefined;

  const validFields: DispatchRoleConfig = {};
  const knownKeys = [
    "maxInputTokensPerRequest",
    "maxOutputTokensPerRequest",
    "maxCostPerRequest",
    "maxInputTokensPerSession",
    "maxCostPerSession",
    "budgetSampleIntervalMs",
    "backgroundStaleTimeoutMs",
    "syncPromptTimeoutMs",
  ] as const satisfies readonly (keyof DispatchRoleConfig)[];

  for (const key of knownKeys) {
    const val = raw[key];
    if (val === undefined || val === null) continue;

    const num = parseDispatchPositiveNumber(val, original?.[key]);
    if (num === undefined) {
      log.warn(
        `Skipping "${roleId}" dispatch.${key}: ${formatFieldValue(val)} — must be a finite positive number`,
      );
      continue;
    }

    validFields[key] = num;
  }

  if (Object.keys(validFields).length === 0) return undefined;
  return validFields;
}

// ── Graph config parsing ─────────────────────────────────────────────

/** Orchestration engines recognized by the loader (mirrors GraphOrchestration). */
const KNOWN_ORCHESTRATIONS = ["graph_v2"] as const satisfies readonly GraphRoleConfig["orchestration"][];

/** @internal Narrowing guard for a recognized orchestration engine string. */
function isKnownOrchestration(value: string): value is GraphRoleConfig["orchestration"] & string {
  return (KNOWN_ORCHESTRATIONS as readonly string[]).includes(value);
}

/**
 * Parse the role-level `graph:` block.
 *
 * The `graph:` key is recognized but not yet wired into graph resolution,
 * so the loader must never drop it silently. A valid declaration is surfaced
 * on {@link RoleConfig.graph} AND logged with a warning naming the role and
 * the key; malformed declarations are warned about and omitted.
 */
function parseGraphConfig(
  raw: unknown,
  roleId: string,
): GraphRoleConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    log.warn(`Role "${roleId}" declares "graph:" with a non-object value — key ignored`);
    return undefined;
  }

  const orchestration = raw.orchestration;
  if (typeof orchestration !== "string" || orchestration.trim() === "") {
    log.warn(
      `Role "${roleId}" declares "graph:" without a valid orchestration selector — key ignored`
    );
    return undefined;
  }

  const engine = orchestration.trim();
  if (!isKnownOrchestration(engine)) {
    log.warn(
      `Role "${roleId}" declares unknown graph.orchestration "${engine}" — key ignored`
    );
    return undefined;
  }

  log.warn(
    `Role "${roleId}" declares "graph.orchestration: ${engine}" — key recognized but not yet wired into graph resolution (no runtime effect)`
  );
  return { orchestration: engine };
}

// ── Notifications and extensions parsing ──────────────────────────────

/**
 * Parse the role-level `notifications:` block.
 *
 * Uses the same schema/parser as the global notification config so a
 * role.yaml block and the shared YAML file cannot drift. Malformed values warn
 * and fall back to defaults; a non-object block is warned about and omitted.
 */
function parseNotificationsConfig(raw: unknown, roleId: string): NotificationConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    log.warn(`Role "${roleId}": "notifications" must be an object — field ignored`);
    return undefined;
  }
  const config = parseNotificationConfig(raw);
  for (const warning of validateNotificationConfig(config)) {
    log.warn(`Role "${roleId}" notifications: ${warning}`);
  }
  return config;
}

const EXTENSION_SCOPES = [
  "conditions",
  "recovery_strategies",
  "recovery_patterns",
  "notification_channels",
  "notification_events",
  "observe_events",
] as const;

/**
 * Validate the role-level `extensions:` block.
 *
 * Each recognized scope must be a list of entries carrying a non-empty `name`
 * (`kind` for notification_channels) and `module`. Malformed scopes/entries
 * warn and are skipped so one bad entry cannot break the rest of the role's
 * extensions.
 */
function parseExtensionsConfig(raw: unknown, roleId: string): ExtensionConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    log.warn(`Role "${roleId}": "extensions" must be an object of scope lists — field ignored`);
    return undefined;
  }

  const result: Record<string, unknown[]> = {};
  for (const [scope, entriesRaw] of Object.entries(raw)) {
    if (!(EXTENSION_SCOPES as readonly string[]).includes(scope)) {
      log.warn(`Role "${roleId}": ignoring unknown extensions scope "${scope}"`);
      continue;
    }
    if (!Array.isArray(entriesRaw)) {
      log.warn(`Role "${roleId}": extensions.${scope} must be an array — scope ignored`);
      continue;
    }

    const idField = scope === "notification_channels" ? "kind" : "name";
    const valid: Record<string, unknown>[] = [];
    for (let index = 0; index < entriesRaw.length; index++) {
      const entry = entriesRaw[index];
      const label = `extensions.${scope}[${index}]`;
      if (!isPlainRecord(entry)) {
        log.warn(`Role "${roleId}": ${label} must be an object — entry ignored`);
        continue;
      }
      const idValue = entry[idField];
      if (typeof idValue !== "string" || idValue.trim() === "") {
        log.warn(`Role "${roleId}": ${label}.${idField} must be a non-empty string — entry ignored`);
        continue;
      }
      if (typeof entry.module !== "string" || entry.module.trim() === "") {
        log.warn(`Role "${roleId}": ${label}.module must be a non-empty string — entry ignored`);
        continue;
      }

      const clean: Record<string, unknown> = { [idField]: idValue, module: entry.module };
      if (entry.description !== undefined) {
        if (typeof entry.description === "string") clean.description = entry.description;
        else log.warn(`Role "${roleId}": ${label}.description must be a string — field ignored`);
      }
      if (scope === "recovery_patterns") {
        if (typeof entry.category !== "string" || entry.category.trim() === "") {
          log.warn(`Role "${roleId}": ${label}.category must be a non-empty string — entry ignored`);
          continue;
        }
        clean.category = entry.category;
      }
      if (scope === "recovery_strategies" && entry.categories !== undefined) {
        if (
          Array.isArray(entry.categories) &&
          entry.categories.every((category): category is string => typeof category === "string")
        ) {
          clean.categories = [...entry.categories];
        } else {
          log.warn(`Role "${roleId}": ${label}.categories must be an array of strings — field ignored`);
        }
      }
      valid.push(clean);
    }
    if (valid.length > 0) {
      result[scope] = valid;
    }
  }

  return Object.keys(result).length > 0 ? (result as ExtensionConfig) : undefined;
}

// ── Single role loading ────────────────────────────────────────────────

async function parseAndValidateYaml(
  yamlPath: string,
  roleId: string,
): Promise<Record<string, unknown> | null> {
  let raw: unknown;
  try {
    const content = await readFile(yamlPath, "utf-8");
    raw = yaml.load(content);
  } catch (err) {
    log.info(
      `Skipping "${roleId}": invalid YAML`,
      formatError(err),
    );
    return null;
  }

  if (!isPlainRecord(raw)) {
    log.info(
      `Skipping "${roleId}": YAML does not contain an object`,
    );
    return null;
  }

  const obj = raw;

  if (!obj.name || typeof obj.name !== "string" || obj.name.trim() === "") {
    log.info(
      `Skipping "${roleId}": missing or invalid "name" field. Add a "name:" field to ${yamlPath}`,
    );
    return null;
  }

  return obj;
}

async function resolveRolePrompt(
  obj: Record<string, unknown>,
  yamlPath: string,
  roleId: string,
): Promise<string | null> {
  if (typeof obj.prompt_file === "string" && obj.prompt_file.trim() !== "") {
    let promptFilePath: string;
    try {
      promptFilePath = resolvePromptFilePath(dirname(yamlPath), obj.prompt_file);
    } catch (err) {
      log.info(
        `Skipping "${roleId}": prompt_file "${obj.prompt_file}" must stay within the role directory`,
        formatError(err),
      );
      return null;
    }
    try {
      const content = await readFile(promptFilePath, "utf-8");
      return resolveEnvVars(content);
    } catch {
      log.info(
        `Skipping "${roleId}": prompt_file "${obj.prompt_file}" not found`,
      );
      return null;
    }
  }

  if (typeof obj.prompt === "string" && obj.prompt.trim() !== "") {
    return resolveEnvVars(obj.prompt);
  }

  log.info(
    `Skipping "${roleId}": must provide "prompt" or "prompt_file". Add either "prompt:" or "prompt_file:" to ${yamlPath}`,
  );
  return null;
}

function buildRoleConfig(
  resolved: Record<string, unknown>,
  prompt: string,
  dispatchConfig: DispatchRoleConfig | undefined,
  graphConfig: GraphRoleConfig | undefined,
  memoryConfig: MemoryConfig | undefined,
  roleId: string,
  roleDir: string,
): RoleConfig {
  const warn: FieldWarn = (message, details) => {
    if (details === undefined) log.warn(message);
    else log.warn(message, details);
  };
  const context = `Role "${roleId}"`;
  const name = resolved.name as string;
  const skills = parseSkillNameField(resolved.skills, context, "skills", warn);
  const opencodeSkills = parseSkillNameField(resolved.opencode_skills, context, "opencode_skills", warn);
  const tools = parseToolsField(resolved.tools, context, warn);
  const toolField = tools === undefined ? {} : { tools };
  const temperature = parseSamplingParam(resolved.temperature, `"${roleId}"`, "temperature", 0, 2, warn);
  const topP = parseSamplingParam(resolved.top_p, `"${roleId}"`, "top_p", 0, 1, warn);
  const notificationsConfig = parseNotificationsConfig(resolved.notifications, roleId);
  const extensionsConfig = parseExtensionsConfig(resolved.extensions, roleId);
  const description = parseDescriptionField(resolved.description, context, warn);
  const permission = parsePermissionField(resolved.permission, context, warn);
  const references = parseReferencesField(resolved.references, context, roleDir, warn);
  const functions = parseFunctionNameArray(resolved.functions, context, "functions", warn);
  const disableFunctions = parseFunctionNameArray(
    resolved.disable_functions,
    context,
    "disable_functions",
    warn,
  );
  const autoActivate = parseFunctionNameArray(
    resolved.auto_activate,
    context,
    "auto_activate",
    warn,
  );
  const exportsField = parseRoleIdArray(resolved.exports, context, "exports", warn);
  const openRoles = parseRoleIdArray(resolved.open_roles, context, "open_roles", warn);
  const hooks = parseHooksField(resolved.hooks, context, warn);
  const copilot = parseCopilotField(resolved.copilot, context, warn);
  return {
    name,
    description,
    prompt,
    ...(typeof resolved.prompt_file === "string"
      ? { prompt_file: resolved.prompt_file }
      : {}),
    ...(typeof resolved.model === "string"
      ? { model: resolveModel(resolved.model) }
      : {}),
    ...(typeof resolved.mode === "string" &&
      ROLE_MODE_VALUES.includes(resolved.mode as RoleMode)
      ? { mode: resolved.mode as RoleMode }
      : {}),
    ...(typeof resolved.color === "string"
      ? { color: resolved.color }
      : {}),
    ...(typeof resolved.variant === "string"
      ? { variant: resolved.variant }
      : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(opencodeSkills !== undefined ? { opencode_skills: opencodeSkills } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...toolField,
    ...roleToolPreloadField(resolved.tool_preload, name, warn),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(functions !== undefined ? { functions } : {}),
    ...(disableFunctions !== undefined ? { disable_functions: disableFunctions } : {}),
    ...(references !== undefined ? { references } : {}),
    ...(dispatchConfig ? { dispatch: dispatchConfig } : {}),
    ...(graphConfig ? { graph: graphConfig } : {}),
    ...(memoryConfig === undefined ? {} : { memory: memoryConfig }),
    ...(autoActivate !== undefined ? { auto_activate: autoActivate } : {}),
    ...(typeof resolved.locked === "boolean"
      ? { locked: resolved.locked }
      : {}),
    ...(typeof resolved.open === "boolean"
      ? { open: resolved.open }
      : {}),
    ...(exportsField !== undefined ? { exports: exportsField } : {}),
    ...(openRoles !== undefined ? { open_roles: openRoles } : {}),
    ...(typeof resolved.version === "string"
      ? { version: resolved.version }
      : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(copilot !== undefined ? { copilot } : {}),
    ...(notificationsConfig ? { notifications: notificationsConfig } : {}),
    ...(extensionsConfig ? { extensions: extensionsConfig } : {}),
  };
}

async function loadOneRole(
  yamlPath: string,
  roleId: string,
): Promise<RoleConfig | null> {
  const obj = await parseAndValidateYaml(yamlPath, roleId);
  if (obj === null) return null;

  const prompt = await resolveRolePrompt(obj, yamlPath, roleId);
  if (prompt === null) return null;

  let resolved: Record<string, unknown>;
  try {
    resolved = resolveEnvVarsDeep(obj) as Record<string, unknown>;
  } catch (err) {
    log.warn(
      `Skipping "${roleId}": invalid configuration structure`,
      formatError(err),
    );
    return null;
  }

  let memoryConfig: MemoryConfig | undefined;
  try {
    memoryConfig = parseMemoryConfig(resolved.memory);
  } catch (error) {
    log.warn(`Skipping "${roleId}": ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  const dispatchConfig = parseDispatchConfig(resolved.dispatch, roleId, obj.dispatch);

  const graphConfig = parseGraphConfig(resolved.graph, roleId);

  const validSubagents = await parseInlineSubagents(
    resolved.subagents,
    yamlPath,
    roleId,
  );

  const roleDir = dirname(yamlPath);
  const fileBasedSubagents = await discoverFileBasedSubagents(roleDir, roleId);

  const mergedMap = new Map<string, SubAgentConfig>();
  for (const sa of validSubagents) {
    mergedMap.set(subagentIdSlug(sa.name), sa);
  }
  for (const sa of fileBasedSubagents) {
    const slug = subagentIdSlug(sa.name);
    if (mergedMap.has(slug)) {
      log.info(
        `Ignoring file-based subagent "${sa.name}" in "${roleId}": shadowed by a definition with the same ID`,
      );
      continue;
    }
    mergedMap.set(slug, sa);
  }

  const config = buildRoleConfig(
    resolved,
    prompt,
    dispatchConfig,
    graphConfig,
    memoryConfig,
    roleId,
    roleDir,
  );

  const mergedSubagents = mergedMap.size > 0 ? Array.from(mergedMap.values()) : undefined;
  if (mergedSubagents) {
    config.subagents = mergedSubagents.map((sa) => applyInheritance(config, sa));
  }

  return config;
}
