import { createDshGraphWorkerGrantHost } from "../platform/adapters/dsh/execution/graph-worker-host.ts";
import { readDshExecutionEvents } from "../platform/adapters/dsh/execution/graph-observation.ts";
import { loadDshWorkerExecutorFactory, type DshWorkerExecutorContext } from "../platform/adapters/dsh/execution/worker-executor.ts";
import { createGraphNotificationSender } from "../platform/graph-notifications.ts";
import { dshWorkerTaskToolAllowed, installDshGraphWorkerBoundary, readDshToolCatalog, type DshGraphWorkerRegistry, DSH_GRAPH_WORKER_TOOLS } from "../platform/adapters/dsh/execution/graph-worker.ts";
import { prepareDshGraphWorkerExecutionPrompt, prepareDshGraphWorkerRolePrompt } from "../platform/adapters/dsh/execution/worker-prompt.ts";
import { installDshRoleToolDiscovery } from "../platform/adapters/dsh/tools/role-tool-discovery.ts";
import { findGraphWorkerRole, workerDelegationToolsForRole } from "../graph/policy/worker-delegation.ts";
import { GraphWait } from "../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../graph/tools/wait.ts";
/**
 * dsh (DeepSeek Harness) cordis plugin entry point — `src/dsh-plugin.ts`
 *
 * Exports a cordis plugin per the conventions verified in
 * `docs/dsh-plugin-contract.md` against the dsh 0.1.5-rc.1 source checkout
 * (`@deepseek-ai/cordis@4.0.2`, `@deepseek-ai/dsh-tools@0.1.5-rc.1`, ...):
 *
 *   - `name`    — `'rolebox'`
 *   - `inject`  — the dsh services rolebox's adapters consume: `tools`
 *                 (tool registration, §3.1), `sessions` (session lifecycle,
 *                 §4.1), `subagents` (agent catalog, §4.3). The live-agent
 *                 `agents` service (§4.2) is deliberately NOT in the `inject`
 *                 roster: `DshAgentRegistrar` manages the *catalog* of
 *                 spawnable definitions through `ctx.subagents` and explicitly
 *                 keeps the `ctx.agents` AgentRegistry side out of the catalog
 *                 seam (see `src/platform/adapters/dsh/roles/agent-registrar.ts`
 *                 module docstring). It is instead probed OPTIONALLY
 *                 ({@link probeAgentRegistry}) as the graph-notify injection
 *                 seam — the dsh host's per-session message-injection surface
 *                 — so graph `<system-reminder>` reminders reach the
 *                 orchestrator. Injecting it in the roster would gate plugin
 *                 activation on it; probing it lets minimal/headless profiles
 *                 boot with graph-notify degraded instead.
 *   - `Config`  — a StandardSchemaV1 config schema (contract §2.4)
 *   - `apply(ctx, config)` — bootstrap + wire the dsh adapters
 *
 * ── Config mechanism (contract §2.4) ──────────────────────────────────────
 * The contract verified that cordis 4.0.1's `Config` field is typed
 * `StandardSchemaV1<any, T>` and that schemas implementing the standard
 * `'~standard'` interface work directly as a plugin Config (defaults applied,
 * invalid values rejected). The dsh packages use the
 * `@deepseek-ai/schemastery` fork as their schema DSL; this repo does not
 * depend on that fork (or any `@deepseek-ai/*` package — the adapters are
 * deliberately SDK-free, structural). zod v4 — already a rolebox dependency —
 * implements the same `StandardSchemaV1` interface (`~standard`), which is the
 * exact mechanism the contract verified. So `Config` below is a zod schema:
 * identical mechanism, no new dependency. `live:` verified on zod@4.1.8:
 * `schema['~standard'].validate({})` → `{value:{...defaults}}` and invalid
 * input → `{issues:[...]}`.
 *
 * ── Tool registration ─────────────────────────────────────────────────────
 * `DshToolFactory.compileAll(buildCanonicalTools(...))` produces objects
 * structurally matching the verified `ToolDefinition` register input
 * (`DshToolDefinition` — name/description/parameters/output/execute,
 * contract §3.2); `ctx.tools.register(def)` consumes them (§3.1). The real
 * dsh registry stores the definition raw (no `defineTool()` compile step);
 * the structural contract is identical, so direct registration is safe.
 *
 * MUST NOT import `@opencode-ai/plugin` (or any platform SDK).
 *
 * @module
 */

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { CanonicalToolContext, CanonicalToolDef } from "../platform/types.ts";
import { createOutcomeGraphTools } from "../graph/tools/index.ts";
import { createGraphToolSet } from "../graph/tools/graph-tools.ts";
import { z } from "zod";
import { resolveRoleboxDirectories, initializeRoleboxRuntime } from "../platform/factory.ts";
import type {
  RoleboxDirectories,
  InitializeRuntimeOptions,
} from "../platform/factory.ts";
import { DshAgentRegistrar } from "../platform/adapters/dsh/roles/agent-registrar.ts";
import type {
  DshProviderRouteProbe,
  DshSpawnContextProvider,
  DshSpawnDelegate,
  DshSubagentProvider,
} from "../platform/adapters/dsh/roles/agent-registrar.ts";
import { DshDispatchAdapter } from "../platform/adapters/dsh/execution/dispatch.ts";
import { DshToolFactory } from "../platform/adapters/dsh/tools/tool-factory.ts";
import { DshLspService } from "../platform/adapters/dsh/tools/lsp.ts";
import type { DshToolDefinition } from "../platform/adapters/dsh/tools/tool-factory.ts";
import { DshSessionAdapter } from "../platform/adapters/dsh/session/session.ts";
import { readDshSessionEvents } from "../platform/adapters/dsh/session/session-events.ts";
import { createDshSessionTools } from "../platform/adapters/dsh/session/session-visibility.ts";
import { DshTeamSessionAdapter, type DshTeamSessionAdapterOptions } from "../platform/adapters/dsh/session/team-session.ts";
import { TeamRuntime } from "../team/runtime.ts";
import { createTeamTools } from "../team/tools.ts";
import { resolveTeamAgentOptions, type TeamAgentOptions } from "../team/agent-options.ts";
import { createLoadRoleSkillTool } from "../asset/skill-tool.ts";
import { bindRoleVisibility } from "../platform/role-visibility.ts";
import type {
  DshPromptInjector,
  DshSessionStoreLike,
} from "../platform/adapters/dsh/session/session.ts";
import { DshHookProvider } from "../platform/adapters/dsh/hooks/hook-provider.ts";
import { DshRoleSwitcher, createActiveRoleRef } from "../platform/adapters/dsh/roles/role-switcher.ts";
import { ActiveRoleStore } from "../platform/adapters/dsh/roles/active-role-store.ts";
import {
  dshRoleToolRule,
  installDshBrowseUsePolicy,
  installDshComputerUsePolicy,
  installDshRoleToolGuard,
  isBrowseUseRegistrationAllowed,
  isComputerUseRegistrationAllowed,
} from "../platform/adapters/dsh/tools/role-tool-policy.ts";
import { resolveComputerUseGate } from "../loader/computer-use-gate.ts";
import { resolveBrowseUseGate } from "../loader/browse-use-gate.ts";
import { createDshComputerContext } from "../platform/adapters/dsh/context/computer-context.ts";
import { createDshBrowseContext } from "../platform/adapters/dsh/context/browse-context.ts";
import { BrowseSessionManager } from "../browse/session.ts";
import { BROWSE_DEFAULT_VIEWPORT } from "../browse/tool-helpers.ts";
import { resolveDshSessionContext, type DshContextOptions } from "../platform/adapters/dsh/context/session-context.ts";
import { DshSystemPromptAdapter, renderDshRoleFunctions } from "../platform/adapters/dsh/context/system-prompt.ts";
import { createDshMemoryContext, type DshMemoryAgent } from "../platform/adapters/dsh/memory/memory-context.ts";
import { createDshSessionFocus } from "../platform/adapters/dsh/session/session-focus.ts";
import { createDshMemoryRecall } from "../platform/adapters/dsh/memory/memory-recall.ts";
import { installDshMemoryScout, type DshMemoryScoutLlm } from "../platform/adapters/dsh/memory/memory-scout.ts";
import type { DshSystemPromptRegistry } from "../platform/adapters/dsh/context/system-prompt.ts";
import {
  createDshSkillProviderFactory,
  ROLEBOX_SKILL_PROVIDER,
} from "../platform/adapters/dsh/roles/skill-provider.ts";
import type {
  DshSkillProvider,
  DshSkillProviderControl,
  DshSkillProviderLike,
} from "../platform/adapters/dsh/roles/skill-provider.ts";
import {
  DshRoleSwitchWebRoute,
  ROLE_SWITCH_ROUTE_PREFIX,
} from "../platform/adapters/dsh/web/routes/web-role-switch-route.ts";
import type { DshWebServerRouteRegistrar } from "../platform/adapters/dsh/web/routes/web-role-switch-route.ts";
import { DshRoleboxMonitorWebRoute } from "../platform/adapters/dsh/web/routes/web-rolebox-monitor-route.ts";
import { DshCopilotSuggestWebRoute } from "../platform/adapters/dsh/web/routes/web-copilot-route.ts";
import { createCopilotSuggester } from "../platform/adapters/dsh/web/copilot-suggest.ts";
import {
  globalCopilotConfigPath,
  projectCopilotConfigPath,
  readCopilotFragmentFromJsonFile,
  readCopilotFragmentFromYamlFile,
} from "../copilot/config-sources.ts";
import type { DraftLlm } from "../copilot/draft/suggest.ts";
import {
  DshRoleboxLogsWebRoute,
  ROLEBOX_LOGS_ROUTE_PREFIX,
} from "../platform/adapters/dsh/web/routes/web-rolebox-logs-route.ts";
import { watchRoleboxState } from "../platform/adapters/dsh/web/watch-rolebox-state.ts";
import { DshRoleboxReloader } from "../platform/adapters/dsh/roles/rolebox-reload.ts";
import {
  buildCanonicalTools,
  buildRoleSnapshotTools,
  ROLE_SNAPSHOT_TOOL_KEYS,
} from "../platform/tool-assembly.ts";
import { dshCapabilities } from "../platform/capabilities.ts";
import { ProcessFatalReporter } from "../core/process-fatal-reporter.ts";
import { OutcomeHost } from "../graph/host/outcome-host.ts";
import { graphStoreRoot } from "../graph/store/schema.ts";
import { getDataDir } from "../cli/paths.ts";
import {
  DshOutcomeDelivery,
  type DshOutcomeSubagentRuntime,
} from "../platform/adapters/dsh/execution/outcome-dispatch.ts";
import type { OutcomeDispatchRequest } from "../graph/outcome/dispatch-effects.ts";
import { GraphApplication } from "../graph/application/graph-application.ts";
import {
  COMPLETION_POLICY_AUTHORIZATION_ENV,
  describeCompletionPolicyIssue,
} from "../graph/policy/declarations.ts";
import { LoopCoordinator } from "../loop/coordinator.ts";
import type { LoopPhase } from "../loop/types.ts";
import { LoopStore } from "../loop/loop-store.ts";
import { createLoopTools } from "../loop/loop-tools.ts";
import { applyProjectConfig } from "../project-config.ts";
import { createSubLogger } from "../logger.ts";
import { workbenchPresetPlugin } from "../platform/adapters/dsh/workbench-preset.ts";
import { createDiscoveryRolePrompt, dshAgentPreset, isDshDiscoveryPreset, roleToolPreload, usesDshRoleToolDiscovery } from "../platform/adapters/dsh/preset-discovery.ts";
import { loadDshInProcessProviders } from "../platform/adapters/dsh/roles/in-process-providers.ts";
import { watchLogSource } from "../log/index.ts";
import { roleFunctionsMap } from "../resolver/registry.ts";
import type { ResolvedRole } from "../types.ts";

// ── Plugin metadata ────────────────────────────────────────────────────────

/** Plugin name — the cordis fiber/logger label (contract §2.2). */
export const name = "rolebox";

/**
 * dsh services this plugin waits for (contract §2.2 `inject`).
 * `tools` / `sessions` / `subagents` are the services rolebox's dsh adapters
 * consume; see the module docstring for why the live-agent `agents` service is
 * probed optionally (graph-notify) rather than injected.
 */
export const inject: string[] = ["tools", "sessions", "subagents"];

// ── Config (StandardSchemaV1, contract §2.4) ───────────────────────────────

/**
 * Plugin config schema — a zod v4 schema implementing the StandardSchemaV1
 * interface cordis 4.0.1 requires for `Config` (see module docstring).
 *
 * All options are optional:
 *   - `roleboxDir`        — override the rolebox directory (default:
 *                           `{cwd}/rolebox` if present, else `{dsh home}/rolebox`)
 *   - `skillsDir`         — override the global skills directory (default:
 *                           `{dsh home}/skills`)
 *   - `defaultRole`       — role id (directory name) promoted to primary
 *   - `computerUse`       — optional opt-out for rolebox's computer_* tools;
 *                           absent enables the family, false disables it.
 *   - `browseUse`         — optional opt-in/opt-out for rolebox's browse_* tools;
 *                           absent AUTO-detects the optional Playwright driver,
 *                           false always disables the family and true always
 *                           enables it (browse_status then reports a missing
 *                           driver instead of the tools being absent).
 *   - `enabledNamespaces` — allow-list of tool names / namespace prefixes,
 *                           composable with `!` exclusions (e.g.
 *                           `["*", "!web"]`); `"*"` or absent registers every
 *                           assembled tool
 *   - `onSpawn`           — programmatic spawn delegate (a host seam, NOT
 *                           representable in YAML); when supplied, registered
 *                           providers delegate to it. When omitted, they fall
 *                           back to the host provider named by
 *                           `spawnProviderName` (default `"spawn"`); only when
 *                           that provider is unregistered do they reject with
 *                           `DshSpawnNotWiredError`
 *   - `spawnProviderName` — YAML-representable name of the `ctx.subagents`
 *                           provider rolebox delegates real spawning to when
 *                           `onSpawn` is absent (default `"spawn"`)
 *
 * There is deliberately no web-server config: the role-switch UI now mounts
 * on dsh's own host webserver via the optional `webServer` service seam (see
 * {@link probeWebServer}) and the `dsh.client` slot plugin — no bind host or
 * port belongs on this plugin.
 */
export const Config = z.object({
  roleboxDir: z
    .string()
    .optional()
    .describe("Absolute path to the directory containing role.yaml files"),
  skillsDir: z
    .string()
    .optional()
    .describe("Absolute path to the global skills directory"),
  defaultRole: z
    .string()
    .optional()
    .describe("Role id (directory name) to promote to primary"),
  activeRole: z
    .string()
    .optional()
    .describe(
      "Default top-level role to activate for new sessions that have no persisted selection. Useful for headless hosts with no role picker; an explicit switch or a persisted selection still wins, and team member sessions keep their assigned role.",
    ),
  computerUse: z
    .boolean()
    .optional()
    .describe(
      "Expose rolebox computer_* tools by default. Set false to disable this family; an explicit false in the global or project config also disables it. Roles may restrict individual tools. OS permissions are requested through computer_permissions when needed.",
    ),
  browseUse: z
    .boolean()
    .optional()
    .describe(
      "Expose rolebox browse_* tools (headless browser navigation, page snapshots, interaction and observation). Omitted means AUTO: the family is registered only when the optional playwright dependency resolves from rolebox, so a machine without it gets no dead tool surface. Set true to register it anyway when the driver is missing (browse_status then reports the gap), or false to disable the family. An explicit false in the global or project config also disables it. Roles may restrict individual browse_* tools.",
    ),
  enabledNamespaces: z
    .array(z.string())
    .optional()
    .describe(
      "Tool name / namespace-prefix allow-list with '!' exclusions; '*' registers all",
    ),
  onSpawn: z
    .custom<DshSpawnDelegate>(
      (value) => typeof value === "function",
      "onSpawn must be a function (DshSpawnDelegate)",
    )
    .optional()
    .describe(
      "Programmatic host seam (not representable in YAML): spawn delegate invoked by a registered provider's external start(). On dsh 0.2.x a rolebox provider declares prepareContinuable, so the host takes the LOCAL activation path, composes the child itself and never calls that start() — this delegate is therefore not consulted for rolebox's own providers. Omitted → start() delegates to the host provider named by spawnProviderName (default 'spawn'); only when that provider is unregistered does it reject DshSpawnNotWiredError.",
    ),
  spawnProviderName: z
    .string()
    .optional()
    .describe(
      "Name of the ctx.subagents provider an external start() delegates real spawning to when no onSpawn delegate is wired (default 'spawn', as registered by @deepseek-ai/dsh-subagent-spawn-in-process). On dsh 0.2.x a rolebox provider takes the LOCAL activation path and never reaches this delegation. A value colliding with a rolebox agent id is refused.",
    ),
});

/** Inferred config type — the object passed to `apply(ctx, config)`. */
export type DshPluginConfig = z.infer<typeof Config>;

// ── Structural cordis ctx surface ──────────────────────────────────────────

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
   * agents into the catalog (via {@link DshAgentRegistrar}) and dispatches graph
   * nodes / loop rounds through `ctx.subagents.startActivation` (via
   * {@link DshDispatchAdapter}).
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
   * structural subset — see {@link DshSystemPromptRegistry}). Present only in
   * full profiles; headless profiles have no model-facing prompt assembly, so
   * the property is absent and the plugin degrades gracefully (see
   * {@link probeSystemPrompt}). Never injected via the `inject` roster — an
   * optional service must not gate plugin activation.
   */
  systemPrompt?: unknown;
  /**
   * The dsh live-agent registry service (`@deepseek-ai/dsh-agent` `AgentRegistry`,
   * structural subset — see {@link DshAgentRegistryLike}). Present only in full
   * profiles where the agent-loop bundle rows are mounted; headless / minimal
   * profiles have no live agent registry, so the property is absent and graph
   * notify degrades gracefully (see {@link probeAgentRegistry}). Never
   * injected via the `inject` roster — an optional service must not gate plugin
   * activation.
   */
  agents?: unknown;
  /**
   * The dsh llm service (`@deepseek-ai/dsh-llm` `LlmRuntime`, structural subset
   * — see {@link DshLlmRuntimeLike}). Always mounted in a full profile; probed
   * optionally by {@link probeLlmRoutes} so the agent registrar can degrade a
   * split model whose provider route has no registered adapter to a model-only
   * override instead of failing the spawn with `NO_ADAPTER`. Never injected via
   * the `inject` roster — an optional service must not gate plugin activation.
   */
  llm?: unknown;
  /**
   * The dsh skill-registry service (`@deepseek-ai/dsh-skill` `ctx.skills`,
   * structural subset — see {@link DshSkillRegistryLike}). Present whenever the
   * profile mounts the `dsh-skill` registry row that resolves model- and
   * user-facing skills; headless / minimal profiles without it have the
   * property absent and rolebox's lazy skill provider is simply not registered
   * (see {@link probeSkillRegistry}). Never injected via the `inject` roster —
   * an optional service must not gate plugin activation.
   */
  skills?: unknown;
  /**
   * The host's durable image-attachment service (`@deepseek-ai/dsh-attachment`
   * `AttachmentStore`, structural subset — see {@link DshAttachmentService}).
   * dsh `ContentBlock`s reference a stored image instead of carrying bytes, so
   * the dsh tool factory needs this service to turn a canonical base64
   * attachment into a real `ImageBlock`; without it the compiled tools keep
   * their text-only output. Present only in a profile that mounts the
   * attachment store, so the property is absent on a headless / test-double
   * host and the plugin degrades instead of failing to load (see
   * {@link probeAttachments}). Never injected via the `inject` roster — an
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
  plugin?(plugin: typeof workbenchPresetPlugin): unknown;
  /** Subscribe to a cordis/dsh event (contract §2.5). */
  on(event: string, listener: (...args: unknown[]) => unknown, options?: boolean | { prepend?: boolean }): (() => void) | void;
  /** Emit a cordis/dsh event. */
  emit(event: string, ...args: unknown[]): void;
}

// ── Disposer / stats ───────────────────────────────────────────────────────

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
   * opencode SDK client (see {@link DshDispatchAdapter}).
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
   * with no `ctx.agents`) the graph engine still assembles with a `graphNotify`
   * config, but `prompt()` degrades to its no-op and the F6 notifier marks the
   * degraded reminder instead of delivering one.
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

// ── Helpers ────────────────────────────────────────────────────────────────

// ── Structural dsh live-agent surface (contract §4.2, duck-typed) ──────────
//
// rolebox's graph-notify reminders are delivered through
// `ISessionClient.prompt(...)` (the SAME path opencode/Pi use). The dsh
// SessionStore has no `prompt` — prompting is driven by the live agent loop —
// so the plugin routes reminders through the live `Agent` surface instead:
// `ctx.agents.get(sessionId)` → the agent's delivery members. rc.6 exposes
// three (runtime-types.d.ts): `steer` (:123 — an idle driver starts a turn; a
// running driver consumes it at its next step boundary), `followup` (:115 —
// queues an ordinary follow-up turn and wakes the driver), and `inject`
// (:132 — queues model-facing context WITHOUT waking an idle driver). Only the
// members graph-notify needs are declared; the dsh surface is consumed
// structurally (SDK-free), so a missing / non-conforming `ctx.agents` resolves
// to "absent" and the plugin degrades cleanly.

/**
 * Producer-owned `notice` message source for the rolebox dsh entry.
 *
 * dsh's V4 session format admits only PRODUCER-OWNED source kinds:
 * `MessageSourceMap` has "no shared catch-all `plugin` kind"
 * (`deepseek-harness/packages/llm/llm/src/message.ts:103-115`), and V4
 * admission (`assertV4RowAdmission` / `assertV4MessageSources`,
 * `deepseek-harness/packages/session/session-format-v3-to-v4/src/message-sources.ts`)
 * refuses the released shared wrapper with `format v4 message requires a
 * producer-owned source kind` — both when encoding the row for persistence and
 * when decoding it again. `rolebox` is therefore this producer's own kind;
 * messages migrated out of released V3 logs surface the same producer as
 * `plugin:rolebox`
 * (`deepseek-harness/.agents/notes/implemented/architecture/2026-09-09-producer-owned-message-sources.md`).
 */
interface DshRoleboxNoticeSource {
  readonly kind: "rolebox";
  readonly form: "notice";
  readonly summary: string;
}

/**
 * Minimal structural dsh `UserMessage` carrying a
 * {@link DshRoleboxNoticeSource} (message.d.ts:120-133). The members are
 * declared locally — the adapter stays SDK-free — and the signature is what
 * makes the delivered message statically checked at its single construction
 * site ({@link buildAgentPromptInjector}).
 */
interface DshUserMessageLike {
  readonly id: string;
  readonly role: "user";
  readonly content: ReadonlyArray<{
    readonly type: "text";
    readonly text: string;
  }>;
  readonly source: DshRoleboxNoticeSource;
}

/** Minimal structural dsh `Agent` (the live agent backing a session). */
interface DshAgentLike {
  readonly id: string;
  /** Wake the driver with steering (idle starts a turn). rc.6 runtime-types.d.ts:123. */
  steer?(message: DshUserMessageLike): unknown | Promise<unknown>;
  /** Queue a follow-up turn and wake the driver. rc.6 runtime-types.d.ts:115. */
  followup?(message: DshUserMessageLike): unknown | Promise<unknown>;
  /** Queue context WITHOUT waking an idle driver. rc.6 runtime-types.d.ts:132. */
  inject?(message: DshUserMessageLike): unknown | Promise<unknown>;
}

/** Minimal structural dsh `AgentRegistry` (`ctx.agents`). */
interface DshAgentRegistryLike {
  /** Look up the live agent for a session id (§4.2 `get`). */
  get(id: string): DshAgentLike | undefined;
}

/** Minimal structural dsh `LlmRuntime` (`ctx.llm`, `@deepseek-ai/dsh-llm`). */
interface DshLlmRuntimeLike {
  /**
   * Registered provider routes. `LlmProviderInfo.id` is the "Provider route key
   * used by `GenerateOptions.provider`"
   * (`dsh-llm/lib/types/types.d.ts:131-138`; `listProviders()` at
   * `index.d.ts:234`). Only `id` is read.
   */
  listProviders(): ReadonlyArray<{ id: string }>;
  /**
   * One-shot streaming call (`LlmRuntime.stream(GenerateOptions)`). Probed
   * separately: it is the seam the memory query scout consumes, and a host
   * without it keeps deterministic-only turn recall. Left `unknown` here
   * because the scout's request type is its own structural subset — see
   * {@link DshMemoryScoutLlm}.
   */
  stream?: unknown;
}

/**
 * The probed llm service plus the `stream` seam the memory scout needs. The
 * runtime probe only requires `listProviders`, so the scout narrows on the
 * function before installing; the cast is a checked downcast of that probe.
 */
interface DshScoutLlmService extends DshMemoryScoutLlm {
  listProviders(): ReadonlyArray<{ id: string }>;
}

/**
 * Narrow the probed llm runtime to the scout's one-shot stream seam.
 *
 * @param llm - The probed llm service (or `undefined` when absent).
 * @returns The service when it exposes `stream`, else `undefined`.
 */
function scoutLlmOf(llm: DshLlmRuntimeLike | undefined): DshScoutLlmService | undefined {
  if (llm === undefined || typeof llm.stream !== "function") return undefined;
  return llm as DshScoutLlmService;
}

/**
 * Structurally probe the cordis ctx for the dsh live-agent registry
 * (`ctx.agents`, `@deepseek-ai/dsh-agent`).
 *
 * The service is optional: it is mounted ONLY when the `dsh-agent` /
 * `dsh-agent-loop` bundle rows are present (full profiles). Minimal/headless
 * profiles have no live agent registry, so this probe returns `undefined` and
 * the plugin keeps booting with graph-notify degraded to the engine's default
 * no-op marker (same graceful path as `probeWebServer` / `probeSystemPrompt`).
 *
 * Like `probeSystemPrompt`, the property read is NOT trusted as the whole
 * probe — a service mounted by a SIBLING plugin fiber (the real profile shape)
 * is invisible to the property-resolver walk — so a throw on `ctx.agents`
 * falls through to the named-service resolver `ctx.get("agents")`, which reads
 * the shared reflect store across fibers. Both paths probe `get(id)` to
 * confirm the service is the agent registry (not some unrelated `agents`
 * service). The probe is deliberately NOT gated on the `inject` roster: an
 * optional service must not gate plugin activation.
 */
function probeAgentRegistry(
  ctx: DshPluginContext,
): DshAgentRegistryLike | undefined {
  let service: unknown;
  try {
    service = ctx.agents;
  } catch {
    // Sibling-fiber service (full profile) — the property read throws; fall
    // through to the cross-fiber named-service resolver below.
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("agents");
    } catch {
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { get?: unknown }).get === "function"
  ) {
    return service as DshAgentRegistryLike;
  }
  return undefined;
}

/** Minimal structural dsh Workspace (`@deepseek-ai/dsh-workspace`), duck-typed. */
interface DshWorkspaceLike {
  /** Attach a session id to this workspace's grouping accounting. */
  attachSession(sessionId: string): Promise<void>;
}

/** Minimal structural dsh Workspace registry — path lookup only. */
interface DshWorkspaceRegistryLike {
  /** The workspace record whose directory is `path`, when one is registered. */
  resolveByPath(path: string): Promise<DshWorkspaceLike | undefined>;
}

/**
 * Structurally probe the cordis ctx for the dsh Workspace registry
 * (`ctx.get("workspaceRegistry")`, `@deepseek-ai/dsh-workspace`).
 *
 * The service is OPTIONAL: a headless profile has no Workspace registry, so
 * this probe returns `undefined` and a team peer keeps whatever placement the
 * host's agent factory gave it — the same graceful path as
 * {@link probeAgentRegistry}. It is read through the named-service resolver
 * `ctx.get("workspaceRegistry")` (a sibling-plugin fiber's service is invisible
 * to the property-resolver walk) and accepted only when it exposes a callable
 * `resolveByPath`. Never injected via the `inject` roster — an optional service
 * must not gate plugin activation.
 */
function probeWorkspaceRegistry(
  ctx: DshPluginContext,
): DshWorkspaceRegistryLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("workspaceRegistry");
  } catch {
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { resolveByPath?: unknown }).resolveByPath === "function"
  ) {
    return service as DshWorkspaceRegistryLike;
  }
  return undefined;
}

/** Minimal structural dsh agent-preset registry (`@deepseek-ai/dsh-agent-preset-registry`). */
interface DshAgentPresetRegistryLike {
  /** Resolve an identity without starting an Agent; omit `id` for the default. */
  resolve(id?: string): Promise<{ id: string }>;
  /** Bind an unpublished Agent to the preset, mounting its scoped composition. */
  mount(agentCtx: unknown, id?: string): Promise<{ id: string }>;
  presetForSession?(session: NonNullable<ReturnType<DshSessionStoreLike["get"]>>): string | null;
}

/**
 * Structurally probe the cordis ctx for the dsh agent-preset registry
 * (`ctx.get("agentPresets")`, `@deepseek-ai/dsh-agent-preset-registry`).
 *
 * The service is OPTIONAL: the Web profile mounts it and composes each new
 * conversation from a preset (the per-agent capability set — tools, prompt
 * sections, loops), while headless/minimal profiles have no preset registry.
 * This probe returns `undefined` there and a team peer keeps the host's
 * process-wide composition, the same graceful path as
 * {@link probeWorkspaceRegistry}. It is read through the named-service resolver
 * `ctx.get("agentPresets")` and accepted only when both `resolve` and `mount`
 * are callable. Never injected via the `inject` roster — an optional service
 * must not gate plugin activation.
 */
function probeAgentPresets(
  ctx: DshPluginContext,
): DshAgentPresetRegistryLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("agentPresets");
  } catch {
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { resolve?: unknown }).resolve === "function" &&
    typeof (service as { mount?: unknown }).mount === "function"
  ) {
    return service as DshAgentPresetRegistryLike;
  }
  return undefined;
}

/**
 * Bound a `notice` source summary to the dsh context-summary cap
 * `CONTEXT_SUMMARY_MAX_CHARS` (120): the first line trimmed, ellipsized when
 * longer (`len <= 120 ? s : s.slice(0, 119) + "…"`). Mirrors
 * `boundContextSummary` (`@deepseek-ai/dsh-llm/lib/types/message.js:15-19`)
 * without importing dsh-llm — the adapter stays SDK-free.
 */
function boundNoticeSummary(text: string): string {
  const firstLine = (text.split(/\r?\n/, 1)[0] ?? "").trim();
  const summary = firstLine || text.trim();
  return summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`;
}

/**
 * Build a {@link DshPromptInjector} over an optional dsh agent registry.
 *
 * The injector resolves the live `Agent` for a target session and delivers
 * the reminder as a full rc.6 `UserMessage` (message.d.ts:120-133). The
 * delivery member is chosen from `options.noReply` with the same semantics as
 * opencode/Pi (`triggerTurn = !noReply`), so dsh does not diverge:
 *
 *   - `noReply: true`  → deliver WITHOUT waking an idle driver: the non-waking
 *     `inject` member only (rc.6 runtime-types.d.ts:124-132; never
 *     `steer`/`followup`). Absent → `null`.
 *   - `noReply: false` → deliver with a WAKING member — `steer` (an idle driver
 *     starts a turn; a running driver consumes it at its next step boundary,
 *     :116-123), then `followup` (:110-115). Absent → `null` (never silently
 *     no-wake an explicit wake request).
 *   - `noReply: undefined` → legacy best-effort: waking members preferred, the
 *     non-waking `inject` fallback last.
 *
 * A missing registry, a session with no live agent, an agent exposing none of
 * the required members, or a throwing / rejecting delivery all degrade to
 * `null` (the reminder is dropped the same way a missing emperor session is)
 * rather than failing the graph engine. The `Agent` surface is duck-typed, so
 * the injector is best-effort and defensive.
 *
 * The message carries a per-injection unique `id` (a randomUUID string — a
 * branded `MessageId` is satisfied structurally at this duck-typed boundary):
 * the host inbox dedupes on `message.id`, so a shared or absent id would
 * silently drop the second of two consecutive reminders.
 */
export function buildAgentPromptInjector(
  registry: DshAgentRegistryLike | undefined,
): DshPromptInjector | undefined {
  if (!registry) return undefined;
  return {
    async inject(
      sessionId: string,
      text: string,
      options?: { agent?: string; noReply?: boolean },
    ): Promise<{ id: string } | null> {
      let agent: DshAgentLike | undefined;
      try {
        agent = registry.get(sessionId);
      } catch {
        return null;
      }
      if (!agent) return null;

      // Delivery member selection (see the docstring): noReply:true → non-waking
      // `inject` only; noReply:false → waking `steer`/`followup` only; undefined
      // → legacy waking-preferred-with-inject-fallback. `.bind(agent)` preserves
      // the method receiver.
      const deliver:
        | ((message: DshUserMessageLike) => unknown | Promise<unknown>)
        | undefined =
        options?.noReply === true
          ? typeof agent.inject === "function"
            ? agent.inject.bind(agent)
            : undefined
          : options?.noReply === false
            ? typeof agent.steer === "function"
              ? agent.steer.bind(agent)
              : typeof agent.followup === "function"
                ? agent.followup.bind(agent)
                : undefined
            : typeof agent.steer === "function"
              ? agent.steer.bind(agent)
              : typeof agent.followup === "function"
                ? agent.followup.bind(agent)
                : typeof agent.inject === "function"
                  ? agent.inject.bind(agent)
                  : undefined;
      if (!deliver) return null;

      // The reminder text already carries the graph marker + the resolved
      // agent (buildGraphCompletionText embeds `agent: <id>`), so the agent is
      // delivered inline in the body. A full dsh UserMessage needs id / role /
      // content / source (message.d.ts:120-133); the source is the
      // producer-owned `rolebox` `notice` kind declared above, carrying a
      // summary bounded to the context-summary cap.
      const id = randomUUID();
      const message: DshUserMessageLike = {
        id,
        role: "user",
        content: [{ type: "text", text }],
        source: {
          kind: "rolebox",
          form: "notice",
          summary: boundNoticeSummary(text),
        },
      };
      try {
        // Fire-and-forget: resolve a sync or async delivery uniformly, treat
        // a rejection as a degradation.
        await Promise.resolve(deliver(message));
        return { id };
      } catch {
        return null;
      }
    },
  };
}


/**
 * Resolve the rolebox directories for the dsh platform, applying the
 * `roleboxDir` / `skillsDir` config overrides on top of `dshPlatformPaths()`
 * (which resolves `$DSH_HOME` or `~/.dsh` — contract §5.1).
 */
function resolveDirs(config: DshPluginConfig): RoleboxDirectories {
  const dirs = resolveRoleboxDirectories({
    platformId: "dsh",
    workingDir: process.cwd(),
  });
  return {
    ...dirs,
    roleboxDir: config.roleboxDir ?? dirs.roleboxDir,
    globalSkillsDir: config.skillsDir ?? dirs.globalSkillsDir,
  };
}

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
function isNamespaceEnabled(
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
function resolveToolForRegistration(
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

/**
 * Structurally probe the cordis ctx for the dsh host web server service.
 *
 * The dsh host registers its webserver as a named service
 * (`ctx.get("webServer")`, `@deepseek-ai/dsh-host-webserver`) ONLY when the
 * web profile is active; headless profiles have no web server, so this probe
 * returns `undefined` and the plugin skips `/rolebox` route registration
 * gracefully. The service is consumed by duck typing (the structural
 * `register(route)` surface — see {@link DshWebServerRouteRegistrar}), so a
 * missing `get`, a throw on an unknown name, or a non-conforming value all
 * resolve to "absent" rather than failing the boot.
 */
function probeWebServer(
  ctx: DshPluginContext,
): DshWebServerRouteRegistrar | undefined {
  let service: unknown;
  try {
    service = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
  } catch {
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { register?: unknown }).register === "function"
  ) {
    return service as DshWebServerRouteRegistrar;
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh llm service's one-shot
 * streaming seam (`ctx.get("llm")`, `@deepseek-ai/dsh-llm`).
 *
 * The draft suggester needs `stream(options)` — the SAME seam the memory
 * query scout consumes — not the adapter registry (`listProviders()`), so this
 * probe accepts the service only when `stream` is a function. Like every
 * optional-service probe it is deliberately NOT part of the `inject` roster:
 * a profile without the llm service degrades to `disabled/llm-unavailable` for
 * draft suggestions and the plugin keeps booting. A missing `get`, a throw on
 * the unknown name, or a non-conforming value all resolve to "absent".
 */
function probeLlm(ctx: DshPluginContext): DraftLlm | undefined {
  let service: unknown;
  try {
    service = typeof ctx.get === "function" ? ctx.get("llm") : undefined;
  } catch {
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { stream?: unknown }).stream === "function"
  ) {
    return service as DraftLlm;
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh system-prompt registry
 * service (`@deepseek-ai/dsh-system-prompt`).
 *
 * The service may surface either as a direct `ctx.systemPrompt` property
 * (the host injects the registry onto the context) or through the
 * named-service resolver `ctx.get("systemPrompt")` — both are probed,
 * mirroring {@link probeWebServer}. Full profiles mount the registry (the
 * `system-prompt` bundle row); headless profiles have no model-facing prompt
 * assembly, so this probe returns `undefined` and the plugin skips the
 * rolebox prompt contributions gracefully.
 *
 * The property read is deliberately NOT trusted as the whole probe: a
 * service mounted by a SIBLING plugin fiber (the real profile shape — the
 * bundle loader mounts every row via `ctx.plugin()`, so the registry lives
 * in another plugin's fiber) is invisible to the property-resolver walk,
 * which only climbs ANCESTOR fibers and THROWS on an unknown name. A throw
 * from `ctx.systemPrompt` therefore falls through to the named-service
 * resolver, which reads the shared reflect store across fibers. The service
 * is consumed by duck typing (the structural `section(entry)` /
 * `context(entry)` surface — see {@link DshSystemPromptRegistry}), so a
 * missing `get`, a throw on an unknown name, or a non-conforming value all
 * resolve to "absent" rather than failing the boot. The probe is
 * deliberately NOT gated on the `inject` roster: an optional service must
 * not gate plugin activation.
 */
function probeSystemPrompt(
  ctx: DshPluginContext,
): DshSystemPromptRegistry | undefined {
  let service: unknown;
  try {
    service = ctx.systemPrompt;
  } catch {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("systemPrompt");
    } catch {
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { section?: unknown }).section === "function" &&
    typeof (service as { context?: unknown }).context === "function"
  ) {
    return service as DshSystemPromptRegistry;
  }
  return undefined;
}

/**
 * Structural dsh skill-registry service (`@deepseek-ai/dsh-skill`
 * `ctx.skills`), SDK-free. Only the `registerProvider` seam is consumed; the
 * candidate/definition surface is owned by the skill-provider module
 * (`DshSkillProviderLike`). Matches the verified rc.6 signature
 * (`dsh-skill/lib/types/index.d.ts:249`):
 * `registerProvider(create: (control) => SkillProvider): () => void`.
 */
interface DshSkillRegistryLike {
  /**
   * Register a LAZY skill provider. `create` is invoked once with the
   * registration control and must return a provider; the returned disposer
   * unregisters it.
   */
  registerProvider(
    create: (control: DshSkillProviderControl) => DshSkillProviderLike,
  ): () => void;
}

/**
 * Structurally probe the cordis ctx for the dsh skill-registry service
 * (`@deepseek-ai/dsh-skill` `ctx.skills`).
 *
 * The service may surface either as a direct `ctx.skills` property (the host
 * injects the registry onto the context) or through the named-service resolver
 * `ctx.get("skills")` — both are probed, mirroring {@link probeSystemPrompt}.
 * Full profiles mount the `dsh-skill` registry row; headless / minimal
 * profiles have no model-facing skill registry, so this probe returns
 * `undefined` (the same no-op marker as {@link probeAgentRegistry}) and the
 * plugin keeps booting with rolebox's skill provider absent.
 *
 * The property read is deliberately NOT trusted as the whole probe: a service
 * mounted by a SIBLING plugin fiber (the real profile shape) is invisible to
 * the property-resolver walk, which only climbs ANCESTOR fibers and THROWS on
 * an unknown name. A throw from `ctx.skills` therefore falls through to the
 * named-service resolver, which reads the shared reflect store across fibers.
 * The service is consumed by duck typing (a callable `registerProvider` — see
 * {@link DshSkillRegistryLike}), so a missing `get`, a throw on an unknown
 * name, or a non-conforming value all resolve to "absent" rather than failing
 * the boot. The probe is deliberately NOT gated on the `inject` roster: an
 * optional service must not gate plugin activation.
 */
function probeSkillRegistry(
  ctx: DshPluginContext,
): DshSkillRegistryLike | undefined {
  let service: unknown;
  try {
    service = ctx.skills;
  } catch {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("skills");
    } catch {
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { registerProvider?: unknown }).registerProvider === "function"
  ) {
    return service as DshSkillRegistryLike;
  }
  return undefined;
}

/**
 * Structural mirror of the host's image-attachment service.
 *
 * THE OWNING MODULE IS `src/platform/adapters/dsh/tools/attachment.ts` (the
 * media-transport node). This LOCAL declaration is deliberate: the entry
 * declares the seam it consumes so this file compiles and is reviewable on its
 * own, instead of depending on a module another node writes in parallel. The
 * shape mirrors the agreed contract — `saveImage({ data, mediaType, name? })`
 * resolves to `{ attachmentId, mediaType, bytes, width, height, name? }` — and
 * is consumed STRUCTURALLY (duck typed on `saveImage`), never value-imported,
 * exactly like `ctx.agents` / `ctx.skills`.
 */
export interface DshAttachmentService {
  saveImage(input: {
    data: Uint8Array;
    mediaType: string;
    name?: string;
  }): Promise<{
    attachmentId: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    name?: string;
  }>;
}

/**
 * Structurally probe the cordis ctx for the host's image-attachment service
 * (structural subset — see {@link DshAttachmentService}), with the same
 * optional-service discipline as {@link probeSkillRegistry}: not in the `inject`
 * roster, a direct property read (which can throw before the dependency is
 * injected, and does throw for a service mounted by a SIBLING plugin fiber),
 * then the named-service resolver. Both spellings are probed — `attachments`
 * (the harness service name) and `attachment` — because the mounted property
 * and the service id must agree with whatever the profile registered; every
 * read is duck typed on `saveImage`, so a missing `get`, a throw, or a
 * non-conforming value all resolve to "absent" and the tool factory keeps its
 * text-only output instead of failing the boot.
 */
export function probeAttachments(ctx: DshPluginContext): DshAttachmentService | undefined {
  const reads: Array<() => unknown> = [
    () => ctx.attachments,
    () => (typeof ctx.get === "function" ? ctx.get("attachments") : undefined),
    () => (typeof ctx.get === "function" ? ctx.get("attachment") : undefined),
  ];
  for (const read of reads) {
    let service: unknown;
    try {
      service = read();
    } catch {
      service = undefined;
    }
    if (
      service !== undefined &&
      service !== null &&
      typeof (service as { saveImage?: unknown }).saveImage === "function"
    ) {
      return service as DshAttachmentService;
    }
  }
  return undefined;
}

/**
 * Structurally probe the cordis ctx for the dsh llm service
 * (`ctx.llm`, `@deepseek-ai/dsh-llm`).
 *
 * The llm service is the adapter registry that answers "does a provider route
 * have a registered adapter?" (`listProviders()`), which is exactly the check
 * that prevents a split rolebox model from routing a spawn through an
 * unregistered provider and failing with `NO_ADAPTER`. It is always mounted in
 * a full dsh profile, but it is NOT in the `inject` roster (an optional probe
 * must not gate plugin activation), so this resolves it structurally: try the
 * direct `ctx.llm` property first, and — because a service mounted by a SIBLING
 * plugin fiber throws on the property-resolver walk (mirroring
 * {@link probeSystemPrompt}) — fall through to the named-service resolver
 * `ctx.get("llm")`. The value is consumed by duck typing (the structural
 * `listProviders()` surface — see {@link DshLlmRuntimeLike}), so a missing
 * `get`, a throw, or a non-conforming value all resolve to "absent" and the
 * registrar keeps its pre-safety behavior (emit the split unchanged).
 */
function probeLlmRoutes(
  ctx: DshPluginContext,
): DshLlmRuntimeLike | undefined {
  let service: unknown;
  try {
    service = ctx.llm;
  } catch {
    // Sibling-fiber service (full profile) — the property read throws;
    // fall through to the cross-fiber named-service resolver below.
    service = undefined;
  }
  if (service === undefined && typeof ctx.get === "function") {
    try {
      service = ctx.get("llm");
    } catch {
      return undefined;
    }
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { listProviders?: unknown }).listProviders === "function"
  ) {
    return service as DshLlmRuntimeLike;
  }
  return undefined;
}

// ── apply ───────────────────────────────────────────────────────────────────

/**
 * Minimal structural surface of the host's default model service
 * (`ctx.get("agentDefaultModel")`).
 *
 * Only `currentSelection()` is read: the CURRENT default is what a peer without
 * a usable role model inherits, and a host may change it while rolebox runs, so
 * the value is read lazily per use rather than captured at boot.
 */
interface DshAgentDefaultModelLike {
  currentSelection(): { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined;
}

/**
 * Structurally probe the cordis ctx for the host default model service.
 *
 * The service is OPTIONAL — a minimal or headless test double has no such
 * service, and a host that mounts it from a sibling plugin fiber throws on the
 * property walk — so every failure degrades to "no host default" instead of
 * gating plugin activation.
 */
function probeAgentDefaultModel(
  ctx: DshPluginContext,
): DshAgentDefaultModelLike | undefined {
  if (typeof ctx.get !== "function") return undefined;
  let service: unknown;
  try {
    service = ctx.get("agentDefaultModel");
  } catch {
    return undefined;
  }
  if (
    service !== undefined &&
    service !== null &&
    typeof (service as { currentSelection?: unknown }).currentSelection === "function"
  ) {
    return service as DshAgentDefaultModelLike;
  }
  return undefined;
}

/**
 * Read the host's current default selection as agent options.
 *
 * Only a complete provider+model pair is usable: a partial selection cannot be
 * paired with a role's own model without inventing a route.
 *
 * @returns The default selection, or `undefined` when the host exposes none.
 */
function readHostAgentDefaults(
  ctx: DshPluginContext,
): TeamAgentOptions | undefined {
  const service = probeAgentDefaultModel(ctx);
  if (!service) return undefined;
  let selection: unknown;
  try {
    selection = service.currentSelection();
  } catch {
    return undefined;
  }
  if (selection === null || typeof selection !== "object") return undefined;
  const { provider, model, reasoningEffort } = selection as {
    provider?: unknown;
    model?: unknown;
    reasoningEffort?: unknown;
  };
  if (typeof provider !== "string" || !provider) return undefined;
  if (typeof model !== "string" || !model) return undefined;
  return {
    provider,
    model,
    ...(typeof reasoningEffort === "string" && reasoningEffort
      ? { reasoningEffort }
      : {}),
  };
}

/**
 * Cordis plugin `apply(ctx, config)` — boots rolebox on the dsh platform.
 *
 * Flow (mirroring `src/index.ts`):
 *   1. Resolve directories via the dsh platform paths (config overrides win).
 *   2. `initializeRoleboxRuntime()` with a `DshAgentRegistrar` bound to
 *      `ctx.subagents` — discovers roles, resolves them, syncs agents into
 *      the dsh subagent catalog.
 *   3. Apply `defaultRole` project-config promotion when configured.
 *   3a. Wire the dsh role switcher (per-session active-role state + the
 *       `session/created` restore listener) and — OPTIONALLY — register the
 *       composed `/rolebox` prefix route (role-switch surface + monitor
 *       `/status`, `/metrics` surfaces) on dsh's host web server via the
 *       `webServer` service seam (present only in the web profile). The two
 *       surfaces share ONE prefix registration — the real host webserver
 *       rejects duplicate `(kind, path)` pairs. The composed route also
 *       carries the in-process `POST /rolebox/reload` surface
 *       (`DshRoleboxReloader`), which re-discovers + re-resolves roles and
 *       refreshes the role-snapshot tools and the skill catalog IN PLACE —
 *       exposed only where this route is (the DSH web monitor panel). A
 *       registration failure logs a warning and degrades — the plugin keeps
 *       running without the web surface.
 *   3b. OPTIONALLY register the session-level system-prompt contributions
 *       (`rolebox:role` section + `rolebox:context` context entry) when the
 *       `systemPrompt` service is present on the ctx (full profiles only);
 *       headless profiles warn-degrade and the plugin keeps running.
 *   4. Compile canonical tools via `DshToolFactory` from
 *      `buildCanonicalTools(...)` (with the dsh session adapter as the
 *      session client) and register them into `ctx.tools`, filtered by
 *      `enabledNamespaces`.
 *   5. Mount hooks via `DshHookProvider` (rolebox hook kinds onto the dsh
 *      `tools/*` / `session/event` extension points).
 *   6. Log discovered/resolved/skipped counts mirroring `src/index.ts`.
 *
 * @param ctx    - The cordis context (structural; the injected dsh services).
 * @param config - Validated plugin config. cordis validates through
 *                 `Config['~standard']` and passes the defaults-applied
 *                 output; direct callers may pass a partial object — every
 *                 option is optional, so the partial path is safe too.
 * @returns A fiber disposer that also carries `stats`.
 */
export async function apply(
  ctx: DshPluginContext,
  config: DshPluginConfig = {} as DshPluginConfig,
): Promise<DshPluginDisposer> {
  const log = createSubLogger("dsh-plugin");

  // 1. Resolve directories (dsh platform paths + config overrides).
  const dirs = resolveDirs(config);
  log.info("dsh plugin starting", {
    roleboxDir: dirs.roleboxDir,
    globalSkillsDir: dirs.globalSkillsDir,
    configDir: dirs.configDir,
  });

  // Resolve explicit computer-use opt-outs before tool registration.
  const computerUseGate = resolveComputerUseGate({
    hostOverride: config.computerUse,
    workspaceDir: process.cwd(),
  });
  log.info("Computer use gate resolved", {
    enabled: computerUseGate.enabled,
    host: computerUseGate.host,
    globalConfig: computerUseGate.globalConfig,
    projectConfig: computerUseGate.projectConfig,
    reason: computerUseGate.reason,
  });

  // Resolve the browse family's gate. Unlike computer use this one has an AUTO
  // default: `playwright` is an optional dependency, so an unconfigured machine
  // that never installed it must not advertise 22 dead tools. An explicit
  // setting always wins, and only the resolved gate can register the family.
  const browseUseGate = resolveBrowseUseGate({
    hostOverride: config.browseUse,
    workspaceDir: process.cwd(),
  });
  log.info("Browse use gate resolved", {
    setting: "browseUse",
    enabled: browseUseGate.enabled,
    host: browseUseGate.host,
    globalConfig: browseUseGate.globalConfig,
    projectConfig: browseUseGate.projectConfig,
    driverAvailable: browseUseGate.driver.available,
    driverPath: browseUseGate.driver.resolvedPath,
    reason: browseUseGate.reason,
  });

  // Copilot draft fallbacks are read ONCE here — there is no file watching.
  // Both readers never throw: a missing, unreadable or malformed file simply
  // contributes no fragment, so a broken project/global config can never fail
  // the boot. Precedence is role > project > global, resolved per suggestion.
  const projectCopilotFragment = readCopilotFragmentFromJsonFile(
    projectCopilotConfigPath(process.cwd()),
  );
  const globalCopilotFragment = readCopilotFragmentFromYamlFile(
    globalCopilotConfigPath(),
  );
  log.info("Copilot draft fallbacks resolved", {
    projectConfig: projectCopilotFragment !== undefined,
    globalConfig: globalCopilotFragment !== undefined,
  });

  // 2. Discover + resolve roles; sync agents into ctx.subagents.
  //
  // The per-session active-role holder is created FIRST and shared by BOTH
  // the registrar (which reads it at spawn time to apply the active role's
  // system prompt / model to spawned agents) and the role switcher (which
  // writes it on switch/clear and restores it on session/created). Sharing
  // one instance is what makes a web-UI role switch reach the spawned agent.
  //
  // durability: the holder is backed by the concrete `ActiveRoleStore`
  // sidecar. State home MUST be the workspace (`process.cwd()`), NOT
  // `dirs.configDir` (the dsh home, ~/.dsh): the sidecar lives beside the
  // other workspace state under `.rolebox/state`, so a role switch persists
  // with the project — the same convention the graph engine / dispatch stores
  // follow. The store hydrates the holder synchronously at construction
  // (`activerole-<workspaceHash>.json`) and every switch writes back
  // best-effort.
  const activeRoleStore = new ActiveRoleStore(process.cwd());
  const activeRole = createActiveRoleRef(activeRoleStore);
  const agentRegistry = probeAgentRegistry(ctx);
  const isInProcessProvider = ctx.tools.setRoot || ctx.tools.setExecutor ? await loadDshInProcessProviders(ctx) : () => false;
  let workerBoundary: ReturnType<typeof installDshGraphWorkerBoundary> | undefined;
  let primaryDiscovery: ReturnType<typeof installDshRoleToolDiscovery> | undefined;
  const publishedToolNames = new Map<string, string>();
  const canonicalToolNames = new Map<string, string>();
  const discoveryRolePrompt = createDiscoveryRolePrompt(() => resolvedRoles, canonicalToolNames);
  const contextOptions: DshContextOptions = {
    roles: () => resolvedRoles,
    activeRole: sessionId => activeRole.get(sessionId),
    session: sessionId => ctx.sessions.get(sessionId),
    workspace: session => {
      try {
        const service = ctx.get("workingDirectory") as { get?(session: NonNullable<DshMemoryAgent["session"]>): string } | undefined;
        return service?.get?.(session);
      } catch {
        return undefined;
      }
    },
    names: () => publishedToolNames,
    tools: agent => {
      const names = [...publishedToolNames.values()];
      if (agent && primaryDiscovery && usesDshRoleToolDiscovery({ agent })) {
        let available: readonly string[] | undefined;
        if (primaryDiscovery.discoveryNameOf(agent)) available = primaryDiscovery.authorizedToolsOf(agent);
        else if (workerBoundary?.isWorker(agent)) available = workerBoundary.catalogOf(agent)?.map(tool => tool.name);
        else available = primaryDiscovery.catalogOf(agent)?.map(tool => tool.name);
        const authorized = new Set(available);
        return names.filter(name => authorized.has(name));
      }
      const catalog = readDshToolCatalog(ctx.tools, agent);
      if (!catalog) return names;
      const registered = new Set(catalog.map(tool => tool.name));
      return names.filter(name => registered.has(name));
    },
    worker: agent => workerBoundary?.isWorker(agent)
      ? { ...workerBoundary.toolGrantOf(agent), agent: workerBoundary.roleOf(agent) }
      : undefined,
    workerSelectedTools: agent => workerBoundary?.selectedToolsOf(agent) ?? [],
    isNativeDelegate: (agent, provider) => {
      const live = "ctx" in agent ? agent : agentRegistry?.get(agent.session?.id ?? agent.id ?? "");
      return dshAgentPreset({ agent: live }) === "standard" && isInProcessProvider(ctx.subagents.getProvider(provider));
    },
    primaryDiscovery: agent => {
      if (!primaryDiscovery) return;
      const name = primaryDiscovery.discoveryNameOf(agent);
      return name ? { name, selected: primaryDiscovery.selectedToolsOf(agent) } : undefined;
    },
  };
  // A Standard fork can carry the parent's saved role selection. Its own
  // delegation descriptor determines the identity used for this child's tools and prompts.
  const actingRole = (sessionId: string): string | null => {
    const agent = agentRegistry?.get(sessionId);
    if (agent && dshAgentPreset({ agent }) === "standard") {
      const binding = resolveDshSessionContext(contextOptions, agent);
      if (binding.provider) return binding.role?.id ?? null;
    }
    return activeRole.get(sessionId);
  };
  const isGraphWorkerSession = (sessionId?: string): boolean => {
    if (!sessionId || !workerBoundary) return false;
    const agent = agentRegistry?.get(sessionId) ?? { id: sessionId, session: ctx.sessions.get(sessionId) };
    return workerBoundary.isWorker(agent);
  };
  const effectiveRoleForSession = (sessionId?: string): string | undefined => {
    if (!sessionId) return undefined;
    const agent = agentRegistry?.get(sessionId) ?? { id: sessionId, session: ctx.sessions.get(sessionId) };
    if (workerBoundary?.isWorker(agent)) {
      const resolved = resolveDshSessionContext(contextOptions, agent);
      return resolved.roleId || resolved.requestedRoleId || undefined;
    }
    return actingRole(sessionId) ?? undefined;
  };
  const memoryContext = createDshMemoryContext(contextOptions);
  const computerContext = createDshComputerContext(contextOptions);
  const browseContext = createDshBrowseContext(contextOptions);
  // Session focus: dsh compacts a long session by replacing older surface
  // history with one model-written summary (`compaction/summary`, the same
  // engine behind `/compact`). The summary stays in the session log — rolebox
  // never stores or re-injects it. Instead the provider renders a bounded
  // `## Session focus` block around the ONE memory entry the agent curates for
  // the session, and asks for a refresh when a compaction is newer than that
  // entry. It subscribes to nothing and writes nothing, so there is no
  // teardown.
  const sessionFocus = createDshSessionFocus({ context: contextOptions });
  // Turn recall: the session-start `## Available memory` table goes stale as a
  // session grows. This provider searches the memory store with the prompt the
  // current step is working on and renders a bounded `## Relevant memory`
  // block (ids, content, citation instruction) once per message. The pre-step
  // listener installed below notes that message (the log does not hold it
  // yet); it falls back to the session log's newest user-authored message. It
  // writes nothing and caches per prompt key, so there is no teardown here —
  // the handoff listener's disposer goes into `promptDisposers`.
  const memoryRecall = createDshMemoryRecall({ context: contextOptions });
  // Spawn-time context injection: rolebox's `system-transform` hook (which
  // injects the role's dynamic context — available functions, memory — into
  // the agent prompt) has no dsh extension point and is a documented no-op
  // (hook-provider.ts:178). Its counterpart here materializes the ACTIVE
  // role's context block at spawn time — the available-functions block first
  // (mirroring src/hooks/system-transform.ts:77-85) — so a spawned agent's
  // effective prompt carries the rolebox context alongside the role prompt.
  const contextProvider: DshSpawnContextProvider = (sessionId, agentId) => {
    const activeId = agentId ?? actingRole(sessionId);
    if (!activeId) return undefined;
    const agent = { id: sessionId };
    const context = { agent: probeAgentRegistry(ctx)?.get(sessionId) ?? agent };
    const blocks = [renderDshRoleFunctions(context, activeId, roleFunctionsMap, resolvedRoles)];
    // In the discovery presets the child renders its own guides. Copying the parent's guide
    // here would keep it in the child's history even after a role switch.
    if (!usesDshRoleToolDiscovery(context) || !probeSystemPrompt(ctx)) {
      blocks.push(memoryContext.render(agent, activeId), computerContext(agent, activeId), browseContext(agent, activeId));
    }
    const content = blocks.filter(Boolean);
    return content.length ? content.map(text => ({ type: "text" as const, text })) : undefined;
  };
  // Provider-route safety path: probe the mounted dsh llm service and hand the
  // registrar a live route list, so a split definition model whose provider has
  // no registered adapter degrades to a model-only override (one warning)
  // instead of failing the spawn with NO_ADAPTER. The closure reads
  // `listProviders()` at SPAWN time, so adapters registered after plugin boot
  // are seen. Absent `ctx.llm` → no probe → the split is emitted unchanged.
  const llm = probeLlmRoutes(ctx);
  const providerRoutes: DshProviderRouteProbe | undefined = llm
    ? () => llm.listProviders().map((entry) => entry.id)
    : undefined;
  const registrar = new DshAgentRegistrar({
    subagents: ctx.subagents,
    activeRole: { get: actingRole },
    contextProvider,
    providerRoutes,
    // Host-supplied spawn seam : when the host passes `onSpawn`, registered
    // providers delegate real spawning to it. Absent → the registrar warns once
    // at construction. On the 0.2.x line the SPAWN COMPOSITION does not travel
    // through a provider at all: the dispatch adapters call
    // `registrar.composeSpawnRequest` at the call site (a provider with
    // `prepareContinuable` takes dsh's local path and never sees its own
    // `start()`), so the same method serves both paths.
    onSpawn: config.onSpawn,
    spawnProviderName: config.spawnProviderName,
  });
  const runtimeOptions: InitializeRuntimeOptions = {
    directories: dirs,
    roleFunctionsMap,
    registrar,
  };
  const { resolvedRoles, discovered, resolved, skipped } =
    await initializeRoleboxRuntime(runtimeOptions);

  // 3. Apply the defaultRole promotion when configured.
  if (config.defaultRole) {
    applyProjectConfig(resolvedRoles, { defaultRole: config.defaultRole });
  }

  // 3a. Wire the dsh role switcher (per-session active-role state + the
  // `session/created` restore listener). The switcher is always constructed —
  // it backs the `/rolebox` host routes and `hasRoleSwitch`. The web surface
  // itself is OPTIONAL: the dsh host webserver service (`ctx.get('webServer')`)
  // exists only when the web profile is active, so the `/rolebox` prefix
  // route is registered only when the service is present; headless profiles
  // skip with a debug log and the plugin keeps running.
  // `activeRole` is the SAME store-backed holder created above, so a switch
  // through the switcher (web UI or host route) persists to the workspace
  // sidecar and is read back by the registrar / prompt adapter.
  //
  // Skill-catalog refresh seam (subtask 7). The lazy skill provider registered
  // below retains its registration `control`; `refreshSkillCatalog` is the
  // single hook that invalidates the dsh `ctx.skills` catalog when the set of
  // candidate roles changes. It is wired to BOTH drivers:
  //   (a) an active-role change — the switcher calls `onActiveRoleChanged`
  //       once per applied switch/clear/restore below; and
  //   (b) a role RE-RESOLUTION — a re-`apply` (HMR) re-resolves roles and
  //       registers a FRESH provider from the new role set, while the previous
  //       registration is disposed (its control's abort signal fires), so the
  //       stale provider's `invalidate()` is a no-op and the new provider
  //       already advertises the re-resolved roles.
  // It is a no-op until the provider is registered, and a no-op again after
  // disposal (the provider guards on `control.signal.aborted`).
  let skillProvider: DshSkillProvider | undefined;
  const refreshSkillCatalog = (): void => {
    skillProvider?.invalidate();
  };
  const roleSwitcher = new DshRoleSwitcher({
    registrar,
    store: ctx.sessions,
    ctx,
    activeRole,
    // `rolebox.activeRole` seeds a NEW session that has no persisted selection —
    // the headless case, where nothing else can pick a top-level role.
    defaultRoleId: config.activeRole,
    onActiveRoleChanged: sessionId => {
      refreshSkillCatalog();
      const agent = primaryDiscovery && probeAgentRegistry(ctx)?.get(sessionId);
      if (agent && primaryDiscovery?.discoveryNameOf(agent)) primaryDiscovery.reset(agent);
      else if (ctx.tools.setRoot) ctx.emit("tools/change");
    },
  });

  // Resolve the CURRENT agent options for a team candidate role.
  //
  // The role's own model comes from `role.yaml` through the registrar's spawn
  // composition; the host's default model is the fallback for a role that
  // declares none (headless hosts have no model picker). `resolveTeamAgentOptions`
  // owns the pairing rules, so a role whose provider route was unregistered is
  // never routed to the default provider with a foreign model id.
  //
  // `undefined` means "not a team candidate"; a candidate with no usable
  // provider/model returns `{ agentOptions: undefined }` so callers can explain
  // the difference between a missing role and a missing model.
  const fallbackWarned = new Set<string>();
  function resolveTeamRole(roleId: string): { agentOptions?: TeamAgentOptions } | undefined {
    const role = resolvedRoles.find(candidate => candidate.id === roleId);
    if (!role) return undefined;
    const composed = registrar.composeSpawnRequest(roleId, {
      prompt: [], parent: undefined, signal: new AbortController().signal,
    }).agentOptions;
    const resolved = resolveTeamAgentOptions({ roleModel: role.config.model, composed, fallback: readHostAgentDefaults(ctx) });
    if (resolved.usedFallback && !fallbackWarned.has(roleId)) {
      fallbackWarned.add(roleId);
      log.warn("Team role runs on the host default model", { role: roleId });
    }
    return { agentOptions: resolved.agentOptions };
  }
  // A team member is only useful if its session can actually run a turn; `add`
  // refuses the role instead of recording a member that can never start.
  function memberProblem(roleId: string): string | undefined {
    const role = resolveTeamRole(roleId);
    if (role?.agentOptions?.provider && role.agentOptions.model) return undefined;
    return `Role "${roleId}" has no usable provider/model; set model in its role.yaml or configure a host default model.`;
  }

  // Apply explicit role restrictions through the host registry guard.
  const disposeRoleToolGuard = installDshRoleToolGuard({
    tools: ctx.tools,
    contextOf: agent => resolveDshSessionContext(contextOptions, agent),
    canonicalToolNameOf: name => canonicalToolNames.get(name),
    isDiscoveryTool: (agent, name) => primaryDiscovery?.isDiscoveryTool(agent, name) ?? false,
  });
  const computerUsePolicy = installDshComputerUsePolicy({
    tools: ctx.tools,
    enabled: computerUseGate.enabled,
    activeRoleOf: (sessionId) => activeRole.get(sessionId),
    roleOfExecution: execution => resolveDshSessionContext(contextOptions, execution.agent ?? {}).requestedRoleId ?? null,
    canonicalToolNameOf: name => canonicalToolNames.get(name) ?? name,
    roles: () => resolvedRoles,
  });
  const computerUseEnabled = computerUseGate.enabled && computerUsePolicy.allowRegistration;
  log.info("Computer use policy", {
    gateEnabled: computerUseGate.enabled,
    guardInstalled: computerUsePolicy.guardInstalled,
    registrationAllowed: computerUseEnabled,
  });

  // The browse family gets the same fail-closed guard: registered only when the
  // gate is on AND the host can enforce per-role restrictions.
  const browseUsePolicy = installDshBrowseUsePolicy({
    tools: ctx.tools,
    enabled: browseUseGate.enabled,
    activeRoleOf: (sessionId) => activeRole.get(sessionId),
    roleOfExecution: execution => resolveDshSessionContext(contextOptions, execution.agent ?? {}).requestedRoleId ?? null,
    canonicalToolNameOf: name => canonicalToolNames.get(name) ?? name,
    roles: () => resolvedRoles,
  });
  const browseUseEnabled = browseUseGate.enabled && browseUsePolicy.allowRegistration;
  log.info("Browse use policy", {
    gateEnabled: browseUseGate.enabled,
    guardInstalled: browseUsePolicy.guardInstalled,
    registrationAllowed: browseUseEnabled,
  });

  // ONE browser session manager per plugin boot, bound to this workspace. The
  // family is lazy (constructing it launches nothing), and passing it in lets
  // the fiber disposer close the browser the model opened instead of leaking it
  // past the plugin's lifetime.
  const browseManager = browseUseEnabled
    ? new BrowseSessionManager({ worktree: process.cwd(), viewport: BROWSE_DEFAULT_VIEWPORT })
    : undefined;

  // Optional host webServer seam — probe ONCE here. The composed `/rolebox`
  // prefix route (role-switch surface + monitor surface) is registered below,
  // after the loop wiring that the monitor surface depends on (its live-loop
  // census). The real dsh host webserver rejects a duplicate `(kind, path)`
  // registration (`webserver: duplicate prefix route "/rolebox"` — see
  // `@deepseek-ai/dsh-host-webserver` lib/index.js:54-55), so both surfaces
  // MUST share a single prefix registration; a failure logs a warning and
  // degrades — the plugin keeps running without the web surface. The log view
  // (`/rolebox/logs`) is a SECOND, separate prefix registration below that
  // one: a distinct `(kind, path)` pair the longest-prefix resolver hands the
  // logs sub-tree to, so the composed route's behaviour is untouched.
  const routeDisposers: Array<() => void> = [];

  /**
   * Change-signal sink for the web console's `/rolebox/events` channel.
   *
   * A mutable binding rather than a service: the producers below (the loop
   * coordinator, the graph toolset, the state-directory watcher and the
   * log-source watcher) are constructed BEFORE the web route exists, and several
   * of them are optional. Until the route registers, the sink is a no-op — every
   * producer stays unaware of whether a console is even connected.
   *
   * The reason is purely a label for the console's status line: the client
   * refetches on EVERY frame, and the route's coalescing keeps only the last
   * reason in a window, so no consumer may route on it.
   */
  let notifyRoleboxChanged: (reason: "loop" | "graph" | "file" | "log") => void = () => { };
  const webServer = probeWebServer(ctx);
  let webRouteRegistered = false;
  let monitorRouteRegistered = false;
  let logsRouteRegistered = false;

  // Optional systemPrompt service seam — register the rolebox session-level
  // system-prompt contributions (`rolebox:role` section + `rolebox:context`
  // context entry) when the dsh host provides the registry, so the
  // model-facing prompt carries the ACTIVE role's system prompt and its
  // available-functions block. The service exists only in full profiles (the
  // `@deepseek-ai/dsh-system-prompt` bundle); headless profiles have no
  // model-facing prompt assembly, so the probe returns absent and the plugin
  // keeps booting without the prompt seam — identical degradation to the
  // webServer seam above. The adapter's registry disposers are collected
  // into the fiber disposer below via `promptDisposers`.
  const promptDisposers: Array<() => void> = [];
  // Turn recall's prompt handoff, plus its optional one-shot query scout. The
  // agent loop claims a step's user message out of the inbox BEFORE it appends
  // it to the session log, so the `agent/pre-step` payload is the only place
  // the step's own prompt exists at context-refresh time — including the FIRST
  // turn's. The listener is therefore ALWAYS installed with the recall
  // adapter: it notes that message for the same step's `## Relevant memory`
  // render, and, when the probed llm service exposes `stream`, also runs one
  // bounded query extraction on the step's route before admission. The scout
  // is fail-open (timeout/abort/parse failure yields no offer and the step
  // proceeds unchanged) and writes no memory. The disposer releases the
  // listener with the fiber.
  const scoutLlm = scoutLlmOf(llm);
  promptDisposers.push(installDshMemoryScout(ctx, {
    context: contextOptions,
    recall: memoryRecall,
    ...(scoutLlm === undefined ? {} : { llm: scoutLlm }),
  }));
  let rolePromptWired = false;
  const systemPromptRegistry = probeSystemPrompt(ctx);
  if (systemPromptRegistry) {
    try {
      const promptAdapter = new DshSystemPromptAdapter({
        registrar,
        activeRole: { get: actingRole },
        roleFunctionsMap,
        discoveryRolePrompt,
        roles: () => resolvedRoles,
        directory: dirs.roleboxDir,
        isGraphWorker: context => workerBoundary?.isWorker(context.agent ?? undefined) ?? false,
        computerContext: context => {
          const agent = context.agent ?? context.scope;
          return computerContext(agent && typeof agent === "object" ? agent as DshMemoryAgent
            : { id: context.sessionID ?? context.sessionId });
        },
        browseContext: context => {
          const agent = context.agent ?? context.scope;
          return browseContext(agent && typeof agent === "object" ? agent as DshMemoryAgent
            : { id: context.sessionID ?? context.sessionId });
        },
        memoryContext: context => {
          const agent = context.agent ?? context.scope;
          return memoryContext.render(agent && typeof agent === "object" ? agent as DshMemoryAgent
            : { id: context.sessionID ?? context.sessionId });
        },
        recallContext: context => memoryRecall.render(context),
        focusContext: context => sessionFocus.render(context),
      });
      promptAdapter.register(systemPromptRegistry);
      promptDisposers.push(() => promptAdapter.dispose());
      rolePromptWired = true;
      log.info("Rolebox system-prompt contributions registered", {
        section: "rolebox:role",
        context: "rolebox:context",
      });
    } catch (err) {
      log.warn("System-prompt registration failed — degrading", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    log.warn("No systemPrompt service on ctx — role prompt injection disabled");
  }

  // Optional skills service seam — register rolebox's LAZY skill provider on
  // dsh's global `ctx.skills` registry for top-level role skills. Private
  // child skills use the role-scoped loader.
  // The registry's plugin seam is `registerProvider(create)` — a FACTORY — fed
  // the `(control) => SkillProvider` factory built from the resolved roles (the
  // candidate pool, narrowed by the provider to the active ∪ default roles),
  // the shared `activeRole` ActiveRoleRef holder (the active set, read at list
  // time), and the promoted default role. The service exists only when the
  // profile mounts the `dsh-skill` registry row; headless / minimal profiles
  // have no skill registry, so the probe returns absent and the plugin keeps
  // booting without it — identical degradation to the systemPrompt seam above.
  // The registration disposer is collected into the fiber disposer below via
  // `skillDisposers`.
  const skillDisposers: Array<() => void> = [];
  const skillRegistry = probeSkillRegistry(ctx);
  if (skillRegistry) {
    try {
      const skillProviderFactory = createDshSkillProviderFactory({
        roles: resolvedRoles,
        activeRole,
        ...(config.defaultRole ? { defaultRoleId: config.defaultRole } : {}),
      });
      // Capture the provider instance the registry's factory creates so the
      // `refreshSkillCatalog` seam wired above can invalidate its catalogs on
      // a role change. The registry invokes `create(control)` synchronously,
      // so `skillProvider` is assigned before `registerProvider` returns.
      const captureProvider = (
        control: DshSkillProviderControl,
      ): DshSkillProviderLike => {
        const provider = skillProviderFactory(control);
        skillProvider = provider;
        return provider;
      };
      const dispose = skillRegistry.registerProvider(captureProvider);
      skillDisposers.push(dispose);
      log.info("Rolebox skill provider registered", {
        provider: ROLEBOX_SKILL_PROVIDER,
        candidateRoles: resolvedRoles.length,
      });
    } catch (err) {
      log.warn("Skill-provider registration failed — degrading", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    log.debug("No skills service on ctx — rolebox skill provider disabled");
  }

  // 4. Compile + register tools (dsh session adapter drives the session tools).
  //
  // graph-notify injection seam (subtask: DSH graphNotify assembly). The dsh
  // SessionStore has NO `prompt` — the opencode/Pi `sessionClient.prompt` way
  // of delivering graph `<system-reminder>` reminders has no SessionStore
  // equivalent. dsh's per-session message delivery lives on the live `Agent`
  // surface (`ctx.agents`), which is mounted only in full profiles. Probe it
  // OPTIONALLY: when the live agent registry is present the session adapter's
  // `prompt()` delivers graph-notify reminders into the target session's agent
  // (the dsh equivalent of opencode/Pi graph-notify), preferring a WAKING
  // member (`steer`, then `followup`; rc.6 runtime-types.d.ts:115-123) and
  // falling back to `inject` (:124-132), which queues model-facing context
  // WITHOUT waking an idle driver; when the registry is absent the adapter
  // keeps its documented no-op and the graph engine's F6 notifier logs the
  // degraded reminder — never a crash, never gating boot.
  // The optional host grouping (`ctx.get("workspaceRegistry")`) and
  // agent-composition (`ctx.get("agentPresets")`) seams are resolved PER CALL
  // inside `teamRuntime` below, never once here: a sibling plugin's service may
  // mount AFTER this plugin composes (the Workspace registry's `storageDomain`
  // and `sessionPersistence` dependencies resolve asynchronously), and a
  // startup-time probe silently disabled the seam for the whole process
  // lifetime when it missed. Absent (headless/minimal profile) → peers keep
  // whatever placement and process-wide composition the host gave them.
  const promptInjector = buildAgentPromptInjector(agentRegistry);
  const graphNotifyWired = promptInjector !== undefined;
  const sessionAdapter = new DshSessionAdapter(ctx.sessions, {
    ...(promptInjector ? { promptInjector } : {}),
  });
  // Optional host attachment seam (`ctx.attachments` / `ctx.get('attachments')`)
  // — probed structurally, exactly like ctx.agents / ctx.sandbox, and handed to
  // the factory so a canonical image attachment (a screenshot) is committed to
  // the host store and reaches the model as a real image block instead of a
  // text line. Absent → the factory keeps its text-only output.
  const attachments = probeAttachments(ctx);
  const factory = new DshToolFactory({ attachments,
    memoryContext: (exec, name) => memoryContext.forTool(exec.agent ?? {}, name),
  });

  // ── dsh dispatch path (subtask 8) ────────────────────────────────────────
  //
  // The dsh platform's "dispatch manager" for LOOP worker rounds: routes loop
  // rounds through the dsh services instead of the opencode SDK client —
  // `ctx.subagents.startActivation` for spawning (per-role agent mapping via the
  // providers {@link DshAgentRegistrar} registered above), `ctx.sessions` +
  // the run's `result` promise for collecting results, `run.dispose()` for
  // cancellation, and stopReason→DispatchTaskStatus translation so failures
  // map to the loop coordinator's semantics. The role's prompt/model/context are
  // composed at the CALL SITE (`composeRequest`), because a rolebox provider
  // declares `prepareContinuable` and therefore never sees its own `start()`.
  const dshDispatch = new DshDispatchAdapter({
    subagents: ctx.subagents,
    sessionClient: sessionAdapter,
    // dsh REQUIRES a live parent `Agent` on every start request
    // (`dsh-subagent/lib/types/types.d.ts:139-143`) and the in-process driver
    // dereferences it while composing the child. Resolve it from the probed
    // live-agent registry (`ctx.agents`); when the registry is absent
    // (headless/minimal profile) or the session has no live agent, the adapter
    // fails loud with DshParentUnresolvedError instead of forwarding
    // `parent: undefined`.
    parentResolver: (sid) => agentRegistry?.get(sid),
    composeRequest: (agent, request) => registrar.composeSpawnRequest(agent, request),
    directory: process.cwd(),
  });

  // ── The outcome run path's host layer ────────────────────────────────────
  //
  // A declared graph is dispatched by the host capability layer
  // (`src/graph/host/outcome-host.ts`), not by a legacy engine:
  //   - `DshOutcomeDelivery` starts one dsh subagent run per attempt and
  //     observes its terminal result (the attempt's credential travels in that
  //     worker's prompt — the one channel it belongs to);
  //   - the `OutcomeHost` holds the credential vault, the durable execution
  //     index, the invocation identity (D9) and the completion bridge that
  //     settles a finished attempt through `settleNatural`. The vault keeps the
  //     `durableCredentialStore: "none"` default: this host cannot
  //     substantiate a platform-isolated store, so no durable artifact holds a
  //     credential value and a crash-window attempt whose value is gone is
  //     reported as unsettled rather than re-delivered with an invented one;
  //   - `graph_declare` reports the persisted plan through `onGraphDeclared`,
  //     which starts (or resumes) the graph through the runtime's own
  //     `resume` — the same entry the boot sweep uses.
  //
  // The store root is deliberately a host directory beside the workspace state
  // (workers are not handed its path): see `credential-vault.ts` for what that
  // can and cannot isolate on a same-account platform.
  const graphRuntimes = new Map<string, ReturnType<typeof openGraphRuntime>>();
  const createExecutor = ctx.tools.setRoot || ctx.tools.setExecutor
    ? await loadDshWorkerExecutorFactory(ctx, ctx.tools.setRoot ? "registry" : "executor") : undefined;
  workerBoundary = installDshGraphWorkerBoundary(
    createDshGraphWorkerGrantHost(() => [...graphRuntimes.values()].map(runtime => runtime.host)),
    ctx.tools, (event, listener) => ctx.on(event, listener),
    createExecutor,
    (agent, startup) => {
      const { roleId } = resolveDshSessionContext(contextOptions, agent, startup.agent, startup);
      return prepareDshGraphWorkerRolePrompt(resolvedRoles, roleId, publishedToolNames);
    },
    publishedToolNames,
  );
  primaryDiscovery = installDshRoleToolDiscovery({
    tools: ctx.tools,
    subscribe: (event, listener, options) => ctx.on(event, listener, options),
    createExecutor,
    skipAgent: agent => {
      const { worker, provider, role, nativeDelegate } = resolveDshSessionContext(contextOptions, agent);
      return !!worker || (provider !== undefined && !role && !nativeDelegate && ctx.subagents.getProvider(provider) !== undefined);
    },
    agentOf: id => agentRegistry?.get(id),
    canonicalName: name => canonicalToolNames.get(name) ?? name,
    roleOf: agent => {
      const { requestedRoleId, role } = resolveDshSessionContext(contextOptions, agent);
      return { id: requestedRoleId ?? undefined, preload: roleToolPreload(role?.config, publishedToolNames) };
    },
    allowed: (roleId, name) => {
      const role = roleId ? findGraphWorkerRole(resolvedRoles, roleId) : undefined;
      if (roleId && !role) return false;
      const canonical = canonicalToolNames.get(name) ?? name;
      return dshRoleToolRule(role?.config.tools, name, canonical) !== false;
    },
    notifyChange: () => ctx.emit("tools/change"),
  });
  let sessionPersistence: unknown;
  try { sessionPersistence = ctx.get("sessionPersistence"); } catch { /* Optional host service. */ }
  let agentLoop: { createAgent?: unknown; resume?: unknown } | undefined;
  try { agentLoop = ctx.get("agentLoop") as typeof agentLoop; } catch { /* Optional host service. */ }
  const teamAgents = agentRegistry as DshTeamSessionAdapterOptions["agents"] | undefined;
  const persistence = sessionPersistence as { open?: unknown; inspect?: unknown } | undefined;
  const teamWired = rolePromptWired && typeof ctx.tools.guard === "function" && typeof ctx.sessions.flush === "function" &&
    typeof teamAgents?.create === "function" && typeof teamAgents?.resume === "function" &&
    typeof agentLoop?.createAgent === "function" && typeof agentLoop?.resume === "function" &&
    (typeof persistence?.open === "function" || typeof persistence?.inspect === "function");
  let teamStopping = false;
  let teamReady = false;
  let teamShutdown = Promise.resolve();
  const teamRuntimes = new Map<string, { runtime: TeamRuntime; session: DshTeamSessionAdapter }>();
  const teamSubscriptions: Array<() => void> = [];
  function teamRuntime(directory: string) {
    if (teamStopping) throw new Error("Team runtime is shutting down");
    if (!teamWired || !teamAgents) throw new Error("This DSH host cannot run durable team sessions");
    if (!isAbsolute(directory)) throw new Error("Team tools require an absolute session workspace");
    const workspace = realpathSync(directory);
    let entry = teamRuntimes.get(workspace);
    if (!entry) {
      const session = new DshTeamSessionAdapter({
        directory: workspace,
        sessions: ctx.sessions,
        agents: teamAgents,
        bindRole: (sessionId, roleId) => {
          activeRole.set(sessionId, roleId);
          activeRoleStore.saveSync(activeRole.snapshot());
          // A peer's role is bound BEFORE its session is published, so the
          // switcher's restore listener leaves it untouched (the binding is
          // already in force). Refresh the candidate role set here instead, or
          // the peer's skills would be missing from the shared catalog.
          refreshSkillCatalog();
        },
        roleOf: sessionId => activeRole.has(sessionId) ? actingRole(sessionId) : undefined,
        resolveRole: roleId => resolveTeamRole(roleId),
        readExecutionEvents: id => readDshExecutionEvents(ctx.sessions, sessionPersistence, id),
        // A peer is created through the agent factory, which skips the gateway
        // session.create accounting; attach it to the Workspace that owns this
        // adapter's (already realpath'd) directory. The host service is resolved
        // PER CALL, never once at apply: an optional service may mount after
        // this plugin composes (a startup-time probe silently left peers outside
        // every workspace). Best effort: the adapter logs and swallows a host
        // rejection.
        attachWorkspace: async (sessionId: string) => {
          const registry = probeWorkspaceRegistry(ctx);
          if (!registry) return;
          const owner = await registry.resolveByPath(workspace);
          await owner?.attachSession(sessionId);
        },
        // Look up the service per call because the preset registry can mount after Rolebox.
        composePeer: async (presetId, phase) => {
          const presets = probeAgentPresets(ctx);
          if (!presets) return undefined;
          let id: string;
          try {
            id = (await presets.resolve(presetId)).id;
          } catch (error) {
            if (presetId === undefined) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            if (phase === "create") throw new Error(`Cannot resolve inherited team preset ${presetId}: ${detail}`, { cause: error });
            log.warn("dsh team agent preset unavailable; using the host default", { agentPreset: presetId,
              error: detail });
            id = (await presets.resolve()).id;
          }
          return { presetId: id, mount: async (agentCtx: unknown) => { await presets.mount(agentCtx, id); } };
        },
      });
      const runtime = new TeamRuntime({ directory: workspace, platformId: "dsh", session,
        roles: () => resolvedRoles, canPollStatus: true, memberProblem,
        creatorPreset: sessionId => {
          const live = teamAgents.get(sessionId);
          const composed = dshAgentPreset({ agent: live });
          if (composed) return composed;
          const owner = live?.session ?? ctx.sessions.get(sessionId);
          if (!owner) return undefined;
          const presets = probeAgentPresets(ctx);
          if (presets?.presetForSession) return presets.presetForSession(owner) ?? undefined;
          // Older registries expose the selection through session events and the header.
          const selection = readDshSessionEvents(owner).findLast(event => event.type === "agent-preset/selected")?.data;
          const recorded = selection && typeof selection === "object" && "agentPreset" in selection
            ? selection.agentPreset : owner.header?.agentPreset;
          return typeof recorded === "string" && recorded.length > 0 ? recorded : undefined;
        },
        // A session switched to another role must not keep acting for its team
        // member; the reconciler pauses the team instead of recording its turns.
        // A cold peer with no selection may recover its descriptor's role;
        // an explicit selection or clear still belongs to the user.
        memberAuthorized: member => !member.sessionId || session.memberAuthorized(member.sessionId, member.roleId) });
      entry = { runtime, session };
      teamRuntimes.set(workspace, entry);
      if (teamReady) runtime.start();
      // Repair peers created before the host recorded their workspace (or by a
      // host that never did). Entries are cached per workspace, so this runs
      // once per workspace — on team_create and on boot recovery. Never
      // awaited: a grouping repair must not delay or fail team tooling.
      void runtime.adoptSessions().catch(error =>
        log.warn("dsh team workspace repair failed", { error: error instanceof Error ? error.message : String(error) }));
    }
    return entry.runtime;
  }
  /** Common caller checks for every team tool: lifecycle, session identity, worker boundary. */
  function teamCaller(context: CanonicalToolContext, toolName: string): { roleId: string; directory: string } {
    if (teamStopping) throw new Error("Team runtime is shutting down");
    if (!teamReady) throw new Error("Team runtime is still initializing");
    const live = teamAgents?.get(context.sessionID);
    const session = ctx.sessions.get(context.sessionID) ?? live?.session;
    if (!session) throw new Error("Team tools require a known DSH session");
    const agent = live ?? { id: context.sessionID, session };
    if (workerBoundary?.isWorker(agent)) throw new Error("Graph workers cannot use team tools");
    const resolved = resolveDshSessionContext(contextOptions, agent);
    if (resolved.role?.config.tools?.[toolName] === false) throw new Error(`Tool ${toolName} is disabled for the active role`);
    if (!resolved.directory) throw new Error("Team tools require a session workspace");
    return { roleId: resolved.roleId, directory: resolved.directory };
  }
  function teamContext(context: CanonicalToolContext, toolName: string): CanonicalToolContext {
    const resolved = teamCaller(context, toolName);
    if (!resolvedRoles.some(role => role.id === resolved.roleId)) throw new Error(
      "Team tools require an active top-level role; select one for this session, or configure rolebox.activeRole for headless hosts");
    return { ...context, agent: resolved.roleId, directory: resolved.directory, worktree: resolved.directory };
  }
  // Role discovery is useful BEFORE a role is selected (a headless host cannot
  // pick one otherwise), so `team_list_roles` uses this narrower gate: the same
  // lifecycle, session, worker and tool-permission checks, minus the active-role
  // requirement.
  function teamDiscoveryContext(context: CanonicalToolContext, toolName: string): CanonicalToolContext {
    const resolved = teamCaller(context, toolName);
    return { ...context, agent: resolved.roleId || context.agent, directory: resolved.directory, worktree: resolved.directory };
  }
  // `team_list_roles` is the one discovery tool; every other team tool keeps the
  // full active-role requirement.
  const teamContexts: Record<string, (context: CanonicalToolContext, toolName: string) => CanonicalToolContext> = {
    team_list_roles: teamDiscoveryContext,
  };
  const teamTools: Record<string, CanonicalToolDef> = teamWired ? Object.fromEntries(
    Object.entries(createTeamTools(context => teamRuntime(context.directory))).map(([name, tool]) => [name, {
      ...tool, execute: (args, context) => tool.execute(args, (teamContexts[name] ?? teamContext)(context, name)),
    } satisfies CanonicalToolDef]),
  ) : {};
  const restoreTeamWorkspace = (directory: string | undefined) => {
    if (!teamWired || teamStopping || !directory || !isAbsolute(directory) || !existsSync(join(directory, ".rolebox", "team"))) return;
    try { teamRuntime(directory); }
    catch (error) { log.warn("dsh team recovery failed", { error: error instanceof Error ? error.message : String(error) }); }
  };
  if (teamWired) {
    restoreTeamWorkspace(process.cwd());
    for (const session of ctx.sessions.list()) {
      restoreTeamWorkspace(resolveDshSessionContext(contextOptions, { id: session.id, session }).directory);
    }
    const created = ctx.on("session/created", (...args) => {
      const session = args[0] as ReturnType<DshSessionStoreLike["get"]>;
      if (session) restoreTeamWorkspace(resolveDshSessionContext(contextOptions, { id: session.id, session }).directory);
    });
    if (created) teamSubscriptions.push(created);
    const events = ctx.on("session/event", (...args) => {
      const session = args[0] as ReturnType<DshSessionStoreLike["get"]>;
      const event = args[1] as { type?: string } | undefined;
      if (!session || !event?.type || teamStopping || !teamReady) return;
      if (event.type === "working-directory/change") {
        restoreTeamWorkspace(resolveDshSessionContext(contextOptions, { id: session.id, session }).directory);
      }
      const type = event.type === "turn/start" ? "session.status" : event.type === "turn/end" ? "session.idle" : "session.updated";
      for (const { runtime } of teamRuntimes.values()) {
        void runtime.handleEvent({ type, rawType: event.type, properties: { sessionID: session.id,
          ...(type === "session.status" ? { status: { type: "busy" } } : {}) } }).catch(error => {
          log.warn("dsh team event handling failed", { error: error instanceof Error ? error.message : String(error) });
        });
      }
    });
    if (events) teamSubscriptions.push(events);
  }
  function openGraphRuntime(workspace: string) {
    let outcomeHost: OutcomeHost | undefined;
    const outcomeDelivery = new DshOutcomeDelivery({
      subscribeExecutionEvents: (id, listener) => ctx.on("session/event", (...args: unknown[]) => {
        const session = args[0] as { id: string; events?: readonly import("../platform/adapters/dsh/session/session.ts").DshSessionEventLike[];
          snapshotEvents?(): readonly import("../platform/adapters/dsh/session/session.ts").DshSessionEventLike[] };
        const event = args[1] as { type: string };
        if (session.id === id && event.type === "turn/end") listener(session.snapshotEvents?.() ?? session.events ?? []);
      }) ?? (() => { }),
      readExecutionEvents: (id) => readDshExecutionEvents(ctx.sessions, ctx.get("sessionPersistence"), id),
      // Execution context travels with the attempt; the worker boundary puts
      // the target role into the child's scoped system section before its first turn.
      workerExecutionPrompt: (request) => {
        const prompt = prepareDshGraphWorkerExecutionPrompt(resolvedRoles, request.agent, workspace,
          request.declaredTools, request.toolPresentation, publishedToolNames);
        const memory = systemPromptRegistry ? "" : memoryContext.render({ session: { header: { cwd: workspace } } }, request.agent, request);
        const computer = systemPromptRegistry ? "" : computerContext({ session: { header: { cwd: workspace } } }, request.agent, request);
        // The fallback path carries the browse workflow block too: a headless
        // profile has no system-prompt registry, and a worker that may browse
        // must still read the snapshot/act/verify rules.
        const browse = systemPromptRegistry ? "" : browseContext({ session: { header: { cwd: workspace } } }, request.agent, request);
        return [prompt, memory, computer, browse].filter(Boolean).join("\n\n");
      },
      composeRequest: (agent, request, workerExecutionPrompt) =>
        registrar.composeSpawnRequest(agent, request, workerExecutionPrompt),
      startWorker: async (label, start, request) => workerBoundary!.start(label, start, {
        ...request,
        delegationTools: workerDelegationToolsForRole(resolvedRoles, request.agent, publishedToolNames),
      }),
      subagents: ctx.subagents,
      parentResolver: (sid) => agentRegistry?.get(sid),
      onStartFailed: (_request, effect, reason) => {
        outcomeHost?.reportDeliveryFailure(effect, reason);
      },
      onStarted: (_request, effect, execution) => {
        // The platform named the subagent run it created: the host records the
        // FACT, which is what lets a restart reconcile the effect instead of
        // reporting it as an unknown create.
        outcomeHost?.confirmExecution(effect, execution);
      },
      onSettled: (settlement) => {
        const { request } = settlement;
        outcomeHost?.recordExecutionObservation(request.graphId, request.attemptId);
        if (settlement.kind === "failed") {
          void outcomeHost?.failObservedExecution(request.graphId, request.nodeId, request.attemptId)
            .catch((error: unknown) => log.warn("Graph failure settlement failed", { error: error instanceof Error ? error.message : String(error) }));
          log.warn("dsh outcome dispatch: attempt did not complete", {
            graphId: request.graphId,
            nodeId: request.nodeId,
            attemptId: request.attemptId,
            reason: settlement.reason,
          });
          return;
        }
        // THE ONE ENTRY FOR "THE EXECUTION ENDED" (DEFECT 2). The run reached its
        // end; whether that end SETTLES the attempt is the host's decision, and
        // the outcome may come from the plan's pinned completion OR from the
        // outcome the WORKER'S OWN LAST TURN declared. `complete` alone could not
        // do that: an attempt whose worker answered in prose had no channel at
        // all.
        void outcomeHost
          ?.settleFinishedAttempt(request.graphId, request.attemptId)
          .then((report) => {
            // Any settlement moves the graph state the console renders.
            notifyRoleboxChanged("graph");
            log.debug("dsh outcome completion settled", {
              graphId: request.graphId,
              attemptId: request.attemptId,
              kind: report.kind,
              // WHICH CHANNEL SETTLED IT, when one did: the plan's pinned
              // completion or the worker-declared outcome. `unsettled` is the
              // honest third answer, and its reason is logged so a stranded
              // attempt is diagnosable from the boot log alone.
              ...(report.kind === "settled" ? { channel: report.channel } : {}),
              ...(report.kind === "unsettled" ? { reason: report.reason } : {}),
            });
          })
          .catch((err: unknown) => {
            log.warn("dsh outcome completion failed", {
              graphId: request.graphId,
              attemptId: request.attemptId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      },
    });
    // THE HOST'S OWN STATE ROOT IS NOT THE WORKSPACE. A dispatched worker runs
    // with the workspace as its root, so keeping the store under
    // `<workspace>/.rolebox/state` handed every worker the directory. This is the
    // one path-shaped part of the boundary — `credential-vault.ts` states why it
    // is not isolation by itself and what the vault does NOT put on disk.
    const outcomeStoreRoot = graphStoreRoot(getDataDir(), workspace);
    // THE SHIPPED CAPABILITY SET IS BUILT ONCE AND SHARED (P4 items 1, 3, 4).
    //
    // ONE validator registry and ONE completion-policy registry are handed to the
    // HOST (the run path) and to the TOOLSET (graph_declare's compile step), so
    // compile and run resolve against the same source of truth: a plan can only
    // pin a registration this process will look up at acceptance, and a natural
    // mapping can only be authorized by a policy revision this process installed.
    //
    // WHY THE ENVIRONMENT IS THE AUTHORIZATION SURFACE. Completion policies are
    // declarations in reviewed source; the operator who launches the host
    // authorizes exact `id@revision` pairs through
    // `ROLEBOX_GRAPH_COMPLETION_POLICIES` (see
    // `src/graph/policy/declarations.ts`, which documents the JSON document).
    // Nothing in a graph declaration, a workspace file or a worker submission can
    // add an authorization: the loader recomputes each digest from the reviewed
    // or operator-declared body and installs nothing else. With no configuration
    // the registry is EMPTY and a natural mapping that requests an `id@revision`
    // is refused as `completion-policy-unknown` (the id is not installed);
    // `completion-policy-unavailable` names the other two shapes — a natural
    // mapping with no `completion_policy` request at all, or a compile with no
    // policy registry handed to it. Never silently downgraded to explicit.
    //
    // THE TRUSTED COMMAND POLICY, when an operator configures one, is what a
    // `command-exit` acceptance requirement is judged by; it is host
    // configuration keyed by (graph, node, outcome), so a worker can neither
    // author nor select the command.
    const graphWait = new GraphWait(outcomeStoreRoot);
    const sendGraphNotification = createGraphNotificationSender(sessionAdapter);
    const graphApplication = GraphApplication.open({
      notifications: {
        send: async notification => {
          // Dispatched graph workers wait synchronously in-turn via graph_wait;
          // sending async followup notifications would either wake a settled
          // worker redundantly or retry forever once DSH disposes the worker.
          if (isGraphWorkerSession(notification.sessionId) || outcomeHost?.workerPrincipalOf(notification.sessionId)) {
            return true;
          }
          return sendGraphNotification(notification);
        },
      },
      workspaceDir: workspace,
      storeRoot: outcomeStoreRoot,
      deliver: outcomeDelivery.deliver,
      defaultWorkerToolPresentation: { mode: "native" },
      workerDelegationToolsOf: (_invocation, workerRoleId) =>
        workerDelegationToolsForRole(resolvedRoles, workerRoleId, publishedToolNames),
      workerToolPresentationOf: (invocation, workerRoleId, authorized) => {
        const agent = invocation.sessionId ? agentRegistry?.get(invocation.sessionId) : undefined;
        if (agent) {
          if (!usesDshRoleToolDiscovery({ agent })) return undefined;
        } else {
          // During recovery the declaring agent may not have resumed yet. Its
          // recorded preset, when known, is authoritative over the host default.
          const presets = probeAgentPresets(ctx);
          if (!presets) return undefined;
          const session = invocation.sessionId ? ctx.sessions.get(invocation.sessionId) : undefined;
          const recorded = session && presets.presetForSession?.(session);
          return isDshDiscoveryPreset(recorded) ? { mode: "discover", preload: [] } : undefined;
        }
        const role = findGraphWorkerRole(resolvedRoles, workerRoleId);
        const preload = roleToolPreload(role?.config, publishedToolNames).filter(name => authorized?.includes(name));
        return { mode: "discover", preload };
      },
      workerTaskToolsOf: (invocation, workerRoleId) => {
        const parent = invocation.sessionId ? agentRegistry?.get(invocation.sessionId) : undefined;
        const workerRole = findGraphWorkerRole(resolvedRoles, workerRoleId);
        if (!parent || !workerRole) return [];
        // The preset supplies the catalog. Each graph node supplies its own acting role.
        const catalog = workerBoundary?.isWorker(parent)
          ? workerBoundary.rawCatalogOf(parent)
          : usesDshRoleToolDiscovery({ agent: parent }) && primaryDiscovery
            ? primaryDiscovery.catalogOf(parent) : readDshToolCatalog(ctx.tools, parent);
        return (catalog ?? []).map(tool => tool.name).filter(name => {
          const canonical = canonicalToolNames.get(name) ?? name;
          return dshWorkerTaskToolAllowed(name) && dshWorkerTaskToolAllowed(canonical) &&
            dshRoleToolRule(workerRole.config.tools, name, canonical) !== false;
        });
      },
      // The registry and the credential RECORDS are durable; no credential VALUE
      // is (the vault default), because this host cannot substantiate the
      // platform boundary a durable value would need.
      //
      // THE SHIPPED ACCEPTANCE PRIMITIVES (P4 items 2 and 4): schema, artifact,
      // command exit and human approval are installed here, each with a real
      // implementation, and the SAME registry is handed to the toolset below so a
      // declaration is compiled against exactly what the run path can check.
      env: process.env,
      // Natural completion is authorized by the operator's configuration, and the
      // run path corroborates a plan's pinned revision against the same registry
      // graph_declare compiled with.

      declareInvocationIdentity: false,
      // The platform's own child-session fact, read back from the confirmed
      // execution: for a local dsh run the run id IS the published child session
      // id, so the worker of an attempt is the session `onStarted` reported.
      workerSessionOf: (execution) => execution.executionId,
      // THE PLATFORM PORTS (P2 part 2 / F3). The dispatch adapter's own question
      // — "does an execution already exist for this stable effect id, and which
      // one?" — is answered from the dsh child listing by the run's durable label,
      // and the boot sweep's terminal read and re-subscribe are installed too.
      // dsh's answers are what the platform can substantiate: the query can NAME
      // an execution and can never prove one absent, the terminal read is
      // `unknown` (no durable outcome exists on the surface rolebox consumes),
      // and the watch is `unsupported` (a run's result promise belongs to the
      // process that started it). Each of those is REPORTED by the host, never
      // rounded into a launch, a settlement or a silent strand.
      query: outcomeDelivery.executionQuery,
      observeExecution: outcomeDelivery.observeExecution,
      // THE PLATFORM'S READING OF THE WORKER'S OWN LAST TURN (DEFECT 2): the
      // outcome an execution that ended WITHOUT its pinned completion declared
      // for itself. The adapter records a reading exactly where it already reads
      // the child's events (the execution-query prime and the completion watch)
      // and answers `unavailable` for an execution it has not read — never a
      // guess, and never a credential.
      derivedOutcomeOf: outcomeDelivery.derivedOutcomeOf,
      watchCompletion: outcomeDelivery.watchCompletion,
      // THE PLATFORM CANCEL PORT (P3). A trusted cancel command's durable intents
      // are handed to dsh through this: a run THIS process started is aborted
      // through its run handle and confirmed by its own `result` promise
      // (`stopReason === "aborted"`); a run it did not start is answered
      // `unsupported` or `requested` — never "cancelled" — because dsh's
      // `interrupt()` returns void and substantiates nothing.
      cancelExecution: outcomeDelivery.cancelExecution,
    });
    outcomeHost = graphApplication.host;

    const capabilities = graphApplication.capabilities;
    for (const issue of capabilities.completionPolicyIssues) {
      log.warn("dsh outcome graph: completion-policy configuration", {
        issue: describeCompletionPolicyIssue(issue),
      });
    }
    for (const issue of capabilities.approvalPolicyIssues) {
      log.warn("graph approval-policy configuration", { issue });
    }
    for (const issue of capabilities.commandPolicyIssues) {
      log.warn("dsh outcome graph: trusted command policy", {
        index: issue.index,
        issue: issue.message,
      });
    }
    log.info("dsh outcome graph capabilities installed", {
      validators: capabilities.validatorIds.join(","),
      commandBindings: capabilities.commandBindings,
      completionPolicies: capabilities.authorizedCompletionPolicies
        .map((ref) => ref.id + "@" + ref.revision)
        .join(","),
      completionPolicyEnv: COMPLETION_POLICY_AUTHORIZATION_ENV,
    });

    // The outcome toolset: the four entries that operate on a DECLARED graph.
    // No manager / dispatch seam is injected, so it can never build a legacy
    // engine; the outcome deps are the host layer above.
    const effectiveGraphAgent = (sessionID?: string) => effectiveRoleForSession(sessionID) ?? "";
    const runtimeTools: Record<string, CanonicalToolDef> = {
      ...graphApplication.createTools(
        effectiveGraphAgent,
        () => notifyRoleboxChanged("graph"),
      ),
      ...outcomeHost.bindTools({ graph_wait: createGraphWaitTool(graphWait) }, effectiveGraphAgent),
    };
    // Boot recovery for declared graphs: a graph interrupted by the previous
    // process is continued from its persisted state, and one that was declared
    // but never started gets its first execution — through the same runtime entry
    // the declaration seam uses. The sweep names each graph's recorded declaring
    // invocation, so a pending effect re-arms under the parent it belongs to.
    // Best-effort: a failure is logged, never gates boot.
    void outcomeHost
      .recoverDeclaredGraphs()
      .then(async (report) => {
        // THE AWAITING INVENTORY IS CONSUMED, NOT JUST PRINTED (F4). Every
        // confirmed execution the sweep is still waiting on is handed back to the
        // platform adapter, which re-subscribes where dsh supports it and reports
        // the ones it cannot keep observing. On dsh the watch is `unsupported`
        // (a run's result promise belongs to the process that started it), so the
        // report names each execution nobody is listening to — the observable
        // block, never a silent strand — and the next boot sweep re-asks.
        const watching = await outcomeHost?.retainAwaitingCompletions(
          report.awaitingCompletion,
          { onSettled: () => notifyRoleboxChanged("graph") },
        );
        if (
          watching !== undefined &&
          (watching.watched.length > 0 ||
            watching.settled.length > 0 ||
            watching.unwatched.length > 0)
        ) {
          log.warn("dsh outcome graph observation", {
            watched: watching.watched,
            settled: watching.settled,
            unwatched: watching.unwatched.map(
              (entry) =>
                entry.graphId + ":" + entry.attemptId + ":" + entry.executionId,
            ),
          });
        }
      })
      .catch((err: unknown) => {
        log.warn("dsh outcome graph recovery failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return { host: outcomeHost, application: graphApplication, waiter: graphWait, delivery: outcomeDelivery,
      tools: runtimeTools, workspace, storeRoot: outcomeStoreRoot };
  }
  function graphRuntime(directory: string) {
    if (!isAbsolute(directory)) throw new Error("Graph tools require an absolute session workspace");
    const workspace = realpathSync(directory);
    let runtime = graphRuntimes.get(workspace);
    if (!runtime) {
      runtime = openGraphRuntime(workspace);
      graphRuntimes.set(workspace, runtime);
    }
    return runtime;
  }
  const resolveGraphRuntime = (context: CanonicalToolContext) => graphRuntime(context.directory);
  const graphTools: Record<string, CanonicalToolDef> = Object.fromEntries(
    Object.entries({
      ...createOutcomeGraphTools(createGraphToolSet()),
      graph_wait: createGraphWaitTool(new GraphWait("")),
    }).map(([name, tool]) => [name, {
      ...tool,
      execute: (args, context) => resolveGraphRuntime(context).tools[name]!.execute(args, context),
    } satisfies CanonicalToolDef]),
  );
  const restoreGraphSession = (session: { id: string; header?: { cwd?: string } }) => {
    if (!session.header?.cwd) return;
    try {
      graphRuntime(session.header.cwd);
      workerBoundary.prepare(agentRegistry?.get(session.id));
    } catch (error) {
      log.warn("dsh session graph recovery failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  for (const session of ctx.sessions.list()) restoreGraphSession(session);
  const stopGraphSessions = ctx.on("session/created", (...args) => {
    restoreGraphSession(args[0] as { id: string; header?: { cwd?: string } });
  });

  // ── Event-driven console updates ─────────────────────────────────────────
  // Three file-system/in-process producers feed the web console's change
  // channel. None of them polls:
  //   - the outcome host reports a settlement / start through
  //     `notifyRoleboxChanged("graph")` (above);
  //   - a debounced watch on the state directory covers what neither hook sees
  //     — node-level writes, dispatch task files, progress and checkpoints;
  //   - a debounced watch on the LOG source wakes the log panel when a record
  //     lands, so the pane refreshes on the append rather than on its fallback
  //     poll. It is constructed with NO options, which is exactly what
  //     `new DshRoleboxLogsWebRoute()` below passes: the watcher resolves the
  //     location through the reader's own `resolveLogSource`, so it watches
  //     precisely what the logs route reads and cannot drift from it.
  // The route turns any of them into a coalesced SSE frame; with no console
  // connected, each costs a function call and nothing else.
  routeDisposers.push(
    watchRoleboxState(process.cwd(), () => {
      notifyRoleboxChanged("file");
    }),
  );
  routeDisposers.push(
    watchLogSource(undefined, () => {
      notifyRoleboxChanged("log");
    }),
  );

  // Loop mode: the loop coordinator drives worker rounds through the SAME
  // dsh dispatch adapter (dispatchRound/getRoundResult/cancelRound map to
  // subagents.start / run.result / run.dispose), with a LoopStore under the
  // dsh config dir for restart recovery.
  //
  // OUT-OF-SCOPE OUTLIER (pre-existing): unlike the active-role store above
  // (and the graph/dispatch stores, all rooted at `process.cwd()`), this
  // LoopStore is still rooted at `dirs.configDir` (the dsh home, ~/.dsh). It
  // is deliberately left unchanged here to keep the wiring scoped; a
  // follow-up should align it with the workspace state home.
  const loopStore = new LoopStore(dirs.configDir);
  const loopCoordinator = new LoopCoordinator(dshDispatch, {
    delayMs: 2000,
    persist: (loops) => {
      void loopStore.save(loops);
      // The coordinator persists on EVERY state transition, which makes this
      // the loop producer's own change signal — no polling, no extra hook.
      notifyRoleboxChanged("loop");
    },
  });
  const loopTools = createLoopTools(loopCoordinator, sessionAdapter);

  // Optional collision probe: the host registry's public lookup, bound once
  // (the host resolves `get` through its scope machinery, so it is read from
  // the registry, never detached from it). Absent on a double that does not
  // expose it — "no probing", i.e. the old direct registration path.
  const probeToolName: ((toolName: string) => unknown) | undefined =
    typeof ctx.tools.get === "function"
      ? (toolName: string) => ctx.tools.get?.(toolName)
      : undefined;

  // Role-snapshot registration seam (in-process role reload). The tools
  // whose behavior is bound to the resolved-role snapshot are registered as
  // ONE disposable generation: a reload disposes the previous generation and
  // registers a fresh one from the re-resolved roles. Disposal MUST precede
  // registration — the host registry keys global tools by name and rejects a
  // duplicate (packages/core/tools/src/index.ts ToolRuntime.register →
  // packages/core/scope/src/store.ts NamedEntries.insert, which throws when
  // the name is already present); the disposer returned by register() runs
  // that insert's undo SYNCHRONOUSLY, so each name is free before the new
  // definition is registered.
  const roleSnapshotDisposers: Array<() => void> = [];
  // Compiled keys the namespace filter dropped — recorded by BOTH registration
  // paths below (this role-snapshot generation and the main boot loop), so the
  // boot log's `filteredTools` reports every tool a narrowed profile actually
  // left unregistered instead of only the main-loop ones.
  const filteredTools = new Set<string>();
  const registerRoleSnapshotTools = (roles: ResolvedRole[]): number => {
    for (const dispose of roleSnapshotDisposers.splice(0)) {
      try {
        dispose();
      } catch (err) {
        log.debug("role-snapshot tool disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const getEffectiveAgent = (sessionID?: string) => {
      if (!sessionID) return undefined;
      const agent = agentRegistry?.get(sessionID) ?? { id: sessionID, session: ctx.sessions.get(sessionID) };
      return resolveDshSessionContext(contextOptions, agent).requestedRoleId ?? undefined;
    };
    const compiled = factory.compileAll({
      ...buildRoleSnapshotTools(roles, getEffectiveAgent),
      ...bindRoleVisibility({ load_role_skill: createLoadRoleSkillTool(roles) }, roles, getEffectiveAgent),
    });
    let registered = 0;
    for (const [key, def] of Object.entries(compiled)) {
      // Order: the family gates FIRST (computer use, then browse use), then the
      // namespace filter (CANONICAL names), then the collision probe. Each gate
      // is checked independently of — and before — `enabledNamespaces`, because
      // a profile that declares `["*"]` matches those namespace prefixes like
      // any other and must never turn screen control or browsing on. Only the
      // resolved gates can, and a refused name is reported exactly like a
      // namespace-filter drop.
      if (!isComputerUseRegistrationAllowed(key, computerUseEnabled)) {
        filteredTools.add(key);
        continue;
      }
      if (!isBrowseUseRegistrationAllowed(key, browseUseEnabled)) {
        filteredTools.add(key);
        continue;
      }
      if (!isNamespaceEnabled(key, config.enabledNamespaces)) {
        filteredTools.add(key);
        continue;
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
      if (plan.action === "skip") continue;
      const dispose = ctx.tools.register(plan.definition);
      const actual = plan.definition.name;
      canonicalToolNames.set(actual, key);
      publishedToolNames.set(key, actual);
      roleSnapshotDisposers.push(() => {
        dispose();
        canonicalToolNames.delete(actual);
        publishedToolNames.delete(key);
      });
      registered++;
    }
    return registered;
  };

  // Optional host webServer seam — register the composed `/rolebox` prefix
  // route on dsh's own web server. The role-switch surface (`/roles*`) and
  // the monitor surface (`/status`, `/metrics`) are composed into a SINGLE
  // registration — the real host webserver rejects a second `prefix /rolebox`
  // `register()` (`webserver: duplicate prefix route "/rolebox"`,
  // `@deepseek-ai/dsh-host-webserver` lib/index.js:54-55) — with the monitor
  // route owning `/status` + `/metrics` and delegating the `/roles*`
  // sub-paths to the role-switch handler via its `delegate` option. A
  // registration failure logs a warning and degrades (the plugin keeps
  // running without the web surface); the route disposer is collected into
  // the fiber disposer below.
  if (webServer) {
    try {
      // In-process, NON-DESTRUCTIVE role-reload seam. Built from the SAME
      // instances the boot path created:
      //   - `dirs` — the directories the runtime was booted from;
      //   - `resolvedRoles` — the mutable array `initializeRoleboxRuntime`
      //     returned, i.e. the exact reference the skill-provider factory
      //     captured (`roles: resolvedRoles`) and the boot role-snapshot
      //     generation reads;
      //   - `roleFunctionsMap` — the shared map the system-prompt adapter
      //     reads at render time;
      //   - `registrar` — the EXISTING DshAgentRegistrar (its `sync` is
      //     diff/idempotent, so re-syncing unchanged agents is a no-op).
      // The reloader mutates those containers IN PLACE, so every captured
      // consumer observes the re-resolved roles without re-registration.
      //
      // `refreshSkills` is `refreshSkillCatalog` (invalidate the LIVE
      // provider registration) and that is sufficient: DshSkillProvider
      // resolves `deps.roles` at `list()` time and that dependency IS the
      // array refilled by the reloader, so a fresh factory + re-register would
      // only churn the registration and orphan the captured `skillProvider`.
      // The reloader itself re-applies the project default role on the new
      // set.
      const roleboxReloader = new DshRoleboxReloader({
        directories: dirs,
        resolvedRoles,
        roleFunctionsMap,
        registrar,
        refreshRoleSnapshotTools: registerRoleSnapshotTools,
        refreshSkills: refreshSkillCatalog,
        ...(config.defaultRole ? { defaultRole: config.defaultRole } : {}),
      });
      const roleSwitchRoute = new DshRoleSwitchWebRoute(
        roleSwitcher,
        ctx.sessions,
        { reload: () => roleboxReloader.reload() },
      );
      // Composer draft suggester. The optional llm service is probed here so a
      // profile without it degrades to `disabled/llm-unavailable` on the route
      // instead of failing the boot; the suggester itself owns the role/config
      // resolution and the single bounded model call.
      const suggestLlm = probeLlm(ctx);
      if (!suggestLlm) {
        log.debug(
          "No host llm service on ctx — copilot draft suggestions disabled",
        );
      }
      const suggestRoute = new DshCopilotSuggestWebRoute(
        createCopilotSuggester({
          roles: resolvedRoles,
          activeRole: actingRole,
          defaultRoleId: config.activeRole,
          sessionClient: sessionAdapter,
          llm: suggestLlm,
          projectFragment: projectCopilotFragment,
          globalFragment: globalCopilotFragment,
        }),
      );
      const monitorRoute = new DshRoleboxMonitorWebRoute(
        roleSwitcher,
        ctx.sessions,
        loopCoordinator,
        process.cwd(),
        {
          // ONE `/rolebox` prefix registration for every host surface. The
          // suggester owns its exact path for every method (so a non-POST
          // reaches its 405); every other request falls through to the
          // role-switch handler.
          delegate: (req, res) => {
            if (suggestRoute.owns(req)) return suggestRoute.handle(req, res);
            return roleSwitchRoute.handle(req, res);
          },
        },
      );
      // From here on, every producer's signal reaches the SSE channel. Set
      // before `register` so no change can be missed between the two.
      notifyRoleboxChanged = (reason) => monitorRoute.notifyChanged(reason);
      const dispose = monitorRoute.register(webServer);
      routeDisposers.push(dispose);
      webRouteRegistered = true;
      monitorRouteRegistered = true;
      log.info("Rolebox routes registered on host web server", {
        prefix: ROLE_SWITCH_ROUTE_PREFIX,
        surfaces: "role-switch + monitor + copilot draft",
      });
    } catch (err) {
      log.warn("Rolebox route registration failed — degrading", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // The log view (`GET /rolebox/logs`) is its OWN prefix registration,
    // immediately beside the composed one above and on a SEPARATE try/catch:
    // `/rolebox/logs` is a different `(kind, path)` pair, so the host's
    // duplicate check does not fire and longest-prefix resolution hands it
    // every request under the logs prefix while the composed route keeps every
    // other `/rolebox/*` request. The guards are independent because the
    // surfaces are independent — a log route that cannot register must not
    // disturb the role-switch/monitor registration (and vice versa): either
    // failure logs a warning and the plugin keeps running.
    try {
      // No `logDir` / `logFile`: the route then reads wherever the logging
      // kernel writes (the writer's own resolution chain — `ROLEBOX_LOG_FILE`,
      // then `ROLEBOX_LOG_DIR`, then the workspace `.rolebox/logs` fallback),
      // exactly as `rolebox logs` does. The source is never taken from a
      // request, so an HTTP caller cannot point the reader elsewhere.
      const logsRoute = new DshRoleboxLogsWebRoute();
      routeDisposers.push(logsRoute.register(webServer));
      logsRouteRegistered = true;
      log.info("Rolebox logs route registered on host web server", {
        prefix: ROLEBOX_LOGS_ROUTE_PREFIX,
        surface: "log view (read-only GET)",
      });
    } catch (err) {
      log.warn("Rolebox logs route registration failed — degrading", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    log.debug(
      "No host web server service on ctx — skipping /rolebox route registration",
    );
  }

  // Global definitions route through the caller's session workspace. Worker
  // tool filters and the execution guard apply before the bound host tools.
  const lsp = new DshLspService(process.cwd(), context => {
    const session = ctx.sessions.get(context.sessionID);
    return {
      sessionID: session?.id,
      directory: resolveDshSessionContext(contextOptions, { id: context.sessionID, session }).directory
        || context.directory || process.cwd(),
    };
  });
  const lspSubscriptions = [
    ctx.on("session/disposed", (...args) => {
      const session = args[0] as { id: string };
      void lsp.releaseSession(session.id);
    }),
    ctx.on("session/event", (...args) => {
      const session = args[0] as ReturnType<DshSessionStoreLike["get"]>;
      const event = args[1] as { type?: string } | undefined;
      if (!session || event?.type !== "working-directory/change") return;
      const directory = resolveDshSessionContext(contextOptions, { id: session.id, session }).directory || process.cwd();
      void lsp.moveSession(session.id, directory);
    }),
  ];
  const tools = {
    ...buildCanonicalTools({
      resolvedRoles,
      getEffectiveAgent: effectiveRoleForSession,
      isWorkerSession: isGraphWorkerSession,
      outcomeGraphTools: graphTools,
      teamTools,
      directory: process.cwd(),
      extraTools: { ...createDshSessionTools(sessionAdapter), ...lsp.tools },
      capabilities: dshCapabilities(),
      // The resolved global gate. FALSE (the default) registers nothing from
      // the computer-use family; TRUE registers it, and the guard installed
      // above still enforces explicit role restrictions.
      computerUse: computerUseEnabled,
      // Same contract for the browse family: the resolved gate admits it (see
      // `resolveBrowseUseGate` for the AUTO default) and the browse guard above
      // still enforces explicit role restrictions.
      browseUse: browseUseEnabled,
      ...(browseManager ? { browseManager } : {}),
    }),
    ...loopTools,
  };
  const compiled = factory.compileAll(tools);

  const toolDisposers: Array<() => void> = [
    () => primaryDiscovery?.dispose(),
    () => workerBoundary.dispose(),
    ...(disposeRoleToolGuard ? [disposeRoleToolGuard] : []),
    () => computerUsePolicy.dispose(),
    () => browseUsePolicy.dispose(),
    // Close the browser this boot opened. The manager's dispose is async (it
    // closes every page and the driver), and the fiber disposer is sync, so the
    // close is started here and its failure is logged instead of thrown.
    () => {
      void browseManager?.dispose().catch(err => {
        log.debug("browse session manager dispose failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
  ];
  let registeredTools = 0;
  for (const [key, def] of Object.entries(compiled)) {
    // The role-snapshot tools are registered as their own disposition-managed
    // generation below — never here, or the host's duplicate-name rejection
    // would throw on boot.
    if (key in ROLE_SNAPSHOT_TOOL_KEYS) continue;
    // Order: the computer-use gate FIRST, then the namespace filter (CANONICAL
    // names), then the collision probe — the same order as the role-snapshot
    // path above, and for the same reason: `enabledNamespaces: ["*"]` must not
    // be able to enable the computer_ namespace.
    if (!isComputerUseRegistrationAllowed(key, computerUseEnabled)) {
      filteredTools.add(key);
      continue;
    }
    // Order: the browse gate sits beside the computer gate and BEFORE the
    // namespace filter — `enabledNamespaces: ["*"]` must never be able to
    // enable the browse_ namespace either. A name the gate refused is reported
    // exactly like a namespace-filter drop.
    if (!isBrowseUseRegistrationAllowed(key, browseUseEnabled)) {
      filteredTools.add(key);
      continue;
    }
    if (!isNamespaceEnabled(key, config.enabledNamespaces)) {
      filteredTools.add(key);
      continue;
    }
    // compileAll() is typed `Record<string, unknown>` (the IToolFactory port
    // contract); the compiled objects are structurally DshToolDefinition.
    const plan = resolveToolForRegistration(
      key,
      def as DshToolDefinition,
      probeToolName,
      log,
    );
    // Same skip rule as the role-snapshot path: a name the host owns under
    // both the canonical and the prefixed form is left unregistered, and the
    // skip is NOT a namespace-filter drop.
    if (plan.action === "skip") continue;
    const dispose = ctx.tools.register(plan.definition);
    canonicalToolNames.set(plan.definition.name, key);
    publishedToolNames.set(key, plan.definition.name);
    toolDisposers.push(dispose);
    registeredTools++;
  }
  // Initial generation: the same snapshot tools, registered through the reload
  // seam so a later re-registration replaces them cleanly.
  registeredTools += registerRoleSnapshotTools(resolvedRoles);

  // 5. Mount hooks (rolebox hook kinds onto dsh extension points).
  const hookProvider = new DshHookProvider(ctx, {});

  // 5a. Loop-state recovery (mirrors the opencode/pi entry): reconcile
  // persisted loops against the dsh dispatch registry and re-subscribe
  // termination listeners so interrupted loops resume after a restart.
  // Best-effort — a failed load/reconcile degrades to a fresh coordinator
  // (loopWired stays true; only the persisted loops are lost).
  try {
    const loadedLoops = loopStore.load();
    if (loadedLoops && loadedLoops.size > 0) {
      const reconciled = await loopStore.reconcile(loadedLoops, async (taskId) => {
        const status = await dshDispatch.getTaskStatus(taskId);
        return { status: status ?? "unknown", exists: status !== undefined };
      });
      for (const [id, state] of reconciled) {
        loopCoordinator.restoreState(state);
      }
      await loopCoordinator.reSubscribeListeners();
      log.info("Loop state recovered", { restored: reconciled.size });
    }
  } catch (err) {
    log.warn("loop state recovery degraded — starting fresh", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 6. Log counts mirroring src/index.ts.
  const registeredAgents = (await registrar.list()).length;
  log.info("Plugin initialized", {
    discovered,
    resolved,
    skipped,
    registeredTools,
    registeredAgents,
    computerUse: computerUseEnabled,
    browseUse: browseUseEnabled,
    filteredTools: [...filteredTools].sort(),
  });
  if (discovered === 0) {
    log.info("No roles found in rolebox directory");
  }

  // Observation-only crash reporter: on uncaughtException / unhandledRejection
  // it synchronously flushes the dsh path's rolebox state (the same saves the
  // disposer below performs) and writes ONE structured log entry. It never
  // calls process.exit, never re-throws and never touches stdout; the latch in
  // the handler makes a second event a no-op. The disposer removes exactly the
  // listeners installed here.
  const fatalReporter = new ProcessFatalReporter({
    flush: () => {
      try {
        const activeRoles = activeRole.snapshot();
        if (activeRoles.size > 0) {
          activeRoleStore.saveSync(activeRoles);
        }
      } catch {
        // Best-effort — the fatal path never blocks on a failed sidecar write.
      }
      try {
        loopStore.saveSync(loopCoordinator.getAllLoopStates() ?? new Map());
      } catch {
        // Best-effort — same policy as the disposer below.
      }
      loopCoordinator.dispose();
    },
  });
  const uninstallFatalReporter = fatalReporter.install();

  // Fiber disposer (cordis convention) + stats for callers/tests.
  const disposer = (() => {
    if (teamStopping) return teamShutdown;
    teamStopping = true;
    for (const stop of lspSubscriptions) stop?.();
    for (const stop of teamSubscriptions) stop();
    teamSubscriptions.length = 0;
    teamShutdown = Promise.allSettled([lsp.dispose(), ...[...teamRuntimes.values()].map(async entry => {
      try { await entry.runtime.dispose(); }
      finally { await entry.session.dispose(); }
    })]).then(async results => {
      teamRuntimes.clear();
      if (teamWired) await activeRole.flush();
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "DSH plugin shutdown did not complete");
    });
    void teamShutdown.catch(error => {
      log.warn("dsh plugin shutdown failed", { error: error instanceof Error ? error.message : String(error) });
    });
    stopGraphSessions?.();
    for (const runtime of graphRuntimes.values()) {
      runtime.waiter.close();
      runtime.delivery.close();
      runtime.application.close();
    }
    graphRuntimes.clear();
    // The crash reporter goes first: teardown failures must not be observed as
    // process-fatal events, and no handler may run after the listeners are gone.
    uninstallFatalReporter();
    // Host route + prompt-seam teardown FIRST: unmount the /rolebox routes
    // (fire-and-forget — the disposers are no-ops when the route was never
    // registered), release the system-prompt registry contributions (also
    // no-ops when the seam was never wired), and release the switcher's ctx
    // listeners (its `session/created` restore subscription) before any
    // other cleanup.
    for (const dispose of routeDisposers) {
      try {
        dispose();
      } catch (err) {
        log.debug("role-switch route disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const dispose of promptDisposers) {
      try {
        dispose();
      } catch (err) {
        log.debug("system-prompt disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const dispose of skillDisposers) {
      try {
        dispose();
      } catch (err) {
        log.debug("skill-provider disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    roleSwitcher.dispose();
    // durability: final synchronous write of the active-role sidecar. The
    // holder's per-switch write is async/best-effort and the `session/flush`
    // checkpoint may never fire on an abrupt shutdown, so mirror the loop-store
    // sync save below to guarantee the last selection is on disk. Skipped when
    // the map is empty — there is nothing to persist, and writing an empty
    // sidecar would create (or clobber) a file for a workspace that never
    // selected a role. Best-effort: a failed write is logged and never blocks
    // fiber unload.
    try {
      const activeRoles = activeRole.snapshot();
      if (activeRoles.size > 0) {
        activeRoleStore.saveSync(activeRoles);
      }
    } catch (err) {
      log.debug("active-role state save failed during dispose", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    hookProvider.dispose();
    // Loop teardown: persist the live loop states, then stop the coordinator
    // (clears its sweeper interval + worker termination listeners).
    try {
      loopStore.saveSync(loopCoordinator.getAllLoopStates() ?? new Map());
    } catch (err) {
      log.debug("loop state save failed during dispose", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    loopCoordinator.dispose();
    loopStore.dispose();
    for (const dispose of toolDisposers) {
      try {
        dispose();
      } catch (err) {
        log.debug("tool disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // The retained role-snapshot generation (the reload seam spawns a new
    // one per call, so release whichever generation is current).
    for (const dispose of roleSnapshotDisposers) {
      try {
        dispose();
      } catch (err) {
        log.debug("role-snapshot tool disposer failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Best-effort agent-catalog cleanup (dsh providers are removed via the
    // registrar's unregister → disposer chain).
    registrar
      .list()
      .then((ids) => (ids.length > 0 ? registrar.unregister(ids) : undefined))
      .catch((err) => {
        log.debug("agent unregister failed during dispose", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return teamShutdown;
  }) as DshPluginDisposer;
  disposer.stats = {
    discovered,
    resolved,
    skipped,
    registeredTools,
    registeredAgents,
    resolvedRoles,
    dispatchMode: "dsh",
    loopWired: true,
    webRouteRegistered,
    graphNotifyWired,
    teamWired,
    monitorRouteRegistered,
    logsRouteRegistered,
  };
  disposer.registerRoleSnapshotTools = registerRoleSnapshotTools;
  disposer.activateRole = roleSwitcher.activate.bind(roleSwitcher);
  disposer.getActiveRole = roleSwitcher.getActive.bind(roleSwitcher);
  disposer.getLoopPhases = () => [...loopCoordinator.getAllLoopStates().values()].map(loop => loop.phase);
  disposer.whenDisposed = () => teamShutdown;
  teamReady = true;
  for (const { runtime } of teamRuntimes.values()) runtime.start();
  ctx.plugin?.(workbenchPresetPlugin);
  return disposer;
}

// ── Default export (object plugin shape) ───────────────────────────────────

/**
 * Default export — the object plugin shape (`{ apply(ctx, config) }`,
 * contract §2.2 `Plugin.Object`), which is what the cordis loader consumes
 * from a package's default export. The named exports above (`name`,
 * `inject`, `Config`, `apply`) are also provided for direct import.
 */
export default {
  name,
  inject,
  Config,
  apply,
};

// Type-only re-exports kept out of the plugin metadata: the dsh adapters'
// structural provider type, for consumers wiring a spawn delegate.
export type { DshSubagentProvider };
