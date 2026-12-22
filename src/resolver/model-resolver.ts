/**
 * Model resolver for rolebox.
 *
 * Replaces placeholder/bare-name model strings with canonical
 * `provider/model_id` values using a two-source fallback chain:
 *   1. Known models (from the RUNNING harness's catalog — `opencode.jsonc`,
 *      `cordis.patch.yml` or `models.json`) — passthrough if already canonical.
 *   2. User-configurable aliases (from role_config.yaml) — single-hop mapping.
 *
 * Unrecognized models pass through unchanged with a log message.
 * Callers must initialize via `initModelResolver()` before resolving.
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { createSubLogger } from "../logger.ts";
import type { Logger } from "../logger.ts";
import type { ILogObj } from "../logger.ts";
import {
  resolveSyncTarget,
  scanModelsForTarget,
} from "../platform/model-catalog/index.ts";
import { resolvePlatformPaths } from "../platform/registry.ts";

// ── Module-level mutable state (reloaded on every `initModelResolver` call) ──

let log: Logger<ILogObj> = createSubLogger("model-resolver");
let initialized = false;
let knownModelIds: Set<string> = new Set();
let modelAliases: Map<string, string> = new Map();

// Advisory reports already emitted for the current cache generation.  These
// are hot-path guards: resolveModel runs once per role and per subagent on
// every discovery and hot reload, so an identical line must not repeat.
let reportedModels = new Set<string>();
let uninitializedWarned = false;

// ── Transaction support ──────────────────────────────────────────────────

/** Immutable snapshot of the module-level resolver state, for transactions. */
export interface ModelResolverSnapshot {
  readonly initialized: boolean;
  readonly knownModelIds: ReadonlySet<string>;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly reportedModels: ReadonlySet<string>;
  readonly uninitializedWarned: boolean;
}

/**
 * Capture the current resolver cache/report state so a caller (hot reload)
 * can restore it when a later step fails. Returns copies, not live references.
 */
export function snapshotModelResolver(): ModelResolverSnapshot {
  return {
    initialized,
    knownModelIds: new Set(knownModelIds),
    modelAliases: new Map(modelAliases),
    reportedModels: new Set(reportedModels),
    uninitializedWarned,
  };
}

/** Restore a snapshot captured by {@link snapshotModelResolver}. */
export function restoreModelResolverSnapshot(snapshot: ModelResolverSnapshot): void {
  initialized = snapshot.initialized;
  knownModelIds = new Set(snapshot.knownModelIds);
  modelAliases = new Map(snapshot.modelAliases);
  reportedModels = new Set(snapshot.reportedModels);
  uninitializedWarned = snapshot.uninitializedWarned;
}

// ── Test seams ────────────────────────────────────────────────────────────

/** @internal Test seam — swap the module-level logger for a mock. */
export function __setLoggerForTest(mockLog: Logger<ILogObj>): void {
  log = mockLog;
}

/**
 * @internal Test seam — reset all module-level state to defaults.
 *
 * Clears `initialized`, `knownModelIds`, `modelAliases`, the per-generation
 * advisory state (`reportedModels`, `uninitializedWarned`), and restores
 * the default logger. Useful for test isolation between scenario groups.
 */
export function __resetForTest(): void {
  initialized = false;
  knownModelIds = new Set();
  modelAliases = new Map();
  reportedModels = new Set();
  uninitializedWarned = false;
  log = createSubLogger("model-resolver");
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Initialize (or re-initialize) the model resolver from the filesystem.
 *
 * Every call reloads **both** caches from disk — there is no idempotency
 * check and no lazy initialization.  This guarantees that edits to the running
 * harness's model catalog or `role_config.yaml` take effect on the next
 * `initModelResolver()` call (which happens at every bootstrap and
 * hot-reload cycle).
 *
 * Advisory logs are scoped to a cache generation: this call clears
 * `reportedModels` and `uninitializedWarned`, so each distinct unresolvable
 * model is reported once per generation and the not-initialized warning is
 * re-armed.
 *
 * @param configDir — config home of the running harness (contains that
 *   harness's model catalog — `opencode.jsonc` / `cordis.patch.yml` /
 *   `models.json` — and `role_config.yaml`).  When omitted, falls back to the
 *   config home `resolvePlatformPaths(platformId)` resolves; the catalog and
 *   the aliases are always read from the SAME directory.
 * @param platformId — platform identifier of the running harness.  Selects
 *   which harness catalog is read; unknown or omitted falls back to opencode,
 *   matching the lenient `resolvePlatformPaths` contract.  When the harness
 *   declares no models of its own, its catalog seed (opencode) is read from
 *   the seed's own default home.
 */
export function initModelResolver(configDir?: string, platformId?: string): void {
  const dir = configDir ?? resolvePlatformPaths(platformId).configDir;
  const resolvedTarget = resolveSyncTarget(platformId);

  // 1. Load known model IDs from the running harness's catalog (seeded from
  //    opencode when the harness declares no models of its own)
  const models = scanModelsForTarget(resolvedTarget, {
    configDirs: { [resolvedTarget]: dir },
  });
  const nextKnownModelIds = new Set(models.map((m) => m.id));

  // 2. Load model aliases from role_config.yaml
  const nextModelAliases = loadModelAliases(dir);

  // 3. Swap the new generation in together so a failure halfway through cannot
  //    leave a half-updated cache, and re-arm the advisory reports.
  knownModelIds = nextKnownModelIds;
  modelAliases = nextModelAliases;
  reportedModels = new Set();
  uninitializedWarned = false;
  initialized = true;
}

/** How a model string resolved against the current catalog and aliases. */
export type ModelResolutionStatus =
  | "empty"
  | "known"
  | "alias"
  | "unresolved"
  | "uninitialized";

/** Structured result of resolving one model string (no log side effects). */
export interface ModelResolutionDetail {
  readonly input: string;
  readonly resolved: string;
  readonly status: ModelResolutionStatus;
  /** For `alias`: whether the alias target itself is in the known model catalog. */
  readonly aliasTargetKnown?: boolean;
}

/**
 * Explain how one model string resolves without logging. Callers such as the
 * diagnostics command use this to report unresolved models while `resolveModel`
 * keeps its existing advisory logging.
 */
export function resolveModelDetail(model: string): ModelResolutionDetail {
  if (!model || model.trim().length === 0) {
    return { input: model, resolved: model, status: "empty" };
  }
  if (!initialized) {
    return { input: model, resolved: model, status: "uninitialized" };
  }
  if (knownModelIds.has(model)) {
    return { input: model, resolved: model, status: "known" };
  }
  const aliased = modelAliases.get(model);
  if (aliased !== undefined) {
    return {
      input: model,
      resolved: aliased,
      status: "alias",
      aliasTargetKnown: knownModelIds.has(aliased),
    };
  }
  return { input: model, resolved: model, status: "unresolved" };
}

/**
 * Resolve a model string through the fallback chain:
 *
 *   1. Not initialized → warn once per generation + passthrough original.
 *   2. Empty / whitespace-only → passthrough original.
 *   3. Found in `knownModelIds` (from the running harness's catalog) →
 *      passthrough original (already a canonical `provider/model_id`).
 *   4. Found in `modelAliases` → return the **single-hop** mapped value.
 *   5. Neither → `log.info` a hint + passthrough original.  The hint is
 *      emitted at most once per distinct model per generation.
 *
 * Advisory state is per cache generation: `initModelResolver()` and
 * `__resetForTest()` clear it, so a fresh generation re-reports.
 *
 * @param model — the model string to resolve (from a role's `model:` field).
 * @returns The resolved canonical model string, or the original string if
 *          no resolution was possible.
 */
export function resolveModel(model: string): string {
  const detail = resolveModelDetail(model);

  // Guard: empty or whitespace-only → passthrough
  if (detail.status === "empty") {
    return model;
  }

  // Guard: not initialized → warn once per generation + passthrough
  if (detail.status === "uninitialized") {
    if (!uninitializedWarned) {
      uninitializedWarned = true;
      log.warn(
        `Model resolver not initialized; passing through model "${model}" as-is. ` +
          `Call initModelResolver() before resolveModel().`,
      );
    }
    return model;
  }

  // Priority 1/2: known model passthrough or single-hop alias resolution
  if (detail.status === "known" || detail.status === "alias") {
    return detail.resolved;
  }

  // Priority 3: unrecognized → info once per model per generation + passthrough
  if (!reportedModels.has(model)) {
    reportedModels.add(model);
    log.info(
      `Model "${model}" is not a known model and has no alias configured. ` +
        `Passing through as-is. You can add an alias in role_config.yaml under the "model_aliases" key. ` +
        `Example: model_aliases:\n  "${model}": provider/model_id`,
    );
  }
  return model;
}

// ── Internal helpers ──────────────────────────────────────────────────────

/**
 * Narrow an unknown value to a plain (non-array) record, or `null`.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Read and parse `{configDir}/role_config.yaml`, extracting the
 * `model_aliases` map.
 *
 * Graceful degradation — never throws:
 * - Missing file → empty Map (no log).
 * - Malformed YAML → warn + empty Map.
 * - `model_aliases` absent or null → empty Map (no log).
 * - `model_aliases` not a mapping (string, number, boolean, array) →
 *   warn + empty Map.
 * - Invalid alias entries (empty key, non-string value, empty-string value) →
 *   warn for each skipped entry.
 *
 * @param configDir — absolute path to the opencode config directory.
 */
function loadModelAliases(configDir: string): Map<string, string> {
  const configPath = join(configDir, "role_config.yaml");

  if (!existsSync(configPath)) {
    return new Map();
  }

  let parsed: unknown;
  try {
    const raw = readFileSync(configPath, "utf-8");
    parsed = parseYaml(raw);
  } catch {
    log.warn(
      `Failed to parse ${configPath}; model aliases will not be available.`,
    );
    return new Map();
  }

  const doc = asRecord(parsed);
  if (doc === null) {
    return new Map();
  }

  const rawAliases = doc.model_aliases;
  if (rawAliases === undefined || rawAliases === null) {
    return new Map();
  }

  const aliasRecord = asRecord(rawAliases);
  if (aliasRecord === null) {
    const kind = Array.isArray(rawAliases) ? "array" : typeof rawAliases;
    log.warn(
      `Ignoring "model_aliases" in ${configPath}: expected a mapping of name to model id, got ${kind}`,
    );
    return new Map();
  }

  const result = new Map<string, string>();

  for (const [key, value] of Object.entries(aliasRecord)) {
    // Skip empty-string keys (YAML can produce these)
    if (key.length === 0) {
      log.warn(`Skipping empty alias key in ${configPath}`);
      continue;
    }

    // Skip non-string values (number, boolean, null, array, object)
    if (typeof value !== "string") {
      log.warn(
        `Skipping alias "${key}" in ${configPath}: value must be a string, got ${typeof value}`,
      );
      continue;
    }

    // Skip empty-string values
    if (value.length === 0) {
      log.warn(`Skipping alias "${key}" in ${configPath}: value is empty`);
      continue;
    }

    result.set(key, value);
  }

  return result;
}
