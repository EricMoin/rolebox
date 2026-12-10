/**
 * Shared configuration plumbing for the browser/desktop use gates.
 *
 * Both gates resolve the same precedence chain: an explicit host option, the
 * global YAML config and the workspace project JSON config. Parsing is shared
 * and cached by `(path, mtime, size)` so building agent configs for many roles
 * does not re-read and re-parse the same documents. A missing file is absent;
 * an unreadable or malformed file is an explicit disabling value.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { roleboxConfigPath } from "../platform/paths.ts";

/** Workspace-relative path of the project config file. */
export const PROJECT_CONFIG_RELATIVE_PATH = join(".rolebox", "config.json");

export type ToolGateConfigFormat = "yaml" | "json";

export interface ToolGateSources {
  /** Explicit false vetoes enablement from any other source. */
  hostOverride?: boolean | undefined;
  globalConfigPath?: string | undefined;
  projectConfigPath?: string | undefined;
  /** Defaults to process.cwd(). */
  workspaceDir?: string | undefined;
}

export interface ResolvedToolGateInputs {
  readonly host: boolean | undefined;
  readonly globalConfig: boolean | undefined;
  readonly projectConfig: boolean | undefined;
  readonly globalConfigPath: string;
  readonly projectConfigPath: string;
  readonly disabledBy: string[];
  readonly enabledBy: string[];
}

type ConfigDocument =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "parsed"; readonly value: unknown };

interface CachedDocument {
  readonly mtimeMs: number;
  readonly size: number;
  readonly document: ConfigDocument;
}

const documentCache = new Map<string, CachedDocument>();

/** Clear parsed-config caches (primarily for tests and explicit reloads). */
export function clearToolUseConfigCache(): void {
  documentCache.clear();
}

function parseDocument(path: string, format: ToolGateConfigFormat): ConfigDocument {
  let stat;
  try {
    stat = statSync(path);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      documentCache.delete(path);
      return { kind: "absent" };
    }
    return { kind: "invalid" };
  }

  const cached = documentCache.get(path);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.document;
  }

  let document: ConfigDocument;
  try {
    const source = readFileSync(path, "utf-8");
    const value = format === "json" ? JSON.parse(source) : parseYaml(source);
    document = { kind: "parsed", value };
  } catch {
    document = { kind: "invalid" };
  }
  documentCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, document });
  return document;
}

/** Missing is distinct from disabled; any supplied non-boolean is disabled. */
export function gateFlagOf(value: unknown): boolean | undefined {
  return value === undefined ? undefined : value === true;
}

function configFlagOf(parsed: unknown, key: string): boolean | undefined {
  if (parsed === undefined) return undefined;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (!Object.hasOwn(parsed, key)) return undefined;
  return gateFlagOf((parsed as Record<string, unknown>)[key]) ?? false;
}

export function readGateSetting(
  path: string,
  key: string,
  format: ToolGateConfigFormat,
): boolean | undefined {
  const document = parseDocument(path, format);
  if (document.kind === "absent") return undefined;
  if (document.kind === "invalid") return false;
  return configFlagOf(document.value, key);
}

/** Resolve the three sources one gate evaluates, without family policy. */
export function resolveGateInputs(
  key: string,
  sources: ToolGateSources = {},
): ResolvedToolGateInputs {
  const host = gateFlagOf(sources.hostOverride);
  const globalConfigPath = sources.globalConfigPath ?? roleboxConfigPath();
  const workspaceDir = sources.workspaceDir ?? process.cwd();
  const projectConfigPath = sources.projectConfigPath ?? join(workspaceDir, PROJECT_CONFIG_RELATIVE_PATH);
  const globalConfig = readGateSetting(globalConfigPath, key, "yaml");
  const projectConfig = readGateSetting(projectConfigPath, key, "json");
  const settings = [
    { name: "the host plugin option", value: host },
    { name: globalConfigPath, value: globalConfig },
    { name: projectConfigPath, value: projectConfig },
  ];
  return {
    host,
    globalConfig,
    projectConfig,
    globalConfigPath,
    projectConfigPath,
    disabledBy: settings.filter(setting => setting.value === false).map(setting => setting.name),
    enabledBy: settings.filter(setting => setting.value === true).map(setting => setting.name),
  };
}
