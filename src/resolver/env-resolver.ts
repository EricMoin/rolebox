/**
 * Environment variable resolver for rolebox.
 *
 * Replaces `{env:VARIABLE_NAME}` patterns in strings with the corresponding
 * environment variable value. If the variable is not set, the original pattern
 * is preserved and an info message is logged.
 */

import { createSubLogger } from "../logger.ts";
import type { Logger } from "../logger.ts";
import type { ILogObj } from "../logger.ts";
import { recordRoleDiagnostic } from "../role-diagnostics.ts";

const ENV_VAR_PATTERN = /(?<!\{env:)\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

let log: Logger<ILogObj> = createSubLogger("env-resolver");

/** @internal Test seam — swap the module-level logger for a mock. */
export function __setLoggerForTest(mockLog: Logger<ILogObj>): void {
  log = mockLog;
}

/**
 * Replace `{env:VARIABLE_NAME}` placeholders with actual environment values.
 *
 * @param value - The string potentially containing env var placeholders.
 * @returns The resolved string with environment variables substituted.
 *          Unresolvable placeholders are left as-is.
 */
export function resolveEnvVars(value: string): string {
  return value.replace(ENV_VAR_PATTERN, (match, varName: string) => {
    const envValue = process.env[varName];
    if (envValue === undefined) {
      const message = `Environment variable "${varName}" is not set; keeping placeholder "${match}". Set it with: export ${varName}=value`;
      if (!recordRoleDiagnostic({ severity: "warning", code: "env-missing", message })) {
        log.info(message);
      }
      return match;
    }
    return envValue;
  });
}

/**
 * Deep-resolve all string values in an object/array tree.
 *
 * Recursively walks through nested objects and arrays, resolving any
 * `{env:VARIABLE_NAME}` patterns found in string values.
 *
 * @param obj - The value to resolve (string, object, array, or primitive).
 * @returns A deeply resolved copy of the input.
 */
const MAX_DEEP_RESOLVE_DEPTH = 64;

export function resolveEnvVarsDeep(obj: unknown): unknown {
  const ancestors = new WeakSet<object>();
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > MAX_DEEP_RESOLVE_DEPTH) {
      throw new Error(
        `Configuration is nested too deeply (limit ${MAX_DEEP_RESOLVE_DEPTH})`,
      );
    }
    if (typeof value === 'string') {
      return resolveEnvVars(value);
    }

    if (Array.isArray(value)) {
      if (ancestors.has(value)) {
        throw new Error('Configuration contains a circular YAML alias');
      }
      ancestors.add(value);
      try {
        return value.map((item) => walk(item, depth + 1));
      } finally {
        ancestors.delete(value);
      }
    }

    if (value !== null && typeof value === 'object') {
      // Only plain records are structural containers here. Non-plain YAML
      // values (timestamps, !!binary byte arrays, class instances) must keep
      // their identity so later field validators can reject them instead of
      // seeing an emptied/rekeyed plain object.
      const prototype = Object.getPrototypeOf(value) as unknown;
      if (prototype !== Object.prototype && prototype !== null) return value;
      if (ancestors.has(value)) {
        throw new Error('Configuration contains a circular YAML alias');
      }
      ancestors.add(value);
      try {
        return Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, walk(entry, depth + 1)]),
        );
      } finally {
        ancestors.delete(value);
      }
    }

    return value;
  };
  return walk(obj, 0);
}
