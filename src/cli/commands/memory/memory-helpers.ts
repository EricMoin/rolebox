/**
 * Shared helpers for memory CLI commands.
 *
 * @module
 */

import {
  MEMORY_CATEGORIES,
  MEMORY_RELEVANCE_LEVELS,
  MEMORY_SCOPES,
  MEMORY_SCOPE_FILTERS,
  type MemoryCategory,
  type MemoryRelevance,
  type MemoryScope,
} from "../../../memory/types.ts";
import { parseChoiceOption, UsageError } from "../../support/errors.ts";

export { resolveProjectRoot } from "../../fs-utils.ts";

export const MEMORY_JSON_ARG = {
  type: "boolean" as const,
  description: "Output as JSON",
};

export function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "\u2026";
}

export function parseMemoryScope(value: string): MemoryScope {
  return parseChoiceOption(value, MEMORY_SCOPES, {
    name: "scope",
    message: `--scope must be one of: ${MEMORY_SCOPES.join(", ")}`,
  });
}

export function parseMemoryScopeFilter(value: string): MemoryScope | "both" {
  return parseChoiceOption(value, MEMORY_SCOPE_FILTERS, {
    name: "scope",
    message: `--scope must be one of: ${MEMORY_SCOPE_FILTERS.join(", ")}`,
  });
}

export function parseMemoryCategory(value: string): MemoryCategory {
  return parseChoiceOption(value, MEMORY_CATEGORIES, {
    name: "category",
    message: `--category must be one of: ${MEMORY_CATEGORIES.join(", ")}`,
  });
}

export function parseMemoryRelevance(value: string): MemoryRelevance {
  return parseChoiceOption(value, MEMORY_RELEVANCE_LEVELS, {
    name: "relevance",
    message: `--relevance must be one of: ${MEMORY_RELEVANCE_LEVELS.join(", ")}`,
  });
}

/** Parse a comma-separated option into trimmed, de-duplicated entries. */
export function parseListOption(value: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of value.split(",")) {
    const item = part.trim();
    if (item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    items.push(item);
  }
  return items;
}

export function validateMemoryTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new UsageError("Memory title must be a non-empty string");
  }
  if (value.length > 200) {
    throw new UsageError("Memory title must be at most 200 characters");
  }
  return value;
}

export function validateMemoryContent(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new UsageError("Memory content must be a non-empty string");
  }
  return value;
}
