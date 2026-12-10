/**
 * Browser use follows the explicit `browseUse` setting when one is configured,
 * and AUTO-DETECTION when none is: `playwright` is an optional dependency, so a
 * machine that never installed it gets no dead `browse_*` tool surface.
 *
 * - any explicit `false`, or an invalid/unreadable setting, disables the family
 *   for that boot (fail closed);
 * - any explicit `true` enables it, even when the driver is absent — the family
 *   is then registered so `browse_status` can report the missing dependency and
 *   its install guidance;
 * - with no explicit setting the gate is on exactly when `playwright` resolves
 *   from rolebox (`createRequire(...).resolve()`, which never loads the module).
 *
 * Reading policy never creates or modifies a config file.
 */

import { detectPlaywright, PLAYWRIGHT_GUIDANCE } from "../browse/availability.ts";
import {
  gateFlagOf,
  readGateSetting,
  resolveGateInputs,
  type ToolGateSources,
} from "./tool-use-gate.ts";

export const BROWSE_USE_CONFIG_KEY = "browseUse";

export interface BrowseUseGateSources extends ToolGateSources {
  /**
   * The driver probe result. Omitted probes `playwright` from rolebox; a test
   * or host that already knows the answer passes it instead.
   */
  driverAvailable?: boolean | undefined;
}

/** Whether the optional driver can be reached, and where it resolved to. */
export interface BrowseUseDriver {
  readonly available: boolean;
  /** Absolute path of the resolved `playwright` entry point, when available. */
  readonly resolvedPath?: string;
}

export interface BrowseUseGate {
  readonly enabled: boolean;
  readonly reason: string;
  /** Undefined means the source did not specify a setting. */
  readonly host: boolean | undefined;
  readonly globalConfig: boolean | undefined;
  readonly projectConfig: boolean | undefined;
  readonly globalConfigPath: string;
  readonly projectConfigPath: string;
  readonly driver: BrowseUseDriver;
}

/** Missing is distinct from disabled; any supplied non-boolean is disabled. */
export const browseUseFlagOf = gateFlagOf;

/** Missing files/settings are absent; unreadable or malformed config is disabled. */
export function readBrowseUseFromYamlFile(path: string): boolean | undefined {
  return readGateSetting(path, BROWSE_USE_CONFIG_KEY, "yaml");
}

export function readBrowseUseFromJsonFile(path: string): boolean | undefined {
  return readGateSetting(path, BROWSE_USE_CONFIG_KEY, "json");
}

let driverProbe: BrowseUseDriver | undefined;

/** Forget the cached optional-driver probe (tests or an explicit reload). */
export function clearBrowseUseDriverCache(): void {
  driverProbe = undefined;
}

/** Resolve the driver once, without loading it — a resolve() never evaluates. */
function resolveDriver(driverAvailable: boolean | undefined): BrowseUseDriver {
  if (driverAvailable === false) return { available: false };
  if (driverAvailable === true) return { available: true };
  if (driverProbe !== undefined) return driverProbe;
  const probe = detectPlaywright();
  driverProbe = probe.resolvedPath === undefined
    ? { available: probe.available }
    : { available: probe.available, resolvedPath: probe.resolvedPath };
  return driverProbe;
}

function driverDetail(driver: BrowseUseDriver): string {
  return driver.available
    ? driver.resolvedPath === undefined ? "the playwright driver resolves from rolebox" : `the playwright driver resolves to ${driver.resolvedPath}`
    : "the playwright driver is not resolvable from rolebox";
}

export function resolveBrowseUseGate(sources: BrowseUseGateSources = {}): BrowseUseGate {
  const inputs = resolveGateInputs(BROWSE_USE_CONFIG_KEY, sources);
  const driver = resolveDriver(sources.driverAvailable);
  const { host, globalConfig, projectConfig, globalConfigPath, projectConfigPath } = inputs;

  if (inputs.disabledBy.length > 0) {
    return {
      enabled: false,
      reason: `Browse use is OFF: ${inputs.disabledBy.join(", ")} sets ${BROWSE_USE_CONFIG_KEY}: false or contains an invalid setting. ` +
        "Every disabling setting must be cleared before the browse_* family can be registered.",
      host, globalConfig, projectConfig, globalConfigPath, projectConfigPath, driver,
    };
  }

  if (inputs.enabledBy.length > 0) {
    const reason = driver.available
      ? `Browse use ENABLED by ${inputs.enabledBy.join(", ")}; ${driverDetail(driver)}.`
      : `Browse use ENABLED by ${inputs.enabledBy.join(", ")} even though ${driverDetail(driver)}; the family is registered so ` +
        `browse_status reports the missing dependency. ${PLAYWRIGHT_GUIDANCE}`;
    return { enabled: true, reason, host, globalConfig, projectConfig, globalConfigPath, projectConfigPath, driver };
  }

  const reason = driver.available
    ? `Browse use ENABLED by auto-detection: no ${BROWSE_USE_CONFIG_KEY} setting is configured and ${driverDetail(driver)}.`
    : `Browse use is OFF: no ${BROWSE_USE_CONFIG_KEY} setting is configured and ${driverDetail(driver)}. ` +
      `Or set ${BROWSE_USE_CONFIG_KEY}: true to register the family anyway, in which case browse_status reports the ` +
      `missing dependency instead of the tools being absent. ${PLAYWRIGHT_GUIDANCE}`;
  return { enabled: driver.available, reason, host, globalConfig, projectConfig, globalConfigPath, projectConfigPath, driver };
}
