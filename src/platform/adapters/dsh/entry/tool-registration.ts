/**
 * dsh tool namespace filtering and duplicate-name collision planning.
 */

import type { DshToolDefinition } from "../tools/tool-factory.ts";
import { DSH_GRAPH_WORKER_TOOLS } from "../execution/graph-worker.ts";

/**
 * Namespace filter for tool registration.
 *
 * `enabledNamespaces` is a dsh-specific config option: when set and
 * non-empty it composes an allow-list with optional EXCLUSIONS. Every entry is
 * trimmed first, then matched either exactly (the full tool key, e.g.
 * `signal`) or as a namespace prefix (the key's segment before the first `_`,
 * e.g. `hashline` matches `hashline_read` / `hashline_edit`).
 *
 *   - `"*"` allows every key.
 *   - A positive entry allows the keys it matches.
 *   - An exclusion (`!` prefix — `"!web"` or `"!web_search"`) DENIES the keys
 *     its remainder matches, and an exclusion always beats an allow,
 *     including `"*"`.
 *   - An entry whose remainder is empty (a bare `"!"`, or whitespace) is
 *     ignored.
 *
 * The baseline is "everything" unless the list declares a positive entry or
 * `"*"`, so a negatives-only list means "all except those": `["!web"]`
 * registers every tool except `web_*`, and an exclusion can only subtract
 * from a baseline. An absent/empty option registers everything, as before.
 */
export function isNamespaceEnabled(
  key: string,
  enabled: string[] | undefined,
): boolean {
  if (!enabled || enabled.length === 0) return true;
  const prefix = key.split("_")[0] ?? key;
  let hasPositive = false;
  let allowed = false;
  let denied = false;
  for (const raw of enabled) {
    const entry = raw.trim();
    if (entry.length === 0) continue;
    if (entry.startsWith("!")) {
      const excluded = entry.slice(1).trim();
      if (excluded.length === 0) continue;
      if (excluded === key || excluded === prefix) denied = true;
      continue;
    }
    hasPositive = true;
    if (entry === "*" || entry === key || entry === prefix) allowed = true;
  }
  if (denied) return false;
  if (allowed) return true;
  // Nothing positive was declared, so the baseline is everything.
  return !hasPositive;
}

/**
 * The outcome of one collision probe — see {@link resolveToolForRegistration}.
 */
type DshToolRegistrationPlan =
  | { readonly action: "register"; readonly definition: DshToolDefinition }
  | {
      readonly action: "register-prefixed";
      readonly canonicalName: string;
      readonly definition: DshToolDefinition;
    }
  | { readonly action: "skip"; readonly canonicalName: string };

/** Canonical name a taken tool is re-registered under. */
const DSH_COLLISION_PREFIX = "rb_";

/**
 * Detect a tool name a host composition already registered and decide how to
 * register rolebox's variant anyway — the ONE helper both registration paths
 * (the main boot loop and the role-snapshot generation) route through, so a
 * boot never fails on a duplicate name.
 *
 * dsh's registry rejects a duplicate name WITHIN one layer (`ctx.tools.register`
 * → the scope store's `insert` throws `tool "<name>" is already registered`),
 * and a host row such as `@deepseek-ai/dsh-tool-web` owns the same GLOBAL layer
 * rolebox registers into. Reserving nothing but `run_code` (refused earlier, at
 * compile time, by {@link DshToolDefinition} assembly) means every other
 * canonical name can in principle already be taken.
 *
 *   - Name free (or no probe available) → register exactly as before: no
 *     rename, no warning.
 *   - Name taken, `rb_` + name free → register a shallow COPY carrying the
 *     prefixed name. Nothing else in the definition changes: `execute`,
 *     `presentCall` / `presentResult` / `output.presentationMeta` are
 *     name-independent (they are keyed by the canonical name only at COMPILE
 *     time — see `DSH_TOOL_PRESENTATION`, `tool-factory.ts`).
 *   - Both taken → SKIP the tool with one warning. A collision is never
 *     worth a failed boot.
 *   - A probe that THROWS counts as "free", so a broken read can never gate
 *     registration.
 *
 * The two names this adapter matches by literal for graph workers
 * ({@link DSH_GRAPH_WORKER_TOOLS} — the worker execution guard reads
 * `execution.name`, and the dispatch request filters on the same literals) are
 * NEVER renamed: an occupied name is skipped with a warning instead, because a
 * silent rename would break the worker face rather than degrade it.
 *
 * The names are those the NAMESPACE FILTER already allowed, i.e. the canonical
 * ones — never the prefixed form.
 */
export function resolveToolForRegistration(
  key: string,
  definition: DshToolDefinition,
  probe: ((name: string) => unknown) | undefined,
  log: { warn(message: string, fields?: Record<string, unknown>): void },
): DshToolRegistrationPlan {
  if (!probe) return { action: "register", definition };
  // A probe failure means "unknown", and unknown must never block a boot.
  const isTaken = (name: string): boolean => {
    try {
      return probe(name) !== undefined;
    } catch {
      return false;
    }
  };
  if (!isTaken(key)) return { action: "register", definition };
  if (DSH_GRAPH_WORKER_TOOLS.includes(key)) {
    log.warn(
      `Host already provides the tool "${key}"; the name is matched by literal for ` +
        `graph workers, so the rolebox tool is skipped instead of renamed`,
    );
    return { action: "skip", canonicalName: key };
  }
  const prefixedName = DSH_COLLISION_PREFIX + key;
  if (isTaken(prefixedName)) {
    log.warn(
      `Host already provides the tool "${key}" and its fallback name "${prefixedName}" ` +
        `is taken too; skipping the rolebox tool`,
    );
    return { action: "skip", canonicalName: key };
  }
  log.warn(
    `Host already provides the tool "${key}"; registering the rolebox variant ` +
      `as "${prefixedName}"`,
  );
  return {
    action: "register-prefixed",
    canonicalName: key,
    definition: { ...definition, name: prefixedName },
  };
}

