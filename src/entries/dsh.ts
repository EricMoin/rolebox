import { createDshGraphWorkerGrantHost } from "../platform/adapters/dsh/execution/graph-worker-host.ts";
import { readDshExecutionEvents } from "../platform/adapters/dsh/execution/graph-observation.ts";
import { openDshGraphRuntime, type DshGraphRuntimeDeps } from "../platform/adapters/dsh/execution/graph-runtime.ts";
import { createDshToolRegistration } from "../platform/adapters/dsh/entry/tool-registration.ts";
import { createDshTeamWiring } from "../platform/adapters/dsh/entry/team-wiring.ts";
import {
  probeAgentDefaultModel,
  probeAttachments,
  probeLlmRoutes,
  probeSkillRegistry,
  probeSystemPrompt,
  probeWebServer,
} from "../platform/adapters/dsh/entry/service-probes.ts";
export { probeAttachments } from "../platform/adapters/dsh/entry/service-probes.ts";
import type { DshAttachmentService } from "../platform/adapters/dsh/index.ts";
export type { DshAttachmentService } from "../platform/adapters/dsh/index.ts";

import { loadDshWorkerExecutorFactory, type DshWorkerExecutorContext } from "../platform/adapters/dsh/execution/worker-executor.ts";
import { createGraphNotificationSender } from "../platform/graph-notifications.ts";
import { dshWorkerTaskToolAllowed, installDshGraphWorkerBoundary, readDshToolCatalog, type DshGraphWorkerRegistry, DSH_GRAPH_WORKER_TOOLS } from "../platform/adapters/dsh/execution/graph-worker.ts";
import { prepareDshGraphWorkerExecutionPrompt, prepareDshGraphWorkerRolePrompt } from "../platform/adapters/dsh/execution/worker-prompt.ts";
import { installDshRoleToolDiscovery } from "../platform/adapters/dsh/tools/role-tool-discovery.ts";
import { createDshFileObservationReporter } from "../platform/adapters/dsh/tools/file-observation.ts";
import { findGraphWorkerRole, workerDelegationToolsForRole } from "../graph/policy/worker-delegation.ts";
import { GraphWait } from "../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../graph/tools/wait.ts";
/**
 * dsh (DeepSeek Harness) cordis plugin entry point — `src/entries/dsh.ts`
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
 * MUST NOT import any host platform SDK.
 *
 * @module
 */

import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { CanonicalToolContext, CanonicalToolDef } from "../platform/types.ts";
import { createOutcomeGraphTools } from "../graph/tools/index.ts";
import { createGraphToolSet } from "../graph/tools/graph-tools.ts";
import { initializeRoleboxRuntime } from "../platform/factory.ts";
import type {
  InitializeRuntimeOptions,
} from "../platform/factory.ts";
import {
  Config,
  inject,
  name,
  resolveDshPluginDirectories,
  type DshPluginConfig,
} from "../platform/adapters/dsh/entry/plugin-config.ts";
export { Config, inject, name } from "../platform/adapters/dsh/entry/plugin-config.ts";
export type { DshPluginConfig } from "../platform/adapters/dsh/entry/plugin-config.ts";
import type {
  DshPluginContext,
  DshPluginDisposer,
} from "../platform/adapters/dsh/entry/plugin-contract.ts";
export type {
  DshPluginContext,
  DshPluginDisposer,
  DshPluginStats,
  DshToolsRegistry,
} from "../platform/adapters/dsh/entry/plugin-contract.ts";
import {
  armDshWebWatchers,
  createRoleboxChangeBus,
  registerDshWebSurfaces,
} from "../platform/adapters/dsh/entry/web-surfaces.ts";
import {
  buildAgentPromptInjector,
  probeAgentPresets,
  probeAgentRegistry,
  scoutLlmOf,
  type DshLlmRuntimeLike,
} from "../platform/adapters/dsh/entry/context-probes.ts";
export { buildAgentPromptInjector } from "../platform/adapters/dsh/entry/context-probes.ts";
import { DshAgentRegistrar } from "../platform/adapters/dsh/roles/agent-registrar.ts";
import type {
  DshProviderRouteProbe,
  DshSpawnContextProvider,
  DshSubagentProvider,
} from "../platform/adapters/dsh/roles/agent-registrar.ts";
import { DshDispatchAdapter } from "../platform/adapters/dsh/execution/dispatch.ts";
import { DshToolFactory } from "../platform/adapters/dsh/tools/tool-factory.ts";
import { DshLspService } from "../platform/adapters/dsh/tools/lsp.ts";
import { DshSessionAdapter } from "../platform/adapters/dsh/session/session.ts";
import { readDshSessionEvents } from "../platform/adapters/dsh/session/session-events.ts";
import { createDshSessionTools } from "../platform/adapters/dsh/session/session-visibility.ts";
import type {
  DshPromptInjector,
  DshSessionEventLike,
  DshSessionStoreLike,
} from "../platform/adapters/dsh/session/session.ts";
import { DshRoleSwitcher, createActiveRoleRef } from "../platform/adapters/dsh/roles/role-switcher.ts";
import { ActiveRoleStore } from "../platform/adapters/dsh/roles/active-role-store.ts";
import {
  dshRoleToolRule,
  installDshBrowseUsePolicy,
  installDshComputerUsePolicy,
  installDshRoleToolGuard,
} from "../platform/adapters/dsh/tools/role-tool-policy.ts";
import { resolveComputerUseGate } from "../loader/computer-use-gate.ts";
import { resolveBrowseUseGate } from "../loader/browse-use-gate.ts";
import { createDshComputerContext } from "../platform/adapters/dsh/context/computer-context.ts";
import { directoryGuidance } from "../platform/adapters/dsh/context/native-file-guidance.ts";
import { createDshBrowseContext } from "../platform/adapters/dsh/context/browse-context.ts";
import { BrowseSessionManager } from "../browse/session.ts";
import { BROWSE_DEFAULT_VIEWPORT } from "../browse/tool-helpers.ts";
import { resolveDshSessionContext, type DshContextOptions } from "../platform/adapters/dsh/context/session-context.ts";
import { DshSystemPromptAdapter, renderDshRoleFunctions } from "../platform/adapters/dsh/context/system-prompt.ts";
import { createDshTurnRuntime } from "../platform/adapters/dsh/hooks/turn-runtime.ts";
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
  globalCopilotConfigPath,
  projectCopilotConfigPath,
  readCopilotFragmentFromJsonFile,
  readCopilotFragmentFromYamlFile,
} from "../copilot/config-sources.ts";
import type { DraftLlm } from "../copilot/draft/suggest.ts";
import { buildCanonicalTools } from "../platform/tool-assembly.ts";
import { disposeTerminalSessions, releaseTerminalOwner } from "../terminal/session-registry.ts";
import { dshCapabilities } from "../platform/capabilities.ts";
import { ProcessFatalReporter } from "../core/process-fatal-reporter.ts";
import { OutcomeHost } from "../graph/host/outcome-host.ts";
import { graphStoreRoot } from "../graph/store/schema.ts";
import { roleboxDataDir } from "../platform/paths.ts";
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
import { roleFunctionsMap } from "../resolver/registry.ts";

// ── apply ──────────────────────────────────────────────────────────────────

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
 *   5. Custom `hooks.custom` modules run through the DSH turn runtime
 *      (`platform/adapters/dsh/hooks/turn-runtime.ts`): role-scoped per-role
 *      registries on `chat.message`, `tool.execute.before/after` and `event`.
 *      The shared HookService / `system.transform` phase stays unsupported on
 *      DSH, and function activation/observation/gates are driven by the DSH
 *      function kernel.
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
  const dirs = resolveDshPluginDirectories(config);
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
  // Probe optional services per call (late-mount aware): a sibling plugin's
  // service may mount after this apply() runs. See `probeWorkspaceRegistry`.
  const currentAgentRegistry = () => probeAgentRegistry(ctx);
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
      } catch (error) {
        log.debug("optional workingDirectory service probe failed", {
          error: error instanceof Error ? error.message : String(error),
        });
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
      const live = "ctx" in agent ? agent : currentAgentRegistry()?.get(agent.session?.id ?? agent.id ?? "");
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
    const agent = currentAgentRegistry()?.get(sessionId);
    if (agent && dshAgentPreset({ agent }) === "standard") {
      const binding = resolveDshSessionContext(contextOptions, agent);
      if (binding.provider) return binding.role?.id ?? null;
    }
    return activeRole.get(sessionId);
  };
  const isGraphWorkerSession = (sessionId?: string): boolean => {
    if (!sessionId || !workerBoundary) return false;
    const agent = currentAgentRegistry()?.get(sessionId) ?? { id: sessionId, session: ctx.sessions.get(sessionId) };
    return workerBoundary.isWorker(agent);
  };
  const effectiveRoleForSession = (sessionId?: string): string | undefined => {
    if (!sessionId) return undefined;
    const agent = currentAgentRegistry()?.get(sessionId) ?? { id: sessionId, session: ctx.sessions.get(sessionId) };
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
  // the agent prompt) has no dsh extension point. Its counterpart here
  // materializes the ACTIVE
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
  // Provider-route safety path: probe the mounted dsh llm service per call and
  // hand the registrar a live route list, so a split definition model whose
  // provider has no registered adapter degrades to a model-only override with
  // a warning on each composition instead of failing the spawn with
  // NO_ADAPTER. Re-probing supports late-mounted llm services; `undefined`
  // means the service is absent and the split is emitted unchanged.
  const providerRoutes: DshProviderRouteProbe = () => {
    const llm = probeLlmRoutes(ctx);
    return llm ? llm.listProviders().map((entry) => entry.id) : undefined;
  };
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
  // Skill-catalog refresh seam. The lazy skill provider registered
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
  const roleboxChanges = createRoleboxChangeBus();
  const webServer = probeWebServer(ctx);
  if (!webServer) {
    log.warn(
      "No webServer service on ctx — web console routes not registered (boot-time registration only; capability not mounted)",
    );
  }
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
  // DSH custom-hook + function-activation runtime. It is role-scoped (a hook
  // declared by role R only runs when R is acting), excludes graph workers,
  // and owns the bus subscriptions disposed with the fiber. Function state is
  // intentionally in-memory: the kernel never binds a persistence store, so no
  // `.rolebox/function-state*` file appears behind the host's back.
  const turnRuntime = createDshTurnRuntime({
    ctx: {
      on: (event, listener, options) => ctx.on(event, listener, options),
    },
    roles: resolvedRoles,
    roleFunctionsMap,
    actingRole,
    isGraphWorker: sessionId => isGraphWorkerSession(sessionId),
    workspace: process.cwd(),
    log,
  });
  await turnRuntime.ready();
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
  promptDisposers.push(installDshMemoryScout(ctx, {
    context: contextOptions,
    recall: memoryRecall,
    // Re-probe per step so a late-mounted llm service is picked up.
    llmProvider: () => scoutLlmOf(probeLlmRoutes(ctx)),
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
        isGraphWorker: context => workerBoundary?.isWorker(context.agent ?? undefined) ?? false,
        computerContext: context => {
          const agent = context.agent ?? context.scope;
          return computerContext(agent && typeof agent === "object" ? agent as DshMemoryAgent
            : { id: context.sessionID ?? context.sessionId });
        },
        filesContext: context => {
          const agent = context.agent ?? context.scope;
          return directoryGuidance(contextOptions, agent && typeof agent === "object" ? agent as DshMemoryAgent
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
        functionsContext: context => {
          const agent = context.agent;
          const sessionId = context.sessionID ?? context.sessionId
            ?? (agent && typeof agent === "object" ? (agent as { id?: string }).id : undefined);
          return sessionId ? turnRuntime.renderFunctionsContext(sessionId) : "";
        },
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
    log.warn(
      "No systemPrompt service on ctx — role prompt injection disabled (boot-time registration only; capability not mounted)",
    );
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
    log.warn(
      "No skills service on ctx — rolebox skill provider disabled (boot-time registration only; capability not mounted)",
    );
  }

  // 4. Compile + register tools (dsh session adapter drives the session tools).
  //
  // graph-notify injection seam. The dsh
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
  // keeps its documented no-op and the graph notification source logs the
  // degraded reminder — never a crash, never gating boot.
  // The optional host grouping (`ctx.get("workspaceRegistry")`) and
  // agent-composition (`ctx.get("agentPresets")`) seams are resolved PER CALL
  // inside `teamRuntime` below, never once here: a sibling plugin's service may
  // mount AFTER this plugin composes (the Workspace registry's `storageDomain`
  // and `sessionPersistence` dependencies resolve asynchronously), and a
  // startup-time probe silently disabled the seam for the whole process
  // lifetime when it missed. Absent (headless/minimal profile) → peers keep
  // whatever placement and process-wide composition the host gave them.
  // Lazy injector: resolves the live-agent registry per delivery so a
  // late-mounted `ctx.agents` service works without re-applying the plugin.
  const promptInjector = buildAgentPromptInjector(() => probeAgentRegistry(ctx));
  const graphNotifyWired = probeAgentRegistry(ctx) !== undefined;
  const sessionDataProbe = (() => {
    try {
      return ctx.get("sessionData") as unknown as { create?: unknown } | undefined;
    } catch {
      return undefined;
    }
  })();
  const sessionAdapter = new DshSessionAdapter(ctx.sessions, {
    ...(promptInjector ? { promptInjector } : {}),
    ...(sessionDataProbe && typeof sessionDataProbe.create === "function"
      ? { sessionData: sessionDataProbe as never }
      : {}),
    onSessionDisposed: listener => {
      const dispose = ctx.on("session/disposed", (...args: unknown[]) => {
        const session = args[0] as { id?: unknown } | undefined;
        if (typeof session?.id === "string") listener(session.id);
      });
      return () => { dispose?.(); };
    },
  });
  // Optional host attachment seam (`ctx.attachments` / `ctx.get('attachments')`)
  // — probed structurally, exactly like ctx.agents / ctx.sandbox, and handed to
  // the factory so a canonical image attachment (a screenshot) is committed to
  // the host store and reaches the model as a real image block instead of a
  // text line. Absent → the factory keeps its text-only output.
  const factory = new DshToolFactory({
    // Resolved per execute: the attachment store may mount after plugin boot.
    attachmentsProvider: () => probeAttachments(ctx),
    // Resolved per execute: hashline reads/writes report real file activity
    // through the canonical `observeFile` port, which this bridge turns into a
    // host `fs/observed` event with the host's own target/version and actor.
    fileObservationProvider: () => createDshFileObservationReporter(ctx),
    memoryContext: (exec, name) => memoryContext.forTool(exec.agent ?? {}, name),
  });

  // ── dsh loop dispatch path ───────────────────────────────────────────────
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
    parentResolver: (sid) => currentAgentRegistry()?.get(sid),
    composeRequest: (agent, request) => registrar.composeSpawnRequest(agent, request),
    directory: process.cwd(),
  });

  // ── The outcome run path's host layer ────────────────────────────────────
  //
  // A declared graph is dispatched by the host capability layer
  // (`src/graph/host/outcome-host.ts`), not through a separate dispatch engine:
  //   - `DshOutcomeDelivery` starts one dsh subagent run per attempt and
  //     observes its terminal result (the attempt's credential travels in that
  //     worker's prompt — the one channel it belongs to);
  //   - the `OutcomeHost` holds the credential vault, the durable execution
  //     index, the invocation identity and the completion bridge that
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
  const sessionUsesDiscoveryPreset = (sessionId: string | undefined): boolean => {
    const presets = probeAgentPresets(ctx);
    if (!presets) return false;
    const session = sessionId === undefined ? undefined : ctx.sessions.get(sessionId);
    const recorded = session && presets.presetForSession?.(session);
    return isDshDiscoveryPreset(recorded);
  };
  const workerTaskToolName = (sessionId: string | undefined, workerRoleId: string): string[] => {
    const parent = sessionId === undefined ? undefined : currentAgentRegistry()?.get(sessionId);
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
  };
  const graphRuntimeDeps = (): DshGraphRuntimeDeps => ({
    resolvedRoles,
    publishedToolNames,
    canonicalToolNames,
    registrar,
    hasSystemPrompt: Boolean(systemPromptRegistry),
    memoryContext,
    computerContext,
    browseContext,
    get workerBoundary() { return workerBoundary; },
    sessionAdapter,
    subscribeExecutionEvents: (id, listener) => ctx.on("session/event", (...args: unknown[]) => {
      const session = args[0] as { id: string; events?: readonly DshSessionEventLike[];
        snapshotEvents?(): readonly DshSessionEventLike[] };
      const event = args[1] as { type: string };
      if (session.id === id && event.type === "turn/end") listener(readDshSessionEvents(session));
    }) ?? (() => { }),
    readExecutionEvents: (id) => readDshExecutionEvents(ctx.sessions, sessionPersistence, id),
    subagents: ctx.subagents,
    parentResolver: (sessionId) => currentAgentRegistry()?.get(sessionId),
    sessionUsesDiscoveryPreset,
    isGraphWorkerSession,
    workerTaskToolName,
    effectiveGraphAgent: (sessionID) => effectiveRoleForSession(sessionID) ?? "",
    notifyRoleboxChanged: (reason) => roleboxChanges.notify(reason),
    log,
  });
  const graphRuntimes = new Map<string, ReturnType<typeof openDshGraphRuntime>>();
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
    agentOf: id => currentAgentRegistry()?.get(id),
    canonicalName: name => canonicalToolNames.get(name) ?? name,
    roleOf: agent => {
      const { requestedRoleId, role } = resolveDshSessionContext(contextOptions, agent);
      return { id: requestedRoleId ?? undefined, preload: roleToolPreload(role?.config, publishedToolNames, dshAgentPreset({ agent })) };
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
  try {
    sessionPersistence = ctx.get("sessionPersistence");
  } catch (error) {
    log.warn("optional sessionPersistence service probe failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const teamWiring = createDshTeamWiring({
    ctx,
    log,
    registrar,
    resolvedRoles,
    activeRole,
    activeRoleStore,
    actingRole,
    refreshSkillCatalog,
    contextOptions,
    workerBoundary,
    currentAgentRegistry,
    rolePromptWired,
    sessionPersistence,
  });
  let teamShutdown = Promise.resolve();
  function graphRuntime(directory: string) {
    if (!isAbsolute(directory)) throw new Error("Graph tools require an absolute session workspace");
    const workspace = realpathSync(directory);
    let runtime = graphRuntimes.get(workspace);
    if (!runtime) {
      runtime = openDshGraphRuntime(graphRuntimeDeps(), workspace);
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
      workerBoundary.prepare(currentAgentRegistry()?.get(session.id));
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
  // Both watchers only feed the web console SSE channel; when the optional
  // webServer is absent (headless profile) they are not armed at all.
  armDshWebWatchers({
    webServer,
    changes: roleboxChanges,
    disposers: routeDisposers,
  });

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
      roleboxChanges.notify("loop");
    },
  });
  const loopTools = createLoopTools(loopCoordinator, sessionAdapter, { resolveAgent: context => actingRole(context.sessionID ?? "") ?? undefined });

  // Tool registration (namespace/family filters, collision planning, the
  // reloadable role-snapshot generation) is owned by `entry/tool-registration.ts`.
  const toolRegistration = createDshToolRegistration({
    tools: ctx.tools,
    log,
    enabledNamespaces: config.enabledNamespaces,
    computerUseEnabled,
    browseUseEnabled,
    canonicalToolNames,
    publishedToolNames,
    factory,
    getEffectiveAgent: (sessionID) => {
      if (!sessionID) return undefined;
      const agent = currentAgentRegistry()?.get(sessionID) ?? { id: sessionID, session: ctx.sessions.get(sessionID) };
      return resolveDshSessionContext(contextOptions, agent).requestedRoleId ?? undefined;
    },
  });
  const registerRoleSnapshotTools = toolRegistration.registerRoleSnapshotTools;

  // Optional host webServer seam — register the composed `/rolebox` prefix
  // route (role-switch + monitor + copilot draft) and the separate
  // `/rolebox/logs` prefix route; a registration failure logs a warning and
  // degrades (the plugin keeps running without that surface).
  const webRegistration = registerDshWebSurfaces({
    ctx,
    webServer,
    config,
    dirs,
    log,
    resolvedRoles,
    roleFunctionsMap,
    registrar,
    registerRoleSnapshotTools,
    refreshSkillCatalog,
    roleSwitcher,
    actingRole,
    sessionAdapter,
    projectCopilotFragment,
    globalCopilotFragment,
    loopCoordinator,
    changes: roleboxChanges,
    disposers: routeDisposers,
  });
  webRouteRegistered = webRegistration.webRouteRegistered;
  monitorRouteRegistered = webRegistration.monitorRouteRegistered;
  logsRouteRegistered = webRegistration.logsRouteRegistered;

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
  const releasing = new Set<Promise<unknown>>();
  function releaseTools(id: string) {
    if (!id) return;
    const pending = Promise.allSettled([browseManager?.close(id), releaseTerminalOwner(id)]);
    releasing.add(pending);
    void pending.then(() => releasing.delete(pending));
    return pending;
  }
  const sessionSubscriptions = [
    ctx.on("subagent/end", (...args) => releaseTools((args[0] as { id: string }).id)),
    ctx.on("session/disposed", (...args) => {
      const session = args[0] as { id: string };
      void lsp.releaseSession(session.id);
      return releaseTools(session.id);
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
      teamTools: teamWiring.tools,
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
  ];
  let registeredTools = 0;
  registeredTools += toolRegistration.registerBootTools(compiled);
  // Initial generation: the same snapshot tools, registered through the reload
  // seam so a later re-registration replaces them cleanly.
  registeredTools += registerRoleSnapshotTools(resolvedRoles);

  // 5. Host hooks: the DSH turn runtime (constructed above) owns the
  // role-scoped custom-hook registries and the function kernel. The shared
  // HookService and `system.transform` remain unsupported on this host; see
  // `skills/rolebox-config/references/runtime.md` for the mapping.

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
    filteredTools: [...toolRegistration.filteredTools].sort(),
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
    if (teamWiring.isStopping()) return teamShutdown;
    teamWiring.markStopping();
    for (const stop of sessionSubscriptions) stop?.();
    teamWiring.stopSubscriptions();
    // Detach the hook/function bus listeners synchronously (existing entry
    // tests assert the listener maps are empty immediately after dispose),
    // then drain turn-end work and run each hook's onDispose in the chain.
    const turnRuntimeShutdown = turnRuntime.dispose();
    teamShutdown = Promise.allSettled([
      turnRuntimeShutdown, lsp.dispose(), ...releasing, browseManager?.dispose(),
      disposeTerminalSessions(), ...teamWiring.disposeRuntimes(),
    ]).then(async results => {
      teamWiring.clearRuntimes();
      if (teamWiring.wired) await activeRole.flush();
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
    toolRegistration.disposeBootTools();
    // The retained role-snapshot generation (the reload seam spawns a new
    // one per call, so release whichever generation is current).
    toolRegistration.disposeRoleSnapshotTools();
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
    teamWired: teamWiring.wired,
    monitorRouteRegistered,
    logsRouteRegistered,
  };
  disposer.registerRoleSnapshotTools = registerRoleSnapshotTools;
  disposer.activateRole = roleSwitcher.activate.bind(roleSwitcher);
  disposer.getActiveRole = roleSwitcher.getActive.bind(roleSwitcher);
  disposer.getLoopPhases = () => [...loopCoordinator.getAllLoopStates().values()].map(loop => loop.phase);
  disposer.getLoopStates = () => [...loopCoordinator.getAllLoopStates().values()];
  disposer.getTeamSnapshots = () => teamWiring.observe();
  disposer.teamPendingWork = () => teamWiring.pendingWork();
  disposer.getHookObservations = () => turnRuntime.getHookObservations();
  disposer.getFunctionObservations = sessionIds => turnRuntime.getFunctionObservations(sessionIds);
  disposer.whenTurnRuntimeSettled = () => turnRuntime.whenSettled();
  disposer.whenDisposed = () => teamShutdown;
  teamWiring.markReady();
  ctx.plugin?.(workbenchPresetPlugin, {
    read: publishedToolNames.get("hashline_read"),
    edit: publishedToolNames.get("hashline_edit"),
  });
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
