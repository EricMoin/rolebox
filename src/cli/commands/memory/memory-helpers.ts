/**
 * Shared helpers for memory CLI commands.
 *
 * @module
 */

export { resolveProjectRoot } from "../../fs-utils.ts";

export function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "\u2026";
}

export function relevanceLevels(minRelevance: string): string[] {
  const order = ["high", "medium", "low"];
  const idx = order.indexOf(minRelevance);
  if (idx === -1) return ["high", "medium", "low"];
  return order.slice(0, idx + 1);
}
