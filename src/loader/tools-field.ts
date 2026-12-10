/**
 * Normalize a role/subagent `tools:` map.
 *
 * Loader input is untrusted YAML: only literal booleans are valid policy
 * values. A malformed map fails closed (every tool disabled) and a non-boolean
 * entry is treated as a denial, so hosts never see a truthy string such as
 * "false" flip a family from deny to allow.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

export function parseToolsField(
  raw: unknown,
  context: string,
  warn: (message: string) => void,
): Record<string, boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    warn(`${context}: "tools" must be a map of tool names to booleans — treating every tool as disabled`);
    return { "*": false };
  }
  const entries = Object.entries(raw);
  const invalid: string[] = [];
  const normalized: Array<[string, boolean]> = [];
  for (const [name, value] of entries) {
    if (typeof value === "boolean") {
      normalized.push([name, value]);
    } else {
      invalid.push(name);
      normalized.push([name, false]);
    }
  }
  if (invalid.length > 0) {
    warn(`${context}: invalid non-boolean "tools" entries are disabled: ${invalid.join(", ")}`);
  }
  return Object.fromEntries(normalized);
}
