/**
 * Registers active-role instructions, available functions, live memory context,
 * turn-scoped relevant-memory recall and the agent-curated session-focus block
 * with the DSH prompt service.
 * Memory uses the caller's session workspace and role identity; its provider
 * opens and closes a synchronous store per refresh. Contributions: the
 * `rolebox:role` section (order 50), `rolebox:context` (order 0),
 * `rolebox:recall` (order 5), `rolebox:memory` (order 10),
 * `rolebox:focus` (order 15), `rolebox:computer` (order 20) and
 * `rolebox:browse` (order 30) — each registered only when its provider is
 * supplied.
 */

import { buildAvailableFunctionsBlock } from "../../../../prompt/builder.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../types.ts";
import type { DshAgentRegistrar } from "../roles/agent-registrar.ts";
import type { ActiveRoleRef } from "../roles/role-switcher.ts";
import { usesDshRoleToolDiscovery, discoveryRoleFunctions } from "../preset-discovery.ts";
import { promptSessionId } from "./prompt-context-helpers.ts";

// ── Structural dsh types (@deepseek-ai/dsh-system-prompt, contract §3.1) ────

/**
 * Context passed to a system-prompt registry `text` provider.
 *
 * Structural subset: the providers read `agent.id` (the model-facing agent —
 * ALSO the session id on the dsh harness, where the agent is the session:
 * `@deepseek-ai/dsh-agent`'s typert wiring resolves an agent FROM a
 * `SessionId`) and the explicit session id, accepted under both the dsh
 * spelling (`sessionID`) and the rolebox spelling (`sessionId`) — and ignore
 * everything else. The `agent.id` fallback makes the REAL harness assembly
 * context (`{ agent, scope }`, built by `assembleContextFor` in
 * `@deepseek-ai/dsh-agent` — no separate session field) resolve per-session.
 */
export type DshSystemPromptContext = {
  /** The model-facing agent the prompt is being composed for. */
  agent?: { id?: string } | null;
  /** The host Session supplied by the 0.3 assembly context (`session.id` is the session id). */
  session?: { id?: string } | null;
  /** Session id, dsh spelling. */
  sessionID?: string;
  /** Session id, rolebox spelling. */
  sessionId?: string;
  [key: string]: unknown;
};

/** A named, ordered section of the model-facing system prompt. */
export type DshSystemPromptSection = {
  name: string;
  order: number;
  /** Render the section body for a context; `''` drops the section. */
  text: (ctx: DshSystemPromptContext) => string;
  interpolate?: boolean;
};

/** A named, ordered context contribution (same shape as a section). */
export type DshSystemPromptContextEntry = DshSystemPromptSection;

/**
 * The dsh system-prompt registry seam this adapter registers into
 * (structural subset of the `@deepseek-ai/dsh-system-prompt` service). The
 * real service keys contributions by `name` and THROWS on a duplicate name
 * within one layer — `prompt section "<name>" is already registered`
 * (`@deepseek-ai/dsh-system-prompt/lib/index.js:142-144` — the `NamedEntries`
 * duplicate guard — plus the `section()`/`context()` inserts at `:188` and
 * `:198`); it does NOT replace. Both methods return the disposer that
 * removes the contribution.
 */
export type DshSystemPromptRegistry = {
  section(entry: DshSystemPromptSection): () => void;
  context(entry: DshSystemPromptContextEntry): () => void;
};

// ── Adapter implementation ──────────────────────────────────────────────────

/** Options for constructing a DshSystemPromptAdapter. */
export interface DshSystemPromptAdapterOptions {
  memoryContext?: (ctx: DshSystemPromptContext) => string;
  computerContext?: (ctx: DshSystemPromptContext) => string;
  /** The browse workflow block for the tools this session actually registered. */
  filesContext?: (ctx: DshSystemPromptContext) => string;
  browseContext?: (ctx: DshSystemPromptContext) => string;
  /** Memories retrieved from the session's latest user prompt, per turn. */
  recallContext?: (ctx: DshSystemPromptContext) => string;
  /** Pending hook corrections plus active functions and consumed artifacts. */
  functionsContext?: (ctx: DshSystemPromptContext) => string;
  /** The agent-curated session-focus block for a compacted session. */
  focusContext?: (ctx: DshSystemPromptContext) => string;
  /** Graph workers receive their target role through an agent-scoped section. */
  isGraphWorker?: (ctx: DshSystemPromptContext) => boolean;
  discoveryRolePrompt?: (roleId: string) => string | undefined;
  roles?: () => readonly ResolvedRole[];
  /** Registry holding all resolved agent definitions (roles + subagents). */
  registrar: DshAgentRegistrar;
  /**
   * Shared per-session active-role holder (the {@link DshRoleSwitcher}'s
   * `activeRole`). Read at render time so a switch reaches the next model
   * turn.
   */
  activeRole: Pick<ActiveRoleRef, "get">;
  /** Role id → resolved functions (the module-level `roleFunctionsMap`). */
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
}

/**
 * Registers rolebox's session-level system-prompt contributions into the dsh
 * system-prompt registry, so the model-facing prompt carries the ACTIVE
 * role's system prompt (the `rolebox:role` section) and its
 * available-functions block (the `rolebox:context` context entry) — the
 * session-level counterpart of the registrar's spawn-time injection.
 */
export class DshSystemPromptAdapter {
  private readonly registrar: DshAgentRegistrar;
  private readonly activeRole: Pick<ActiveRoleRef, "get">;
  private readonly roleFunctionsMap: Map<string, ResolvedFunction[]>;
  private readonly isGraphWorker?: (ctx: DshSystemPromptContext) => boolean;
  private readonly discoveryRolePrompt?: DshSystemPromptAdapterOptions["discoveryRolePrompt"];
  private readonly roles?: DshSystemPromptAdapterOptions["roles"];
  private readonly memoryContext?: (ctx: DshSystemPromptContext) => string;
  private readonly recallContext?: (ctx: DshSystemPromptContext) => string;
  private readonly functionsContext?: (ctx: DshSystemPromptContext) => string;
  private readonly computerContext?: (ctx: DshSystemPromptContext) => string;
  private readonly filesContext?: DshSystemPromptAdapterOptions["filesContext"];
  private readonly browseContext?: (ctx: DshSystemPromptContext) => string;
  private readonly focusContext?: (ctx: DshSystemPromptContext) => string;
  /** Registry disposers returned by `section()`/`context()` — released by `dispose()`. */
  private readonly disposers: Array<() => void> = [];
  private readonly _log;

  /**
   * @param options - See {@link DshSystemPromptAdapterOptions}.
   */
  constructor(options: DshSystemPromptAdapterOptions) {
    this.registrar = options.registrar;
    this.activeRole = options.activeRole;
    this.roleFunctionsMap = options.roleFunctionsMap;
    this.isGraphWorker = options.isGraphWorker;
    this.discoveryRolePrompt = options.discoveryRolePrompt;
    this.roles = options.roles;
    this.memoryContext = options.memoryContext;
    this.recallContext = options.recallContext;
    this.functionsContext = options.functionsContext;
    this.computerContext = options.computerContext;
    this.filesContext = options.filesContext;
    this.browseContext = options.browseContext;
    this.focusContext = options.focusContext;
    this._log = createSubLogger("dsh-system-prompt");
  }

  /**
   * Register the `rolebox:role` section and the `rolebox:context` context
   * entry into the registry.
   *
   * Each disposer returned by the registry is collected and released by
   * {@link dispose}. The real registry keys contributions by name and
   * THROWS on a duplicate name within one layer — `prompt section "<name>"
   * is already registered`
   * (`@deepseek-ai/dsh-system-prompt/lib/index.js:142-144`, `:188`, `:198`);
   * it does NOT replace. To keep a re-register (reload path) from throwing,
   * the disposers collected by a previous `register()` are released first,
   * freeing the names before they are registered again.
   *
   * @param registry - The structural dsh system-prompt registry seam.
   */
  register(registry: DshSystemPromptRegistry): void {
    // The real registry throws on a duplicate name in the same layer (it
    // does not replace), so a second register() must clear its own names
    // before re-inserting them.
    this.dispose();
    const addDisposer = (disposer: () => void): void => {
      this.disposers.push(disposer);
    };
    const addContext = (entry: DshSystemPromptContextEntry): void => {
      addDisposer(registry.context(entry));
    };
    try {
      // Each returned disposer is collected immediately: if a later registry
      // call throws, the earlier contribution must still be releasable.
      addDisposer(registry.section({
        name: "rolebox:role",
        order: 50,
        text: (ctx) => this.isGraphWorker?.(ctx) ? "" : resolveActiveRolePrompt(ctx, this.registrar, this.activeRole,
          usesDshRoleToolDiscovery(ctx) ? this.discoveryRolePrompt : undefined),
      }));
      addContext({
        name: "rolebox:context",
        order: 0,
        text: (ctx) => {
          const sessionId = promptSessionId(ctx);
          if (!sessionId || this.isGraphWorker?.(ctx)) return "";
          const roleId = this.activeRole.get(sessionId);
          return roleId ? renderDshRoleFunctions(ctx, roleId, this.roleFunctionsMap, this.roles?.() ?? []) : "";
        },
      });
      const optionalContexts: ReadonlyArray<{
        name: string;
        order: number;
        text?: (ctx: DshSystemPromptContext) => string;
      }> = [
        { name: "rolebox:functions", order: 4, text: this.functionsContext },
        { name: "rolebox:recall", order: 5, text: this.recallContext },
        { name: "rolebox:memory", order: 10, text: this.memoryContext },
        { name: "rolebox:focus", order: 15, text: this.focusContext },
        { name: "rolebox:computer", order: 20, text: this.computerContext },
        { name: "rolebox:files", order: 25, text: this.filesContext },
        { name: "rolebox:browse", order: 30, text: this.browseContext },
      ];
      for (const entry of optionalContexts) {
        const text = entry.text;
        if (!text) continue;
        addContext({
          name: entry.name,
          order: entry.order,
          interpolate: false,
          text,
        });
      }
    } catch (error) {
      // Roll back every contribution registered by this attempt so no section
      // is left orphaned and a later register() starts from a clean slate.
      this.dispose();
      throw error;
    }
  }

  /**
   * Remove every registered contribution from the dsh registry.
   * Idempotent — safe to call multiple times.
   */
  dispose(): void {
    const disposers = this.disposers.splice(0);
    for (const disposer of disposers) {
      try {
        disposer();
      } catch (err) {
        this._log.debug("dsh system-prompt disposer failed", {
          error: formatError(err),
        });
      }
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Resolve the ACTIVE role's full systemPrompt for a provider context.
 *
 * Resolution chain — every missing link yields `''`, which the registry's
 * `renderPrompt` drops:
 *   1. a session id on the context — resolved by {@link promptSessionId}
 *      (dsh `sessionID`, rolebox `sessionId`, or `agent.id`, the real harness
 *      context where the agent is the session). No separate agent gate: an
 *      explicit session id renders the same role selection as `rolebox:context`.
 *   2. `activeRole.get(sessionId)` — a role is active for that session
 *   3. `registrar.getRegisteredAgents()` lookup — the active id resolves to
 *      a registered definition
 *
 * @returns The active role definition's full `systemPrompt`, or `''` when
 *          no role is active (base-agent behavior).
 */
function resolveActiveRolePrompt(
  ctx: DshSystemPromptContext,
  registrar: DshAgentRegistrar,
  activeRole: Pick<ActiveRoleRef, "get">,
  discoveryRolePrompt?: DshSystemPromptAdapterOptions["discoveryRolePrompt"],
): string {
  const sessionId = promptSessionId(ctx);
  if (!sessionId) return "";
  const activeId = activeRole.get(sessionId);
  if (!activeId) return "";
  const definition = registrar
    .getRegisteredAgents()
    .find((a) => a.id === activeId);
  return definition ? discoveryRolePrompt?.(activeId) ?? definition.systemPrompt : "";
}

/** Both spawn and per-turn context render the functions selected for this role and preset. */
export function renderDshRoleFunctions(
  context: { agent?: unknown },
  roleId: string,
  roleFunctionsMap: ReadonlyMap<string, ResolvedFunction[]>,
  roles: readonly ResolvedRole[],
): string {
  const functions = roleFunctionsMap.get(roleId);
  if (!functions?.length) return "";
  if (!usesDshRoleToolDiscovery(context)) return buildAvailableFunctionsBlock(functions);
  return buildAvailableFunctionsBlock(discoveryRoleFunctions(roles, roleId, functions), "Function instructions configured for this role.");
}
