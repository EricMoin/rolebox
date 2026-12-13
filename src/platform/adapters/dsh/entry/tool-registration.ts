/**
 * dsh tool registration: namespace filtering, duplicate-name collision
 * planning, boot-time registration and the reloadable role-snapshot
 * generation.
 *
 * Extracted from `src/entries/dsh.ts` so the entry owns bootstrap/wiring while
 * this module owns the two registration paths (the main boot loop and the
 * reload generation) with identical gate order, collision handling, map
 * bookkeeping and disposer behavior.
 */

import type { DshToolDefinition } from "../tools/tool-factory.ts";
import { DSH_GRAPH_WORKER_TOOLS } from "../execution/graph-worker.ts";
import type { DshToolsRegistry } from "./plugin-contract.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import type { Logger } from "../../../../logger.ts";
import type { ResolvedRole } from "../../../../types.ts";
import {
  buildRoleSnapshotTools,
  ROLE_SNAPSHOT_TOOL_KEYS,
} from "../../../tool-assembly.ts";
import { bindRoleVisibility } from "../../../role-visibility.ts";
import { createLoadRoleSkillTool } from "../../../../asset/skill-tool.ts";
import {
  isBrowseUseRegistrationAllowed,
  isComputerUseRegistrationAllowed,
} from "../tools/role-tool-policy.ts";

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

export interface DshToolRegistrationOptions {
  readonly tools: Pick<DshToolsRegistry, "register" | "get">;
  readonly log: Pick<Logger, "warn" | "debug">;
  readonly enabledNamespaces: string[] | undefined;
  readonly computerUseEnabled: boolean;
  readonly browseUseEnabled: boolean;
  readonly canonicalToolNames: Map<string, string>;
  readonly publishedToolNames: Map<string, string>;
  readonly factory: {
    compileAll(defs: Record<string, CanonicalToolDef>): Record<string, unknown>;
  };
  readonly getEffectiveAgent: (sessionID?: string) => string | undefined;
}

export interface DshToolRegistration {
  /** Compiled keys the family/namespace filters dropped across both paths. */
  readonly filteredTools: Set<string>;
  /**
   * Role-snapshot registration seam (in-process role reload): dispose the
   * previous generation FIRST, then compile and register a fresh snapshot.
   */
  registerRoleSnapshotTools(roles: ResolvedRole[]): number;
  /** Register the compiled boot tool set (role-snapshot keys excluded). */
  registerBootTools(compiled: Record<string, unknown>): number;
  /** Dispose every tool registered by `registerBootTools`. */
  disposeBootTools(): void;
  /** Dispose the currently retained role-snapshot generation. */
  disposeRoleSnapshotTools(): void;
}

/**
 * Build the dsh tool registration state machine shared by the boot loop and
 * the role-snapshot reload seam.
 *
 * Gate order is preserved exactly: computer-use family gate, browse-use family
 * gate, then the canonical `enabledNamespaces` filter, then the host collision
 * probe. Refusals from the first three gates are recorded in
 * {@link DshToolRegistration.filteredTools}; a host collision skip is not a
 * filter drop.
 */
export function createDshToolRegistration(
  options: DshToolRegistrationOptions,
): DshToolRegistration {
  const { tools, log, canonicalToolNames, publishedToolNames, factory } = options;
  // Optional collision probe: the host registry's public lookup, bound once
  // (the host resolves `get` through its scope machinery, so it is read from
  // the registry, never detached from it). Absent on a double that does not
  // expose it — "no probing", i.e. the old direct registration path.
  const probeToolName: ((toolName: string) => unknown) | undefined =
    typeof tools.get === "function"
      ? (toolName: string) => tools.get?.(toolName)
      : undefined;
  const roleSnapshotDisposers: Array<() => void> = [];
  const bootToolDisposers: Array<() => void> = [];
  const filteredTools = new Set<string>();

  const tryRegister = (
    key: string,
    def: unknown,
  ): { definition: DshToolDefinition; dispose: () => void } | undefined => {
    // Order: the family gates FIRST (computer use, then browse use), then the
    // namespace filter (CANONICAL names), then the collision probe. Each gate
    // is checked independently of — and before — `enabledNamespaces`, because
    // a profile that declares `["*"]` matches those namespace prefixes like
    // any other and must never turn screen control or browsing on. Only the
    // resolved gates can, and a refused name is reported exactly like a
    // namespace-filter drop.
    if (!isComputerUseRegistrationAllowed(key, options.computerUseEnabled)) {
      filteredTools.add(key);
      return undefined;
    }
    if (!isBrowseUseRegistrationAllowed(key, options.browseUseEnabled)) {
      filteredTools.add(key);
      return undefined;
    }
    if (!isNamespaceEnabled(key, options.enabledNamespaces)) {
      filteredTools.add(key);
      return undefined;
    }
    // compileAll() is typed `Record<string, unknown>` (the IToolFactory port
    // contract); the compiled objects are structurally DshToolDefinition.
    const plan = resolveToolForRegistration(
      key,
      def as DshToolDefinition,
      probeToolName,
      log,
    );
    // A tool the host already owns under BOTH names is skipped, never a
    // boot failure — and never counted as a FILTER drop: `filteredTools`
    // reports the namespace filter's decisions only.
    if (plan.action === "skip") return undefined;
    const dispose = tools.register(plan.definition);
    return { definition: plan.definition, dispose };
  };

  const registerRoleSnapshotTools = (roles: ResolvedRole[]): number => {
    disposeRoleSnapshotTools();
    const compiled = factory.compileAll({
      ...buildRoleSnapshotTools(roles, options.getEffectiveAgent),
      ...bindRoleVisibility({ load_role_skill: createLoadRoleSkillTool(roles) }, roles, options.getEffectiveAgent),
    });
    let registered = 0;
    for (const [key, def] of Object.entries(compiled)) {
      const plan = tryRegister(key, def);
      if (!plan) continue;
      const actual = plan.definition.name;
      canonicalToolNames.set(actual, key);
      publishedToolNames.set(key, actual);
      roleSnapshotDisposers.push(() => {
        plan.dispose();
        canonicalToolNames.delete(actual);
        publishedToolNames.delete(key);
      });
      registered++;
    }
    return registered;
  };

  const disposeRoleSnapshotTools = (): void => {
    for (const dispose of roleSnapshotDisposers.splice(0)) {
      try {
        dispose();
      } catch (err) {
        log.debug("role-snapshot tool disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const registerBootTools = (compiled: Record<string, unknown>): number => {
    let registered = 0;
    for (const [key, def] of Object.entries(compiled)) {
      // The role-snapshot tools are registered as their own disposition-managed
      // generation — never here, or the host's duplicate-name rejection would
      // throw on boot.
      if (key in ROLE_SNAPSHOT_TOOL_KEYS) continue;
      const plan = tryRegister(key, def);
      if (!plan) continue;
      canonicalToolNames.set(plan.definition.name, key);
      publishedToolNames.set(key, plan.definition.name);
      bootToolDisposers.push(plan.dispose);
      registered++;
    }
    return registered;
  };

  const disposeBootTools = (): void => {
    for (const dispose of bootToolDisposers.splice(0)) {
      try {
        dispose();
      } catch (err) {
        log.debug("tool disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  return {
    filteredTools,
    registerRoleSnapshotTools,
    registerBootTools,
    disposeBootTools,
    disposeRoleSnapshotTools,
  };
}

