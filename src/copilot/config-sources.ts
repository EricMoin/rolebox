/**
 * Copilot draft config sources.
 *
 * Runtime `copilot.draft` settings are composed from three precedence sources:
 *
 *   1. the acting role's `copilot` block (`role.yaml`),
 *   2. the project file `<workspace>/.rolebox/config.json` (its `copilot` key),
 *   3. the global file `<rolebox-config-home>/config.yaml` (its `copilot` key,
 *      the path from {@link getConfigPath}).
 *
 * This module reads the two FILE sources once at boot. There is no watching:
 * edit a file and restart the host (or reload the plugin) to apply it.
 *
 * Missing files are simply absent. An unreadable or malformed file warns and is
 * treated as absent as well, so a broken project/global file can never fail the
 * boot; reading never creates or modifies a file. Only the top-level `copilot`
 * key is read — every other key in the file belongs to another subsystem.
 * Path and decoding/validation primitives are shared with the other config
 * consumers through `loader/config-file.ts`.
 *
 * @module
 */

import { getConfigPath } from "../cli/config.ts";
import {
  isConfigRecord,
  projectConfigPath,
  readConfigFile,
  type ConfigFormat,
} from "../loader/config-file.ts";
import { createSubLogger } from "../logger.ts";
import type { Logger } from "../logger.ts";
import type { ILogObj } from "../logger.ts";
import { parseCopilotDraftFragment } from "./config.ts";
import type { CopilotDraftFragment } from "./types.ts";

const log: Logger<ILogObj> = createSubLogger("copilot-config");

export { PROJECT_CONFIG_RELATIVE_PATH } from "../loader/config-file.ts";

// ── Paths ───────────────────────────────────────────────────────────

/**
 * Absolute project config path for one workspace
 * (`<workspace>/.rolebox/config.json`).
 *
 * @param workspace - Absolute path to the workspace root.
 * @returns The project config file path.
 */
export function projectCopilotConfigPath(workspace: string): string {
  return projectConfigPath(workspace);
}

/**
 * Absolute global rolebox config path
 * (`<rolebox-config-home>/config.yaml`, resolved by the CLI paths module).
 *
 * @returns The global config file path.
 */
export function globalCopilotConfigPath(): string {
  return getConfigPath();
}

// ── File readers ────────────────────────────────────────────────────

/**
 * Read the `copilot` block from a JSON config file.
 *
 * Missing file → `undefined`. Unreadable, malformed JSON or a non-object
 * document/`copilot` value → one warning and `undefined`. Never throws and
 * never creates the file.
 *
 * @param path - Absolute path to the JSON config file.
 * @returns The parsed fragment, or `undefined` when there is nothing usable.
 */
export function readCopilotFragmentFromJsonFile(
  path: string,
): CopilotDraftFragment | undefined {
  return readCopilotFragment(path, "json");
}

/**
 * Read the `copilot` block from a YAML config file.
 *
 * Missing file → `undefined`. Unreadable, malformed YAML or a non-object
 * document/`copilot` value → one warning and `undefined`. Never throws and
 * never creates the file.
 *
 * @param path - Absolute path to the YAML config file.
 * @returns The parsed fragment, or `undefined` when there is nothing usable.
 */
export function readCopilotFragmentFromYamlFile(
  path: string,
): CopilotDraftFragment | undefined {
  return readCopilotFragment(path, "yaml");
}

/**
 * Read + parse one file source through the shared config-file decoder while
 * keeping the copilot-specific warnings and key extraction.
 */
function readCopilotFragment(
  path: string,
  format: ConfigFormat,
): CopilotDraftFragment | undefined {
  // Preserve the copilot reader's narrower missing-file classification:
  // ENOENT is the normal unconfigured case; other read errors (including
  // ENOTDIR from a non-directory parent) still warn like before.
  const document = readConfigFile(path, format, { absentErrorCodes: ["ENOENT"] });
  if (document.kind === "absent") return undefined;
  if (document.kind === "invalid") {
    if (document.stage === "read") {
      log.warn(`Failed to read copilot config from ${path}`, {
        error: String(document.error),
      });
    } else {
      log.warn(`Failed to parse copilot config from ${path}`, {
        error: String(document.error),
      });
    }
    return undefined;
  }

  const parsed = document.value;
  if (!isConfigRecord(parsed)) {
    log.warn(`Copilot config in ${path} is not an object; ignoring`);
    return undefined;
  }
  if (!Object.hasOwn(parsed, "copilot")) return undefined;
  const copilot = parsed.copilot;
  if (!isConfigRecord(copilot)) {
    log.warn(
      `Invalid "copilot" value in ${path}; expected object, got ${typeof copilot}`,
    );
    return undefined;
  }

  return parseCopilotDraftFragment(copilot);
}
