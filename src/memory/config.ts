import { MEMORY_SCOPE_FILTERS, type MemoryConfig } from "./types.ts";

export function parseMemoryConfig(raw: unknown): MemoryConfig | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("memory must be an object");
  }
  const fields = raw as Record<string, unknown>;
  const known = new Set(["inject", "max_inject", "min_relevance", "scope", "session_focus", "recall", "recall_mode"]);
  for (const key of Object.keys(fields)) {
    if (!known.has(key)) throw new Error(`Unknown memory.${key} configuration field`);
  }
  const { inject, max_inject, min_relevance, scope, session_focus, recall, recall_mode } = fields;
  if (inject !== undefined && typeof inject !== "boolean") {
    throw new Error("memory.inject must be a boolean");
  }
  if (max_inject !== undefined && (typeof max_inject !== "number" || !Number.isInteger(max_inject) || max_inject < 0 || max_inject > 100)) {
    throw new Error("memory.max_inject must be an integer from 0 to 100");
  }
  if (min_relevance !== undefined && min_relevance !== "high" && min_relevance !== "medium" && min_relevance !== "low") {
    throw new Error('memory.min_relevance must be "high", "medium", or "low"');
  }
  const scopeFilter = MEMORY_SCOPE_FILTERS.find(value => value === scope);
  if (scope !== undefined && scopeFilter === undefined) {
    throw new Error(`memory.scope must be one of ${MEMORY_SCOPE_FILTERS.join(", ")}`);
  }
  if (session_focus !== undefined && typeof session_focus !== "boolean") {
    throw new Error("memory.session_focus must be a boolean");
  }
  if (recall !== undefined && typeof recall !== "boolean") {
    throw new Error("memory.recall must be a boolean");
  }
  if (recall_mode !== undefined && recall_mode !== "auto" && recall_mode !== "always" && recall_mode !== "deterministic") {
    throw new Error('memory.recall_mode must be "auto", "always", or "deterministic"');
  }
  return {
    ...(inject === undefined ? {} : { inject }),
    ...(max_inject === undefined ? {} : { max_inject }),
    ...(min_relevance === undefined ? {} : { min_relevance }),
    ...(scopeFilter === undefined ? {} : { scope: scopeFilter }),
    ...(session_focus === undefined ? {} : { session_focus }),
    ...(recall === undefined ? {} : { recall }),
    ...(recall_mode === undefined ? {} : { recall_mode }),
  };
}
