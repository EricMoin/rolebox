/**
 * Runtime host delivery policy resolution for computer-use tools.
 *
 * Precedence:
 *   1. Explicit per-call `delivery` argument
 *   2. `ROLEBOX_COMPUTER_DELIVERY` environment variable
 *   3. `<workspace>/.rolebox/config.json` (`computerDelivery`)
 *   4. `<rolebox-config-home>/config.yaml` (`computerDelivery`)
 *   5. Default `"foreground"`
 *
 * Fail-closed: an invalid value in the environment or a config file, or a
 * malformed config file, returns `{ ok: false, error }` instead of silently
 * falling back to `"foreground"` and moving the host mouse.
 *
 * File parses are cached by `(path, mtimeMs, size)` so repeated input gestures
 * do not re-parse JSON/YAML on every call.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { roleboxConfigPath } from "../platform/paths.ts";
import type { ComputerDeliveryMode } from "../platform/system/types.ts";

export const COMPUTER_DELIVERY_CONFIG_KEY = "computerDelivery";
export const COMPUTER_DELIVERY_ENV_KEY = "ROLEBOX_COMPUTER_DELIVERY";
const PROJECT_CONFIG_RELATIVE_PATH = join(".rolebox", "config.json");

export type ComputerDeliverySource = "override" | "env" | "project" | "global" | "default";

export type ComputerDeliveryResolution =
  | { readonly ok: true; readonly mode: ComputerDeliveryMode; readonly source: ComputerDeliverySource }
  | { readonly ok: false; readonly error: string };

export interface ComputerDeliverySources {
  readonly override?: ComputerDeliveryMode | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly globalConfigPath?: string | undefined;
  readonly projectConfigPath?: string | undefined;
  readonly workspaceDir?: string | undefined;
}

type FileReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "value"; readonly mode: ComputerDeliveryMode }
  | { readonly kind: "invalid"; readonly error: string };

interface CachedConfigEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly result: FileReadResult;
}

const configCache = new Map<string, CachedConfigEntry>();

/** Clear the mtime-indexed config cache (primarily for tests). */
export function clearComputerDeliveryCache(): void {
  configCache.clear();
}

export function parseComputerDeliveryMode(value: unknown): ComputerDeliveryMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "foreground" || normalized === "background" || normalized === "auto") return normalized;
  return undefined;
}

function readConfigDelivery(
  path: string,
  parse: (source: string) => unknown,
  allowInaccessibleDefault: boolean,
): FileReadResult {
  let stat;
  try {
    stat = statSync(path);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      configCache.delete(path);
      return { kind: "absent" };
    }
    if (allowInaccessibleDefault && (code === "EPERM" || code === "EACCES")) {
      configCache.delete(path);
      return { kind: "absent" };
    }
    return { kind: "invalid", error: `could not read ${COMPUTER_DELIVERY_CONFIG_KEY} from ${path}: ${code || "stat failed"}` };
  }

  const cached = configCache.get(path);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  let result: FileReadResult;
  try {
    const parsed = parse(readFileSync(path, "utf-8"));
    if (parsed === undefined || parsed === null) {
      result = { kind: "absent" };
    } else if (typeof parsed !== "object" || Array.isArray(parsed)) {
      result = {
        kind: "invalid",
        error: `${path} is not a valid config object; refusing to default ${COMPUTER_DELIVERY_CONFIG_KEY} to foreground.`,
      };
    } else if (!Object.hasOwn(parsed, COMPUTER_DELIVERY_CONFIG_KEY)) {
      result = { kind: "absent" };
    } else {
      const raw = (parsed as Record<string, unknown>)[COMPUTER_DELIVERY_CONFIG_KEY];
      const mode = parseComputerDeliveryMode(raw);
      result = mode !== undefined
        ? { kind: "value", mode }
        : {
            kind: "invalid",
            error: `invalid ${COMPUTER_DELIVERY_CONFIG_KEY} value ${JSON.stringify(raw)} in ${path}; expected "foreground", "background", or "auto" (refusing to silently default to foreground).`,
          };
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    result = {
      kind: "invalid",
      error: `could not parse ${path} while checking ${COMPUTER_DELIVERY_CONFIG_KEY} (${detail}); refusing to silently default to foreground.`,
    };
  }

  configCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  return result;
}

export function resolveComputerDelivery(sources: ComputerDeliverySources = {}): ComputerDeliveryResolution {
  if (sources.override !== undefined) {
    return { ok: true, mode: sources.override, source: "override" };
  }

  const env = sources.env ?? process.env;
  const rawEnv = env[COMPUTER_DELIVERY_ENV_KEY];
  if (rawEnv !== undefined && rawEnv.trim().length > 0) {
    const parsedEnv = parseComputerDeliveryMode(rawEnv);
    if (parsedEnv === undefined) {
      return {
        ok: false,
        error: `invalid ${COMPUTER_DELIVERY_ENV_KEY}=${JSON.stringify(rawEnv)}; expected "foreground", "background", or "auto" (refusing to silently default to foreground).`,
      };
    }
    return { ok: true, mode: parsedEnv, source: "env" };
  }

  const workspaceDir = sources.workspaceDir ?? process.cwd();
  const projectConfigPath = sources.projectConfigPath ?? join(workspaceDir, PROJECT_CONFIG_RELATIVE_PATH);
  const project = readConfigDelivery(projectConfigPath, JSON.parse, false);
  if (project.kind === "invalid") return { ok: false, error: project.error };
  if (project.kind === "value") return { ok: true, mode: project.mode, source: "project" };

  const globalConfigPath = sources.globalConfigPath ?? roleboxConfigPath();
  const global = readConfigDelivery(globalConfigPath, parseYaml, sources.globalConfigPath === undefined);
  if (global.kind === "invalid") return { ok: false, error: global.error };
  if (global.kind === "value") return { ok: true, mode: global.mode, source: "global" };

  return { ok: true, mode: "foreground", source: "default" };
}
