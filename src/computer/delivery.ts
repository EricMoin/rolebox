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
 * File parsing and the `(path, mtimeMs, size)` document cache live in the
 * shared config-file layer; this module keeps its own precedence, fail-closed
 * error formatting and cache instance.
 */

import { roleboxConfigPath } from "../platform/paths.ts";
import {
  configErrorCode,
  createConfigDocumentCache,
  isConfigRecord,
  projectConfigPath,
  readCachedConfigFile,
  type ConfigFormat,
} from "../loader/config-file.ts";
import type { ComputerDeliveryMode } from "../platform/system/types.ts";

export const COMPUTER_DELIVERY_CONFIG_KEY = "computerDelivery";
export const COMPUTER_DELIVERY_ENV_KEY = "ROLEBOX_COMPUTER_DELIVERY";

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

const configCache = createConfigDocumentCache();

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
  format: ConfigFormat,
  allowInaccessibleDefault: boolean,
): FileReadResult {
  const read = readCachedConfigFile(path, format, configCache, { allowInaccessibleDefault });

  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "stat-error") {
    const code = configErrorCode(read.error);
    return {
      kind: "invalid",
      error: `could not read ${COMPUTER_DELIVERY_CONFIG_KEY} from ${path}: ${code || "stat failed"}`,
    };
  }
  if (read.kind === "invalid") {
    const detail = read.error instanceof Error ? read.error.message : String(read.error);
    return {
      kind: "invalid",
      error: `could not parse ${path} while checking ${COMPUTER_DELIVERY_CONFIG_KEY} (${detail}); refusing to silently default to foreground.`,
    };
  }

  const parsed = read.value;
  if (parsed === undefined || parsed === null) {
    return { kind: "absent" };
  }
  if (!isConfigRecord(parsed)) {
    return {
      kind: "invalid",
      error: `${path} is not a valid config object; refusing to default ${COMPUTER_DELIVERY_CONFIG_KEY} to foreground.`,
    };
  }
  if (!Object.hasOwn(parsed, COMPUTER_DELIVERY_CONFIG_KEY)) {
    return { kind: "absent" };
  }
  const raw = parsed[COMPUTER_DELIVERY_CONFIG_KEY];
  const mode = parseComputerDeliveryMode(raw);
  if (mode !== undefined) return { kind: "value", mode };
  return {
    kind: "invalid",
    error: `invalid ${COMPUTER_DELIVERY_CONFIG_KEY} value ${JSON.stringify(raw)} in ${path}; expected "foreground", "background", or "auto" (refusing to silently default to foreground).`,
  };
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
  const projectConfigFile = sources.projectConfigPath ?? projectConfigPath(workspaceDir);
  const project = readConfigDelivery(projectConfigFile, "json", false);
  if (project.kind === "invalid") return { ok: false, error: project.error };
  if (project.kind === "value") return { ok: true, mode: project.mode, source: "project" };

  const globalConfigFile = sources.globalConfigPath ?? roleboxConfigPath();
  const global = readConfigDelivery(
    globalConfigFile,
    "yaml",
    sources.globalConfigPath === undefined,
  );
  if (global.kind === "invalid") return { ok: false, error: global.error };
  if (global.kind === "value") return { ok: true, mode: global.mode, source: "global" };

  return { ok: true, mode: "foreground", source: "default" };
}
