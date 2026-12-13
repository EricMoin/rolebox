import { isValidFunctionName } from "../function/names.ts";
import type { CopilotConfig } from "../copilot/types.ts";
import type { HooksBlock, CustomHookConfig } from "../hooks/custom/types.ts";
import type { PermissionConfig, ReferenceEntry } from "../types.ts";
import { WorkspacePathError, resolveWithinRoot } from "../utils/workspace-path.ts";
import { splitSkillNames } from "../utils/skill-name.ts";
import { isPlainRecord, isValidRoleId } from "./validation.ts";

export type FieldWarn = (message: string, details?: Record<string, unknown>) => void;

export function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function parseStringArray(
  raw: unknown,
  context: string,
  field: string,
  expected: string,
  isValidItem: (value: string) => boolean,
  warn: FieldWarn,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    warn(`${context}: "${field}" must be an array of ${expected} — field ignored`);
    return undefined;
  }
  const accepted: string[] = [];
  const rejected: unknown[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.length > 0 && isValidItem(entry)) {
      accepted.push(entry);
    } else {
      rejected.push(entry);
    }
  }
  if (rejected.length > 0) {
    warn(
      `${context}: ignoring invalid ${field} entries: ${rejected.map(formatFieldValue).join(", ")}`,
    );
  }
  return accepted;
}

export function parseSkillNameField(
  raw: unknown,
  context: string,
  field: string,
  warn: FieldWarn,
): string[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = splitSkillNames(raw);
  if (parsed.malformed) {
    warn(`${context}: "${field}" must be an array of skill names — field ignored`);
    return undefined;
  }
  if (parsed.rejected.length > 0) {
    warn(`${context}: ignoring invalid ${field} entries`, {
      rejected: parsed.rejected.map((value) => String(value)),
    });
  }
  return parsed.names;
}

export function parseSamplingParam(
  raw: unknown,
  context: string,
  field: "temperature" | "top_p",
  min: number,
  max: number,
  warn: FieldWarn,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    warn(
      `Skipping ${context} ${field}: ${formatFieldValue(raw)} — must be a finite number between ${min} and ${max}`,
    );
    return undefined;
  }
  return raw;
}

export function parseFunctionNameArray(
  raw: unknown,
  context: string,
  field: string,
  warn: FieldWarn,
): string[] | undefined {
  return parseStringArray(raw, context, field, "function names", isValidFunctionName, warn);
}

export function parseRoleIdArray(
  raw: unknown,
  context: string,
  field: string,
  warn: FieldWarn,
): string[] | undefined {
  return parseStringArray(raw, context, field, "role IDs", isValidRoleId, warn);
}

export function parseDescriptionField(
  raw: unknown,
  context: string,
  warn: FieldWarn,
): string {
  if (raw === undefined) return "";
  if (typeof raw === "string") return raw;
  warn(`${context}: "description" must be a string — field ignored`);
  return "";
}

export function parsePermissionField(
  raw: unknown,
  context: string,
  warn: FieldWarn,
): PermissionConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    warn(`${context}: "permission" must be an object — field ignored`);
    return undefined;
  }
  const result: PermissionConfig = {};
  for (const key of ["allow", "deny"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (
      Array.isArray(value) &&
      value.every((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    ) {
      result[key] = [...value];
    } else {
      warn(`${context}: "permission.${key}" must be an array of non-empty strings — field ignored`);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function parseReferencesField(
  raw: unknown,
  context: string,
  rootDir: string,
  warn: FieldWarn,
): Record<string, string | ReferenceEntry> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    warn(`${context}: "references" must be a mapping of name to path or {path, description} — field ignored`);
    return undefined;
  }
  const entries: Array<[string, string | ReferenceEntry]> = [];
  for (const [name, entry] of Object.entries(raw)) {
    if (typeof name !== "string" || name.trim() === "") {
      warn(`${context}: invalid references entry name — entry ignored`);
      continue;
    }
    let path: string | undefined;
    let description: string | undefined;
    if (typeof entry === "string") {
      path = entry;
    } else if (isPlainRecord(entry)) {
      if (typeof entry.path === "string") path = entry.path;
      if (typeof entry.description === "string") description = entry.description;
      else if (entry.description !== undefined) {
        warn(`${context}: references.${name}.description must be a string — entry ignored`);
        continue;
      }
    }
    if (path === undefined || path.trim() === "") {
      warn(`${context}: references.${name} must be a non-empty path string or an object with a path — entry ignored`);
      continue;
    }
    if (entry !== null && typeof entry === "object" && !isPlainRecord(entry)) {
      warn(`${context}: references.${name} must be a path string or an object with a path — entry ignored`);
      continue;
    }
    try {
      resolveWithinRoot(rootDir, path);
    } catch (error) {
      const reason = error instanceof WorkspacePathError ? error.message : String(error);
      warn(`${context}: references.${name} path is outside the role directory (${reason}) — entry ignored`);
      continue;
    }
    entries.push([
      name,
      description === undefined ? path : { path, ...(description === undefined ? {} : { description }) },
    ]);
  }
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries);
}

function parseCustomHooks(
  raw: unknown,
  context: string,
  warn: FieldWarn,
): CustomHookConfig[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    warn(`${context}: "hooks.custom" must be an array — field ignored`);
    return undefined;
  }
  const hooks: CustomHookConfig[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index];
    const label = `hooks.custom[${index}]`;
    if (!isPlainRecord(entry)) {
      warn(`${context}: ${label} must be an object — entry ignored`);
      continue;
    }
    if (typeof entry.name !== "string" || entry.name.trim() === "") {
      warn(`${context}: ${label}.name must be a non-empty string — entry ignored`);
      continue;
    }
    if (typeof entry.module !== "string" || entry.module.trim() === "") {
      warn(`${context}: ${label}.module must be a non-empty string — entry ignored`);
      continue;
    }
    if (
      !Array.isArray(entry.events) ||
      !entry.events.every((event): event is string => typeof event === "string" && event.trim() !== "")
    ) {
      warn(`${context}: ${label}.events must be an array of event names — entry ignored`);
      continue;
    }
    const hook: CustomHookConfig = {
      name: entry.name,
      events: [...entry.events] as CustomHookConfig["events"],
      module: entry.module,
    };
    if (entry.description !== undefined) {
      if (typeof entry.description === "string") hook.description = entry.description;
      else warn(`${context}: ${label}.description must be a string — field ignored`);
    }
    if (entry.config !== undefined) {
      if (isPlainRecord(entry.config)) hook.config = { ...entry.config };
      else warn(`${context}: ${label}.config must be an object — field ignored`);
    }
    if (entry.priority !== undefined) {
      if (typeof entry.priority === "number" && Number.isFinite(entry.priority)) hook.priority = entry.priority;
      else warn(`${context}: ${label}.priority must be a finite number — field ignored`);
    }
    if (entry.phase !== undefined) {
      if (entry.phase === "before" || entry.phase === "after") hook.phase = entry.phase;
      else warn(`${context}: ${label}.phase must be "before" or "after" — field ignored`);
    }
    if (entry.filter !== undefined) {
      if (isPlainRecord(entry.filter)) hook.filter = entry.filter as CustomHookConfig["filter"];
      else warn(`${context}: ${label}.filter must be an object — field ignored`);
    }
    hooks.push(hook);
  }
  return hooks;
}

export function parseHooksField(
  raw: unknown,
  context: string,
  warn: FieldWarn,
): HooksBlock | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    warn(`${context}: "hooks" must be an object — field ignored`);
    return undefined;
  }
  const result: HooksBlock = {};
  if (raw.builtin !== undefined) {
    if (isPlainRecord(raw.builtin) && Object.values(raw.builtin).every((value) => typeof value === "boolean")) {
      result.builtin = { ...(raw.builtin as Record<string, boolean>) };
    } else {
      warn(`${context}: "hooks.builtin" must be a mapping of hook names to booleans — field ignored`);
    }
  }
  const custom = parseCustomHooks(raw.custom, context, warn);
  if (custom !== undefined) {
    if (custom.length > 0) result.custom = custom;
  }
  if (raw.recovery !== undefined) {
    if (isPlainRecord(raw.recovery)) {
      result.recovery = raw.recovery as unknown as HooksBlock["recovery"];
    } else {
      warn(`${context}: "hooks.recovery" must be an object — field ignored`);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function parseCopilotField(
  raw: unknown,
  context: string,
  warn: FieldWarn,
): CopilotConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    warn(`${context}: "copilot" must be an object — field ignored`);
    return undefined;
  }
  if (raw.draft !== undefined && !isPlainRecord(raw.draft)) {
    warn(`${context}: "copilot.draft" must be an object — field ignored`);
    return undefined;
  }
  return raw as unknown as CopilotConfig;
}
