/**
 * Internal helpers shared by the per-harness model catalog readers.
 *
 * The readers keep their own harness-specific document shapes; only the
 * generic narrowing and option construction live here so the acceptance
 * primitives cannot drift between harnesses.
 *
 * @module
 */

import type { ModelOption } from "./types.ts";

/**
 * Narrow an unknown value to a plain object record.
 *
 * Arrays are rejected along with `null` and primitives, so an array-valued
 * map node is skipped instead of being read as an index-keyed map.
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Read a non-empty string, or null for anything else. */
export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Build a `<provider>/<model id>` option; the display name falls back to the model id. */
export function providerModelOption(
  provider: string,
  modelId: string,
  rawName?: unknown,
): ModelOption {
  return {
    id: `${provider}/${modelId}`,
    name: nonEmptyString(rawName) ?? modelId,
    provider,
  };
}

/** Sort model options by id in place. */
export function sortModelOptions(options: ModelOption[]): ModelOption[] {
  return options.sort((a, b) => a.id.localeCompare(b.id));
}
