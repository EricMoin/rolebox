/**
 * Memory-domain types extracted from types.core.ts.
 * Consumers continue importing via the top-level types.ts barrel.
 */

export const MEMORY_SCOPES = ["workspace", "workspace_role", "role"] as const;
export const MEMORY_SCOPE_FILTERS = [...MEMORY_SCOPES, "both"] as const;
export type MemoryScope = typeof MEMORY_SCOPES[number];

export const MEMORY_CATEGORIES = ["decision", "preference", "fact", "lesson", "note"] as const;
export type MemoryCategory = typeof MEMORY_CATEGORIES[number];

export const MEMORY_RELEVANCE_LEVELS = ["high", "medium", "low"] as const;
export type MemoryRelevance = typeof MEMORY_RELEVANCE_LEVELS[number];

/**
 * Memory configuration in role.yaml.
 * Controls how memories are injected into the system prompt.
 */
export interface MemoryConfig {
  /** Whether to auto-inject the `## Available memory` block at session start (default: true) */
  inject?: boolean;
  /** Max memory summaries to inject into system prompt, from 0 to 100 (default: 10) */
  max_inject?: number;
  /** Minimum relevance level to inject: "high" | "medium" | "low" (default: "medium") */
  min_relevance?: MemoryRelevance;
  /** Limit injected summaries to a scope. "both" includes all visible scopes. */
  scope?: MemoryScope | "both";
  /** Keep and inject a session-focus memory entry across dsh/Pi compaction (default: true) */
  session_focus?: boolean;
  /**
   * Inject a per-turn block of memories retrieved from the current user
   * prompt (DSH and Pi; default: true).
   */
  recall?: boolean;
  /**
   * How turn recall builds its queries (DSH and Pi; default: "auto").
   *
   * `auto` searches with the prompt first and runs the one-shot LLM query
   * scout only when enough entries are visible (at least 20 by default)
   * and the deterministic search is weak (fewer than two hits). `always` runs
   * the scout on every new human prompt; `deterministic` never runs it. DSH
   * scouts through its `llm.stream` route; Pi scouts through the extension
   * context's `modelRegistry`/`model` seam when the host exposes it.
   */
  recall_mode?: "auto" | "always" | "deterministic";
}

/**
 * A memory entry returned by list/search/store.read.
 */
export interface MemoryEntry {
  id: string;
  scope: string;
  role_id: string;
  category: string;
  title: string;
  content: string;
  tags: string[];
  relevance: string;
  created_at: string;
  updated_at: string;
  accessed_at: string | null;
  access_count: number;
  session_id: string | null;
  source_sessions: string[];
}

/**
 * A memory summary for injection (lighter weight — no full content).
 */
export interface MemorySummary {
  id: string;
  title: string;
  category: string;
  relevance: string;
  updated_at: string;
}
