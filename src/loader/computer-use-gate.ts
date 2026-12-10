/**
 * Computer use is available by default. An explicit false in the host option,
 * global YAML config or project JSON config disables the family for that boot.
 * Invalid settings also disable it; a missing setting does not override another
 * source. Reading policy never creates or modifies a config file.
 */

import {
  gateFlagOf,
  readGateSetting,
  resolveGateInputs,
  type ToolGateSources,
} from "./tool-use-gate.ts";

export const COMPUTER_USE_CONFIG_KEY = "computerUse";
export { PROJECT_CONFIG_RELATIVE_PATH } from "./tool-use-gate.ts";

export type ComputerUseGateSources = ToolGateSources;

export interface ComputerUseGate {
  readonly enabled: boolean;
  readonly reason: string;
  /** Undefined means the source did not specify a setting. */
  readonly host: boolean | undefined;
  readonly globalConfig: boolean | undefined;
  readonly projectConfig: boolean | undefined;
  readonly globalConfigPath: string;
  readonly projectConfigPath: string;
}

/** Missing is distinct from disabled; any supplied non-boolean is disabled. */
export const computerUseFlagOf = gateFlagOf;

/** Missing files/settings are absent; unreadable or malformed config is disabled. */
export function readComputerUseFromYamlFile(path: string): boolean | undefined {
  return readGateSetting(path, COMPUTER_USE_CONFIG_KEY, "yaml");
}

export function readComputerUseFromJsonFile(path: string): boolean | undefined {
  return readGateSetting(path, COMPUTER_USE_CONFIG_KEY, "json");
}

export function resolveComputerUseGate(sources: ComputerUseGateSources = {}): ComputerUseGate {
  const inputs = resolveGateInputs(COMPUTER_USE_CONFIG_KEY, sources);
  const { host, globalConfig, projectConfig, globalConfigPath, projectConfigPath } = inputs;
  const enabled = inputs.disabledBy.length === 0;
  const reason = enabled
    ? inputs.enabledBy.length
      ? `Computer use ENABLED by ${inputs.enabledBy.join(", ")}.`
      : "Computer use ENABLED by default."
    : `Computer use is OFF: ${inputs.disabledBy.join(", ")} sets ${COMPUTER_USE_CONFIG_KEY}: false or contains an invalid setting. ` +
      "Every disabling setting must be cleared before the computer_* family can be registered.";
  return { enabled, reason, host, globalConfig, projectConfig, globalConfigPath, projectConfigPath };
}
