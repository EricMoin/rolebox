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
import { basename, dirname, resolve as pathResolve } from "node:path";
import fglob from "fast-glob";
import yaml from "js-yaml";
import { resolveEnvVarsDeep, resolveEnvVars } from "../resolver/env-resolver.ts";
import { resolveModel } from "../resolver/model-resolver.ts";
import { subagentIdSlug } from "../utils/subagent-id.ts";
import type { RoleConfig, SubAgentConfig, DispatchRoleConfig, GraphRoleConfig, MemoryConfig } from "../types.ts";
import { parseMemoryConfig } from "../memory/config.ts";
import { roleToolPreloadField } from "./tool-preload.ts";
import { parseToolsField } from "./tools-field.ts";
import { splitSkillNames } from "../utils/skill-name.ts";
import { RoleMode, ROLE_MODE_VALUES, SUBAGENT_ID_SEPARATOR, INHERITABLE_FIELDS, ROLE_YAML } from "../constants.ts";
import { createSubLogger, formatError } from "../logger.ts";
import type { Logger, ILogObj } from "../logger.ts";
import {
  resolveSubagentEntry,
  buildSubAgentFields,
  parseNestedSubagents,
  parseInlineSubagents,
  discoverFileBasedSubagents,
  setSubagentLogger,
} from "./subagents.ts";

let log: Logger<ILogObj> = createSubLogger("role-loader");

/** @internal Test seam — swap the module-level logger for a mock. */
export function __setLoggerForTest(mockLogger: Logger<ILogObj>): void {
  log = mockLogger;
  setSubagentLogger(mockLogger);
}

export function validateRoleId(id: string): boolean {
  if (id === "") return false;
  return !id.includes(SUBAGENT_ID_SEPARATOR);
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
  } catch {
    return roles;
  }

  for (const yamlPath of matches) {
    const roleId = basename(dirname(yamlPath));

    if (!validateRoleId(roleId)) {
      log.info(
              `Skipping "${roleId}": role ID must not contain "--". Rename the directory to avoid the "--" separator.`,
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
    const childVal = (child as unknown as Record<string, unknown>)[key];
    const parentVal = (parent as unknown as Record<string, unknown>)[key];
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

function formatConfigValue(value: unknown): string {
  if (typeof value === "number") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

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
  raw: Record<string, unknown> | null | undefined,
  roleId: string,
  rawOriginal?: Record<string, unknown> | null,
): DispatchRoleConfig | undefined {
  if (raw == null || typeof raw !== "object") return undefined;
  const original = rawOriginal != null && typeof rawOriginal === "object" ? rawOriginal : undefined;

  const validFields: Record<string, number> = {};
  const knownKeys = [
    "maxInputTokensPerRequest",
    "maxOutputTokensPerRequest",
    "maxCostPerRequest",
    "maxInputTokensPerSession",
    "maxCostPerSession",
    "budgetSampleIntervalMs",
    "backgroundStaleTimeoutMs",
    "syncPromptTimeoutMs",
  ];

  for (const key of knownKeys) {
    const val = (raw as Record<string, unknown>)[key];
    if (val === undefined || val === null) continue;

    const num = parseDispatchPositiveNumber(val, original?.[key]);
    if (num === undefined) {
      log.warn(
        `Skipping "${roleId}" dispatch.${key}: ${formatConfigValue(val)} — must be a finite positive number`,
      );
      continue;
    }

    validFields[key] = num;
  }

  if (Object.keys(validFields).length === 0) return undefined;
  return validFields as unknown as DispatchRoleConfig;
}

function parseSamplingParam(
  raw: unknown,
  roleId: string,
  field: "temperature" | "top_p",
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    log.warn(
      `Skipping "${roleId}" ${field}: ${formatConfigValue(raw)} — must be a finite number between ${min} and ${max}`,
    );
    return undefined;
  }
  return raw;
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
  raw: Record<string, unknown> | null | undefined,
  roleId: string,
): GraphRoleConfig | undefined {
  if (raw == null || typeof raw !== "object") return undefined;

  const orchestration = (raw as Record<string, unknown>).orchestration;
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

  if (raw === null || raw === undefined || typeof raw !== "object") {
    log.info(
      `Skipping "${roleId}": YAML does not contain an object`,
    );
    return null;
  }

  const obj = raw as Record<string, unknown>;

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
    const promptFilePath = pathResolve(dirname(yamlPath), obj.prompt_file);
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

/** Validate a role/subagent skills field, warning about rejected entries. */
function parseSkillNameField(
  raw: unknown,
  context: string,
  field: "skills" | "opencode_skills",
): string[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = splitSkillNames(raw);
  if (parsed.malformed) {
    log.warn(`${context}: "${field}" must be an array of skill names — field ignored`);
    return undefined;
  }
  if (parsed.rejected.length > 0) {
    log.warn(`${context}: ignoring invalid ${field} entries`, {
      rejected: parsed.rejected.map((value) => String(value)),
    });
  }
  return parsed.names;
}

function buildRoleConfig(
  resolved: Record<string, unknown>,
  prompt: string,
  dispatchConfig: DispatchRoleConfig | undefined,
  graphConfig: GraphRoleConfig | undefined,
  memoryConfig: MemoryConfig | undefined,
  roleId: string,
): RoleConfig {
  const skills = parseSkillNameField(resolved.skills, `Role "${roleId}"`, "skills");
  const opencodeSkills = parseSkillNameField(resolved.opencode_skills, `Role "${roleId}"`, "opencode_skills");
  const tools = parseToolsField(resolved.tools, `Role "${roleId}"`, message => log.warn(message));
  const toolField = tools === undefined ? {} : { tools };
  const temperature = parseSamplingParam(resolved.temperature, roleId, "temperature", 0, 2);
  const topP = parseSamplingParam(resolved.top_p, roleId, "top_p", 0, 1);
  return {
    name: resolved.name as string,
    description: (resolved.description as string) ?? "",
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
    ...(resolved.permission != null && typeof resolved.permission === "object"
      ? { permission: resolved.permission as RoleConfig["permission"] }
      : {}),
    ...toolField,
    ...roleToolPreloadField(resolved.tool_preload, resolved.name as string, message => log.warn(message)),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { top_p: topP } : {}),
    ...(Array.isArray(resolved.functions)
      ? { functions: resolved.functions as string[] }
      : {}),
    ...(Array.isArray(resolved.disable_functions)
      ? { disable_functions: resolved.disable_functions as string[] }
      : {}),
    ...(resolved.references != null && typeof resolved.references === "object"
      ? { references: resolved.references as RoleConfig["references"] }
      : {}),
    ...(dispatchConfig ? { dispatch: dispatchConfig } : {}),
    ...(graphConfig ? { graph: graphConfig } : {}),
    ...(memoryConfig === undefined ? {} : { memory: memoryConfig }),
    ...(Array.isArray(resolved.auto_activate)
      ? { auto_activate: resolved.auto_activate as string[] }
      : {}),
    ...(typeof resolved.locked === "boolean"
      ? { locked: resolved.locked }
      : {}),
    ...(typeof resolved.open === "boolean"
      ? { open: resolved.open }
      : {}),
    ...(Array.isArray(resolved.exports)
      ? { exports: resolved.exports as string[] }
      : {}),
    ...(Array.isArray(resolved.open_roles)
      ? { open_roles: resolved.open_roles as string[] }
      : {}),
    ...(typeof resolved.version === "string"
      ? { version: resolved.version }
      : {}),
    ...(resolved.hooks != null && typeof resolved.hooks === "object"
      ? { hooks: resolved.hooks as RoleConfig["hooks"] }
      : {}),
    ...(resolved.copilot != null && typeof resolved.copilot === "object"
      ? { copilot: resolved.copilot as RoleConfig["copilot"] }
      : {}),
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

  const resolved = resolveEnvVarsDeep(obj) as Record<string, unknown>;

  let memoryConfig: MemoryConfig | undefined;
  try {
    memoryConfig = parseMemoryConfig(resolved.memory);
  } catch (error) {
    log.warn(`Skipping "${roleId}": ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  const dispatchConfig = parseDispatchConfig(
    resolved.dispatch as Record<string, unknown> | null | undefined,
    roleId,
    obj.dispatch as Record<string, unknown> | null | undefined,
  );

  const graphConfig = parseGraphConfig(
    resolved.graph as Record<string, unknown> | null | undefined,
    roleId,
  );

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
    if (!mergedMap.has(subagentIdSlug(sa.name))) {
      mergedMap.set(subagentIdSlug(sa.name), sa);
    }
  }

  const config = buildRoleConfig(resolved, prompt, dispatchConfig, graphConfig, memoryConfig, roleId);

  const mergedSubagents = mergedMap.size > 0 ? Array.from(mergedMap.values()) : undefined;
  if (mergedSubagents) {
    config.subagents = mergedSubagents.map((sa) => applyInheritance(config, sa));
  }

  return config;
}
