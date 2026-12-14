/**
 * Structural cordis context, disposer and stats contracts for the dsh entry.
 *
 * Extracted from `src/entries/dsh.ts`; the entry re-exports every type so
 * existing `import type { ... } from "../entries/dsh.ts"` consumers keep
 * working unchanged.
 *
 * @module
 */

import type { LoopPhase, LoopState } from "../../../../loop/types.ts";
import type { TeamRuntimeObservation } from "../../../../team/runtime-observe.ts";
import type { DshHookObservation } from "../hooks/turn-runtime.ts";
import type { DshFunctionObservation } from "../hooks/function-kernel.ts";
import type { ResolvedRole } from "../../../../types.ts";
import type { DshGraphWorkerRegistry } from "../execution/graph-worker.ts";
import type { DshWorkerExecutorContext } from "../execution/worker-executor.ts";
import type { DshOutcomeSubagentRuntime } from "../execution/outcome-dispatch.ts";
import type { DshSessionStoreLike } from "../session/session.ts";
import type { DshRoleSwitcher } from "../roles/role-switcher.ts";
import type { DshToolDefinition } from "../tools/tool-factory.ts";
import type { WorkbenchFileTools, workbenchPresetPlugin } from "../workbench-preset.ts";

/** The dsh tool registry seam this plugin consumes (contract §3.1). */
export interface DshToolsRegistry extends DshGraphWorkerRegistry {
  /**
   * Register a tool definition. Returns the disposer that removes it.
   * @param definition - A compiled tool definition (DshToolDefinition).
   */
  register(definition: DshToolDefinition): () => void;
  /**
   * OPTIONAL structural read mirroring the host registry's public lookup:
   * `ToolRuntime.get(name, scope?)` returns the definition the viewing scope
   * sees, or `undefined` when no layer defines that name (contract §3.1,
   * dsh `packages/core/tools/src/index.ts`). This is the COLLISION PROBE: the
   * plugin reads it before registering and falls back to an `rb_`-prefixed
   * name when a host composition already took the canonical one.
   *
   * Optional by design: a host or test double without it means "no probing",
   * so rolebox keeps registering the canonical names directly — exactly the
   * pre-collision behavior.
   */
  get?(name: string): unknown;
}

/**
 * Minimal structural surface of the cordis `Context` this plugin consumes.
 * Mirrors the documented cordis context (§2.5 — property reads resolve
 * services, `on` subscribes to events) plus the three injected dsh services.
 * The real dsh host supplies the full Context; tests inject a fake double.
 */
export interface DshPluginContext {
  /** dsh tools service (`ToolRuntime`, contract §3.1). */
  tools: DshToolsRegistry;
  /** dsh session service (`SessionStore`, contract §4.1). */
  sessions: DshSessionStoreLike;
  /**
   * dsh subagent service (`SubagentRuntime`, contract §4.3). Typed as the
   * dispatch superset (adds `startActivation`) because this plugin both syncs
   * agents into the catalog (via `DshAgentRegistrar`) and dispatches graph
   * nodes / loop rounds through `ctx.subagents.startActivation` (via
   * `DshDispatchAdapter`).
   *
   * `listChildren` / `listDescendants` are optional because listing is one consumer's
   * optional capability, not part of the dispatch contract: the outcome run
   * path's execution query correlates a dispatch effect with the subagent run
   * it created through the run's durable label, and a dsh build (or a test
   * double) without the listing is answered `unknown` rather than failing to
   * load. Published rc3 provides `listChildren`; current source hosts provide
   * `listDescendants`, whose rows are filtered to this parent's direct children
   * (`docs/dsh-plugin-contract.md` §4.3).
   */
  subagents: DshOutcomeSubagentRuntime;
  /**
   * The dsh system-prompt registry service (`@deepseek-ai/dsh-system-prompt`,
   * structural subset — see `DshSystemPromptRegistry`). Present only in
   * full profiles; headless profiles have no model-facing prompt assembly, so
   * the property is absent and the plugin degrades gracefully (see
   * `probeSystemPrompt`). Never injected via the `inject` roster — an
   * optional service must not gate plugin activation.
   */
  systemPrompt?: unknown;
  /**
   * The dsh live-agent registry service (`@deepseek-ai/dsh-agent` `AgentRegistry`,
   * structural subset — see `DshAgentRegistryLike`). Present only in full
   * profiles where the agent-loop bundle rows are mounted; headless / minimal
   * profiles have no live agent registry, so the property is absent and graph
   * notify degrades gracefully (see `probeAgentRegistry`). Never
   * injected via the `inject` roster — an optional service must not gate plugin
   * activation.
   */
  agents?: unknown;
  /**
   * The dsh llm service (`@deepseek-ai/dsh-llm` `LlmRuntime`, structural subset
   * — see `DshLlmRuntimeLike`). Always mounted in a full profile; probed
   * optionally by `probeLlmRoutes` so the agent registrar can degrade a
   * split model whose provider route has no registered adapter to a model-only
   * override instead of failing the spawn with `NO_ADAPTER`. Never injected via
   * the `inject` roster — an optional service must not gate plugin activation.
   */
  llm?: unknown;
  /**
   * The dsh skill-registry service (`@deepseek-ai/dsh-skill` `ctx.skills`,
   * structural subset — see `DshSkillRegistryLike`). Present whenever the
   * profile mounts the `dsh-skill` registry row that resolves model- and
   * user-facing skills; headless / minimal profiles without it have the
   * property absent and rolebox's lazy skill provider is simply not registered
   * (see `probeSkillRegistry`). Never injected via the `inject` roster —
   * an optional service must not gate plugin activation.
   */
  skills?: unknown;
  /**
   * The host's durable image-attachment service (`@deepseek-ai/dsh-attachment`
   * `AttachmentStore`, structural subset — see `DshAttachmentService`).
   * dsh `ContentBlock`s reference a stored image instead of carrying bytes, so
   * the dsh tool factory needs this service to turn a canonical base64
   * attachment into a real `ImageBlock`; without it the compiled tools keep
   * their text-only output. Present only in a profile that mounts the
   * attachment store, so the property is absent on a headless / test-double
   * host and the plugin degrades instead of failing to load (see
   * `probeAttachments`). Never injected via the `inject` roster — an
   * optional service must not gate plugin activation.
   */
  attachments?: unknown;
  /**
   * Resolve a cordis service by name (optional-service seam). The dsh host
   * context resolves any registered service; this plugin probes for
   * `"webServer"` (present only when the web profile is active) and skips
   * gracefully when it is absent — headless profiles have no web server.
   */
  get(name: string): unknown;
  inject?: DshWorkerExecutorContext["inject"];
  plugin?(plugin: typeof workbenchPresetPlugin, fileTools: WorkbenchFileTools): unknown;
  /** Subscribe to a cordis/dsh event (contract §2.5). */
  on(event: string, listener: (...args: unknown[]) => unknown, options?: boolean | { prepend?: boolean }): (() => void) | void;
  /** Emit a cordis/dsh event. */
  emit(event: string, ...args: unknown[]): void;
}

/** Bootstrap + wiring statistics exposed on the returned disposer. */
export interface DshPluginStats {
  /** Roles discovered on disk. */
  discovered: number;
  /** Roles successfully resolved. */
  resolved: number;
  /** Roles that failed resolution. */
  skipped: number;
  /** Tools registered into `ctx.tools` (after the namespace filter). */
  registeredTools: number;
  /** Agents registered into `ctx.subagents` (roles + subagents). */
  registeredAgents: number;
  /** The resolved roles (post `defaultRole` promotion). */
  resolvedRoles: ResolvedRole[];
  /**
   * Dispatch mode — always `"dsh"` on this platform. The graph engine and
   * loop mode dispatch subagent sessions through the dsh subagent seam
   * (`ctx.subagents.startActivation` / the dsh session service) instead of the
   * opencode SDK client (see `DshDispatchAdapter`).
   */
  dispatchMode: "dsh";
  /**
   * Whether the loop coordinator was wired to the dsh dispatch adapter.
   * `false` would indicate a wiring failure (apply still degrades to
   * graph-only orchestration).
   */
  loopWired: boolean;
  /**
   * Whether the `/rolebox` role-switch routes were registered on dsh's host
   * web server. `true` only when the optional `webServer` service was present
   * on the ctx (the web profile) AND registration succeeded; headless
   * profiles have no web server, so this stays `false` and the plugin keeps
   * running. The role-switch surface shares ONE `/rolebox` prefix
   * registration with the monitor surface (see `monitorRouteRegistered`) —
   * the real host webserver rejects duplicate prefix routes.
   */
  webRouteRegistered: boolean;
  /**
   * Whether the `/rolebox` monitor routes (`/status`, `/metrics`) were
   * registered on dsh's host web server. Mirrors `webRouteRegistered` — the
   * role-switch and monitor surfaces are composed into a single `/rolebox`
   * prefix registration, so both flags are set from the same registration
   * outcome. `true` only when the optional `webServer` service was present
   * AND registration succeeded; headless profiles stay `false` and the
   * plugin keeps running.
   */
  monitorRouteRegistered: boolean;
  /**
   * Whether the `/rolebox/logs` log-view route was registered on dsh's host
   * web server. This is a SEPARATE prefix registration from the composed
   * `/rolebox` one `monitorRouteRegistered` reports: `/rolebox/logs` is a
   * different `(kind, path)` pair, so the host's duplicate check does not
   * fire, and longest-prefix resolution gives it every request under the logs
   * prefix while the composed route keeps every other `/rolebox/*` request.
   * The two registrations are guarded independently — a failure of either logs
   * a warning and leaves the other surface (and the plugin) running. `true`
   * only when the optional `webServer` service was present AND registration
   * succeeded; headless profiles stay `false`.
   */
  logsRouteRegistered: boolean;
  /**
   * Whether graph-notify was wired on the dsh path. `true` only when the
   * optional live-agent registry (`ctx.agents`) was present at boot, so the
   * session adapter's `prompt()` can route graph `<system-reminder>` reminders
   * into the target session's agent. When `false` (minimal/headless profiles
   * with no `ctx.agents`) the graph runtime still assembles with a `graphNotify`
   * config, but `prompt()` degrades to its no-op and the graph notification
   * source marks the degraded reminder instead of delivering one.
   */
  graphNotifyWired: boolean;
  /** Durable peer teams are available only with resumable agents and role prompts. */
  teamWired: boolean;
}

/**
 * The fiber disposer returned by `apply()` (cordis convention, contract §8
 * appendix: "return () => {...}; // fiber disposer"). Also carries the
 * `stats` from this boot so callers/tests can observe the bootstrap outcome.
 */
export interface DshPluginDisposer {
  /** Clean up tool registrations, hook listeners, and agent registrations. */
  (): void | Promise<void>;
  /** Bootstrap + wiring statistics for this apply() run. */
  stats: DshPluginStats;
  activateRole: DshRoleSwitcher["activate"];
  getActiveRole: DshRoleSwitcher["getActive"];
  getLoopPhases(): readonly LoopPhase[];
  /** Optional bounded loop evidence (agent/total/current/rounds). */
  getLoopStates?(): readonly LoopState[];
  /** Optional bounded durable-team evidence. */
  getTeamSnapshots?(): readonly TeamRuntimeObservation[];
  /** True while a live team still has managed-member work. */
  teamPendingWork?(): boolean;
  /** Optional bounded custom hook counters. */
  getHookObservations?(): DshHookObservation;
  /** Optional bounded function activation evidence for the given sessions. */
  getFunctionObservations?(sessionIds: readonly string[]): DshFunctionObservation;
  /** Drain pending turn-end hook/function work before evidence is captured. */
  whenTurnRuntimeSettled?(): Promise<void>;
  /** Await asynchronous team-session shutdown after invoking the disposer. */
  whenDisposed(): Promise<void>;
  /**
   * In-process role-reload seam: replace the role-snapshot tools
   * (`asset_search` / `asset_inspect` / `asset_validate` / `reference_search` /
   * `load_reference`) and `load_role_skill`
   * with a fresh generation built from `roles`. Disposes the previously
   * registered generation FIRST — the host registry frees each global tool
   * name synchronously, so re-registering the same names cannot collide —
   * then compiles and registers the new snapshot, honoring the
   * `enabledNamespaces` filter. Safe to call repeatedly; the fiber disposer
   * releases the last retained generation.
   * @param roles - the re-resolved roles the new snapshot binds to.
   * @returns the number of tools registered for this generation.
   */
  registerRoleSnapshotTools(roles: ResolvedRole[]): number;
}
