import { registerPiGraphWorker } from "../platform/adapters/pi/execution/graph-worker.ts";
import { createPiOwnedSessionScope } from "../platform/adapters/pi/execution/graph-session-scope.ts";
import { createPiGraphNotificationSender } from "../platform/adapters/pi/execution/graph-notifications.ts";
import { createPiHostState } from "../platform/adapters/pi/host-state.ts";
import { resolvePiChildModel } from "../platform/adapters/pi/child-model.ts";
import { buildGraphWorkerRolePrompt, findGraphWorkerRole } from "../prompt/graph-worker.ts";
import { buildPublicAgentsBlock } from "../prompt/builder.ts";
import { openGraphWorkerChannel } from "../graph/application/worker-channel.ts";
import { piWorkerToolConfig, piWorkerToolAllowed, type PiWorkerToolConfig } from "../platform/adapters/pi/tools/worker-tools.ts";
import type { CanonicalToolDef } from "../platform/types.ts";
import { interceptToolBefore } from "../platform/adapters/pi/tools/tool-interceptor.ts";
import { wirePiRoleToolCallPolicy } from "../platform/adapters/pi/tools/role-tool-policy.ts";
import { createPiTeamWiring, type PiTeamWiring } from "../platform/adapters/pi/team-wiring.ts";
import { GRAPH_TOOL_NAMES, inheritedWorkerTaskTools } from "../graph/domain/worker-tools.ts";
import { workerDelegationToolsForRole } from "../graph/policy/worker-delegation.ts";
import { bindRoleVisibility } from "../platform/role-visibility.ts";
/**
 * Pi Extension Entry Point — `src/pi-extension.ts`
 *
 * This file is the entry point for Pi's extension system. Pi loads it as a
 * TypeScript module (via jiti) and calls the default export with its
 * ExtensionAPI object.
 *
 * It initializes rolebox on the Pi platform by: discovering roles, resolving
 * them, creating platform adapters, syncing agents in-memory, wiring events,
 * injecting agent context, surfacing skill resources, and wiring dispatch
 * and loop tools for multi-round iteration and background task execution.
 *
 * @module
 */

import { dirname, join } from "node:path";
import { PiLightweightServiceStack } from "../platform/adapters/pi/service-stack.ts";
import { PiEventBridge } from "../platform/adapters/pi/hooks/event-bridge.ts";
import type { PiEventType } from "../platform/adapters/pi/hooks/event-bridge.ts";
import { PiAgentRegistrar } from "../platform/adapters/pi/roles/agent-registrar.ts";
import { createPiHookPipeline } from "../platform/adapters/pi/hooks/hook-pipeline.ts";
import { wirePiToolAfter } from "../platform/adapters/pi/hooks/tool-after.ts";
import {
  runPiMemoryTransform,
  runPiSystemTransform
} from "../platform/adapters/pi/hooks/system-transform.ts";
import { createPiMemoryRuntime } from "../platform/adapters/pi/memory/memory-runtime.ts";
import { wirePiMemoryEvents } from "../platform/adapters/pi/memory/wiring.ts";
import { wirePiChatActivation } from "../platform/adapters/pi/hooks/chat-activation.ts";
import {
  isPiChildProcess,
  isPiTeamMemberProcess,
  resolveChildDispatchStoreDir,
  resolvePiTeamWorkspace,
} from "../platform/adapters/pi/execution/child-mode.ts";
import { wireRoleSwitcher } from "../platform/adapters/pi/roles/role-switcher.ts";
import { wirePiHeader } from "../platform/adapters/pi/header.ts";
import { createActiveAgentRef } from "../platform/adapters/pi/roles/active-agent.ts";
import type { ToolInterceptorHooks } from "../platform/adapters/pi/tools/tool-interceptor.ts";
import { createComputerTools } from "../computer/index.ts";
import { createBrowseTools } from "../browse/tools.ts";
import { disposeTerminalSessions } from "../terminal/session-registry.ts";
import { resolveComputerUseGate } from "../loader/computer-use-gate.ts";
import { resolveBrowseUseGate } from "../loader/browse-use-gate.ts";
import { piCapabilities } from "../platform/capabilities.ts";
import { applyProjectConfig, loadProjectConfig } from "../project-config.ts";
import { createSubLogger, formatError } from "../logger.ts";
import type {
  ResolvedRole,
  ResolvedSkill,
  ResolvedSubAgent,
} from "../types.ts";
import type { NotificationManager } from "../notifications/manager.ts";
import { createNotificationManager } from "../notifications/setup.ts";
import {
  extensionContext,
  extensionEventAgent,
  extensionEventSessionId,
  extensionField,
  extensionSessionId,
  extensionString,
  isExtensionRecord,
  type PiExtensionApi,
  type PiExtensionContext,
} from "../platform/adapters/pi/extension-api.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import { PiProcessSessionAdapter } from "../platform/adapters/pi/session/process-session.ts";
import { PiNotificationSessionClient } from "../platform/adapters/pi/session/notification-session.ts";
import { createPiInteractiveSessionTracker } from "../platform/adapters/pi/session/interactive-session.ts";
import { DispatchAdapter } from "../loop/dispatch-adapter.ts";
import { LoopCoordinator } from "../loop/coordinator.ts";
import { LoopStore } from "../loop/loop-store.ts";
import { createLoopTools } from "../loop/loop-tools.ts";
import { createTaskTools } from "../dispatch/query/task-tools.ts";
import { createFunctionGraphTool } from "../function/function-graph.ts";
import { createSkillComposeTool } from "../asset/skill-compose.ts";
import { createLoadRoleSkillTool } from "../asset/skill-tool.ts";
import { createContextAssembleTool } from "../dispatch/query/context-assemble.ts";
import {
  createDispatchManager,
  buildSubagentLineage,
} from "../dispatch/factory.ts";
import {
  loadNotifyDedup,
  persistNotifyDedupSync,
} from "../platform/adapters/pi/session/sidecar-persister.ts";
import { resolveRoleboxDirectories, initializeRoleboxRuntime } from "../platform/factory.ts";
import { roleFunctionsMap } from "../resolver/registry.ts";
import {
  OutcomeHost,
  WORKER_GRANTED_GRAPH_TOOLS
} from "../graph/host/outcome-host.ts";
import { graphStoreRoot } from "../graph/store/schema.ts";
import { roleboxDataDir } from "../platform/paths.ts";
import { PiOutcomeDelivery } from "../platform/adapters/pi/execution/outcome-dispatch.ts";
import { GraphApplication } from "../graph/application/graph-application.ts";
import { GraphWait } from "../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../graph/tools/wait.ts";
import {
  COMPLETION_POLICY_AUTHORIZATION_ENV,
  describeCompletionPolicyIssue,
} from "../graph/policy/declarations.ts";
import {
  createAllLspTools,
  LspClientManager,
  LspDocumentManager,
} from "../lsp/index.ts";

// ── Shared state maps ─────────────────────────────────────────────────────
//
// Pi imports the resolver registry's shared role→functions map (a live
// binding) instead of creating a local map, so bootstrap, hook deps, tool
// assembly (signal artifact capture) and other platform entries all observe
// the same table.

// ── Pi subagent tool allowlist ────────────────────────────────────────────
//
// Deterministic toolset for spawned subagent children. Pi built-ins first,
// then the rolebox gate tools a subagent needs for role/skill resolution,
// memory, LSP, sessions, graph orchestration, and dispatch queries. Spawned
// children get EXACTLY this list — never the full host toolset — so child
// behavior is deterministic regardless of which role/agent spawned it.
// The skill-loading tool is `load_role_skill` (Pi-only; opencode has its own
// native skill tool), NOT `skill`.

export const PI_SUBAGENT_TOOLS: string[] = [
  // pi built-ins
  "read", "bash", "write", "edit", "grep", "find", "ls",
  // rolebox gate tools
  "load_role_skill", "load_reference", "skill_compose", "reference_search",
  "asset_search", "asset_inspect", "asset_validate",
  "hashline_read", "hashline_edit",
  "memory_recall", "memory_list", "memory_read", "memory_write", "memory_update",
  "lsp_diagnostics", "lsp_hover", "lsp_find_references",
  "lsp_goto_definition", "lsp_servers",
  "session_read", "session_list", "session_info",
  "context_assemble",
  "signal",
  // THE WORKER HALF OF THE OUTCOME RUN PATH'S TOOL FACE (A21 / plan §3.3).
  // A spawned child is a WORKER: it settles its own attempt's outcome through
  // graph_submit_outcome by default. A role that owns direct private subagents
  // additionally receives downward delegation tools through its spawned worker
  // config (`ROLEBOX_GRAPH_WORKER_TOOLS`), and the host channel serves each
  // delegation name only when the host grant authorizes it; graph_audit and
  // un-granted graph tools stay refused. The baseline list is the SAME grant
  // the host's own tool boundary enforces (src/graph/host/outcome-host.ts), so
  // the face a child is handed and the face its calls are judged by cannot
  // drift. The legacy construction/execution entries are retired and are NOT
  // granted.
  ...WORKER_GRANTED_GRAPH_TOOLS,
  "task_search", "task_budget", "task_graph",
];

// Pi publishes every graph tool under its canonical name (no collision alias).
// The worker role-Prompt and delegation policy resolve published names through
// this map, matching DSH's host-published-name contract.
export const PI_PUBLISHED_GRAPH_TOOLS: ReadonlyMap<string, string> =
  new Map(GRAPH_TOOL_NAMES.map((name) => [name, name]));

// ── Module-level logger ───────────────────────────────────────────────────
//
// Shared by the default export (extension entry point) and the exported
// notification wiring helper below.

const log = createSubLogger("pi-extension");

// ── Notification manager exposure ─────────────────────────────────────────
//
// The Pi-side NotificationManager (constructed by wirePiNotifications) is
// stored here and exposed via getPiNotificationManager() so a later
// hook-pipeline subtask can consume the same instance (handleToolBefore /
// handleChatMessage / dispatch completion hooks feed it).

let piNotificationManager: NotificationManager | undefined;

/**
 * Get the currently wired Pi NotificationManager instance, if any.
 * Returns `undefined` before `wirePiNotifications()` has run.
 */
export function getPiNotificationManager(): NotificationManager | undefined {
  return piNotificationManager;
}

/** Forget a wired manager after disposal so reloads never see a dead instance. */
export function releasePiNotificationManager(manager?: NotificationManager): void {
  if (piNotificationManager === undefined) return;
  if (manager === undefined || piNotificationManager === manager) {
    piNotificationManager = undefined;
  }
}

// ── Canonical event property helpers ──────────────────────────────────────
//
// Shared by the PiEventBridge → DispatchManager wiring (in the default
// export) and the PiEventBridge → NotificationManager wiring below.

/** Extract session ID from canonical event properties with fallback chain. */
export function extractSessionId(
  props: Record<string, unknown>,
): string | undefined {
  if (typeof props.sessionID === "string") return props.sessionID;
  if (typeof props.sessionId === "string") return props.sessionId;
  const info = props.info as Record<string, unknown> | undefined;
  if (typeof info?.sessionID === "string") return info.sessionID;
  if (typeof info?.sessionId === "string") return info.sessionId;
  if (typeof info?.id === "string") return info.id;
  return undefined;
}

/**
 * Extract the acting role/agent id from canonical event properties.
 * Used to select the per-role notification config for a session.
 */
export function extractEventAgent(
  props: Record<string, unknown>,
): string | undefined {
  if (typeof props.agent === "string") return props.agent;
  if (typeof props.agentID === "string") return props.agentID;
  if (typeof props.agentId === "string") return props.agentId;
  const info = props.info as Record<string, unknown> | undefined;
  if (typeof info?.agent === "string") return info.agent;
  return undefined;
}

/**
 * Build the Pi outcome host's inherited-task-tool resolver.
 *
 * The host invokes `workerTaskToolsOf(invocation, workerAgent)` with the
 * compiled graph node's worker agent id. That explicit worker role owns the
 * inherited tool grant; the declaring invocation's agent/session role must not
 * substitute for it, or a worker could inherit the declarer's tool rules
 * instead of its own.
 */
export function createPiWorkerTaskToolsResolver(
  resolvedRoles: readonly ResolvedRole[],
  hostToolNames: () => readonly string[],
): (
  invocation: { readonly sessionId?: string; readonly agent?: string },
  workerAgent: string,
) => readonly string[] {
  return (_invocation, workerAgent) =>
    inheritedWorkerTaskTools(
      hostToolNames(),
      findGraphWorkerRole(resolvedRoles, workerAgent)?.config.tools,
    );
}

// ── PiEventBridge → NotificationManager wiring ────────────────────────────
//
// Construct the shared NotificationManager and subscribe it to the canonical
// bridge lifecycle events, mirroring the opencode NotificationService
// (src/core/services/notification-service.ts):
//
//   session.idle      → manager.scheduleIdle(sid, agent)
//   session.error     → manager.handleSessionError(sid, agent)
//   session.deleted   → manager.handleSessionDeleted(sid)
//   message.updated   → manager.handleMessageUpdated(sid, agent)
//
// Global config honors ROLEBOX_NOTIFICATIONS_CONFIG (path to a YAML
// notification config file) and ROLEBOX_NOTIFICATIONS_ENABLED (disable
// switch). Per-role configs come from each resolved role's
// `config.notifications` block.

export interface PiNotificationWireOptions {
  eventBridge: PiEventBridge;
  resolvedRoles: ResolvedRole[];
  client: ISessionClient;
  dir: string;
}

export interface PiNotificationWireResult {
  /** The wired NotificationManager instance. */
  manager: NotificationManager;
  /**
   * Remove all bridge subscriptions owned by this wiring. Does NOT dispose
   * the manager — call `manager.dispose()` separately (the extension
   * shutdown handler does both).
   */
  unsubscribe: () => void;
}

export function wirePiNotifications(
  options: PiNotificationWireOptions,
): PiNotificationWireResult {
  const { eventBridge, resolvedRoles, client, dir } = options;
  const manager = createNotificationManager({ resolvedRoles, client, dir });
  piNotificationManager = manager;

  const unsubs: Array<() => void> = [
    eventBridge.onType("session.idle", (event) => {
      try {
        const sid = extractSessionId(event.properties);
        if (sid) manager.scheduleIdle(sid, extractEventAgent(event.properties));
      } catch (err) {
        log.debug("notif:session.idle handler error", {
          error: formatError(err),
        });
      }
    }),
    eventBridge.onType("session.error", (event) => {
      try {
        const sid = extractSessionId(event.properties);
        if (sid) {
          manager.handleSessionError(sid, extractEventAgent(event.properties));
        }
      } catch (err) {
        log.debug("notif:session.error handler error", {
          error: formatError(err),
        });
      }
    }),
    eventBridge.onType("session.deleted", (event) => {
      try {
        const sid = extractSessionId(event.properties);
        if (sid) manager.handleSessionDeleted(sid);
      } catch (err) {
        log.debug("notif:session.deleted handler error", {
          error: formatError(err),
        });
      }
    }),
    eventBridge.onType("message.updated", (event) => {
      try {
        const sid = extractSessionId(event.properties);
        if (sid) {
          manager.handleMessageUpdated(sid, extractEventAgent(event.properties));
        }
      } catch (err) {
        log.debug("notif:message.updated handler error", {
          error: formatError(err),
        });
      }
    }),
  ];

  return {
    manager,
    unsubscribe: () => {
      for (const unsub of unsubs) {
        try {
          unsub();
        } catch {
          // best effort — never throw during teardown
        }
      }
    },
  };
}

// ── PiEventBridge → session.status synthesis wiring ──────────────────────────
//
// Pi emits no native session "busy/idle" status event, so we synthesize
// canonical session.status events from the lifecycle signals that do exist:
//
//   pi.on("agent_start")   → session.status busy  (a turn is starting)
//   pi.on("agent_settled") → session.status idle  (the turn is terminal)
//   adapter turn_end       → session.status idle  (see process-session.ts
//                            _completeTurn — additive to its session.idle)
//
// The sessionID is resolved from the raw event via extractSessionId()'s
// fallback chain (sessionID / sessionId / info.sessionID / info.sessionId /
// info.id). This wiring ONLY synthesizes — it does NOT route the synthesized
// events to dispatchManager. Routing is owned by the PiHookPipeline (subtask
// S6): its single `eventBridge.on()` subscription feeds every canonical event
// into handleEvent, whose session.status case calls
// dispatchManager.handleSessionStatus. Removing the old bridge subscription
// here is what prevents the completion pipeline's progress-heartbeat path
// (completion-evaluator.ts handleSessionStatus) from being double-handled.

export interface PiStatusWireOptions {
  pi: PiExtensionApi;
  eventBridge: PiEventBridge;
  /** Retained for signature compatibility — the pipeline owns routing now. */
  dispatchManager: {
    handleSessionStatus(sessionId: string, statusType: string): Promise<void> | void;
  };
  /** Optional host-context observer invoked before event synthesis. */
  observeContext?: (event: unknown, ctx: unknown) => void;
}

export interface PiStatusWireResult {
  /**
   * Remove the bridge subscription owned by this wiring. With the S6
   * pipeline architecture this is a no-op (there is no subscription to
   * remove); the pi.on handlers have no Pi-side unsubscribe API and the
   * synthesis events they emit become inert once the pipeline's bridge
   * subscription is torn down.
   */
  unsubscribe: () => void;
}

export function wirePiSessionStatusEvents(
  options: PiStatusWireOptions,
): PiStatusWireResult {
  const { pi, eventBridge } = options;

  if (typeof pi.on === "function") {
    // pi.on("agent_start") → session.status busy. A turn is starting:
    // the session is actively working (model call, tool execution).
    const resolveStatusSessionId = (
      canonical: { properties: Record<string, unknown> },
      ctx: unknown,
    ): string | undefined =>
      extractSessionId(canonical.properties) ??
      extensionSessionId(ctx) ??
      extensionSessionId(pi.ctx);

    const onAgentStart = async (event: unknown, ctx: unknown): Promise<void> => {
      try {
        options.observeContext?.(event, ctx);
        const canonical = eventBridge.normalize(event);
        const sessionID = resolveStatusSessionId(canonical, ctx);
        if (!sessionID) return;
        await eventBridge.emit({
          type: "session.status",
          rawType: canonical.rawType,
          properties: { ...canonical.properties, sessionID, status: "busy" },
        });
      } catch (err) {
        log.debug("agent_start status handler error", {
          error: formatError(err),
        });
      }
    };
    pi.on("agent_start" satisfies PiEventType, onAgentStart);

    // pi.on("agent_settled") → session.status idle. Fires after the agent
    // finishes with no retry/compaction pending — the turn is terminal.
    const onAgentSettled = async (event: unknown, ctx: unknown): Promise<void> => {
      try {
        options.observeContext?.(event, ctx);
        const canonical = eventBridge.normalize(event);
        const sessionID = resolveStatusSessionId(canonical, ctx);
        if (!sessionID) return;
        await eventBridge.emit({
          type: "session.status",
          rawType: canonical.rawType,
          properties: { ...canonical.properties, sessionID, status: "idle" },
        });
      } catch (err) {
        log.debug("agent_settled status handler error", {
          error: formatError(err),
        });
      }
    };
    pi.on("agent_settled" satisfies PiEventType, onAgentSettled);
  }

  return {
    unsubscribe: () => {
      // No bridge subscription to remove — synthesis only. Kept as a no-op
      // so the shutdown path (bridgeUnsubscribers) stays uniform.
    },
  };
}

// ── Pi Extension entry point ──────────────────────────────────────────────

type RawPiEventHandler = (event: unknown, ctx: unknown) => Promise<void>;

/**
 * Subscribe a dynamic (union-typed) event name through the host's literal
 * overloads, so the compiler checks every subscribed vocabulary member.
 */
function subscribePiEvent(pi: PiExtensionApi, event: PiEventType, handler: RawPiEventHandler): void {
  switch (event) {
    case "session_start": pi.on("session_start", handler); break;
    case "session_shutdown": pi.on("session_shutdown", handler); break;
    case "agent_start": pi.on("agent_start", handler); break;
    case "agent_end": pi.on("agent_end", handler); break;
    case "tool_call": pi.on("tool_call", handler); break;
    case "tool_result": pi.on("tool_result", handler); break;
    case "message_start": pi.on("message_start", handler); break;
    case "message_update": pi.on("message_update", handler); break;
    case "message_end": pi.on("message_end", handler); break;
    default: break;
  }
}


/**
 * Pi Extension entry point.
 *
 * Called by Pi's extension loader with the ExtensionAPI object. Performs
 * one-time initialization at load time: discovers the rolebox directory,
 * resolves all roles into their final compiled form, creates platform
 * adapters, wires Pi events into the canonical event system, injects
 * agent system prompts, and surfaces skill resources.
 *
 * @param pi - Pi ExtensionAPI instance (loosely typed since it is an
 *             optional peer dependency).
 */
export default async function(pi: PiExtensionApi): Promise<void> {
  if (registerPiGraphWorker(pi)) return;
  try {
    const isChildProcess = isPiChildProcess();
    const isTeamMemberProcess = isPiTeamMemberProcess();
    // ── Host-state capture (real Pi has no pi.ctx / pi.sessionDir) ───────
    const hostState = createPiHostState(pi);
    let refreshRegisteredAgentConfigs = (): void => {};
    let onSessionStartHandler: (event: unknown, ctx: unknown) => void = () => {};
    const captureHostState = (
      event: unknown,
      ctx: unknown,
      forceRefresh = false,
    ): void => {
      const previousModel = hostState.model();
      const previousRegistry = hostState.modelRegistry();
      const hadContext = hostState.context() !== undefined;
      hostState.captureEvent(event, ctx);
      const modelChanged =
        hostState.model() !== previousModel ||
        hostState.modelRegistry() !== previousRegistry;
      if (
        forceRefresh ||
        (!hadContext && hostState.context() !== undefined) ||
        modelChanged
      ) {
        refreshRegisteredAgentConfigs();
      }
    };
    if (typeof pi.on === "function") {
      pi.on("session_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          captureHostState(event, ctx, true);
          onSessionStartHandler(event, ctx);
        } catch (err) {
          log.debug("session_start host-state handler error", { error: formatError(err) });
        }
      });
      pi.on("model_select" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          captureHostState(event, ctx, true);
        } catch (err) {
          log.debug("model_select host-state handler error", { error: formatError(err) });
        }
      });
    }
    // ── 1. Resolve directories (delegates to R5's PlatformPaths) ─────────

    const dirs = resolveRoleboxDirectories({
      platformId: "pi",
    });

    log.info("Pi extension starting", {
      roleboxDir: dirs.roleboxDir,
      globalSkillsDir: dirs.globalSkillsDir,
      configDir: dirs.configDir,
    });

    // ── 2. Role discovery & resolution (shared with index.ts) ───────────
    //
    // The registrar is created before bootstrap so syncAllAgents can run
    // inside initializeRoleboxRuntime() as soon as roles are resolved.

    const registrar = new PiAgentRegistrar();
    const projectConfig = loadProjectConfig(process.cwd());
    let configuredDefaultRole: string | undefined;

    const { resolvedRoles, discovered, resolved, skipped } =
      await initializeRoleboxRuntime({
        directories: dirs,
        roleFunctionsMap,
        registrar,
        beforeSync: (roles) => {
          const requested = projectConfig?.defaultRole;
          if (requested === undefined) return;
          if (requested.trim().length === 0) {
            log.warn("Project config defaultRole is empty — ignoring");
            return;
          }
          if (!roles.some((role) => role.id === requested)) {
            log.warn("Project config defaultRole is not a registered role — ignoring", {
              defaultRole: requested,
            });
            return;
          }
          // Promote the target to primary and demote other primary or
          // undefined-mode roles to `all` before syncAllAgents registers the
          // resolved definitions.
          applyProjectConfig(roles, { defaultRole: requested });
          configuredDefaultRole = requested;
        },
      });

    log.info("Roles resolved", { discovered, resolved, skipped });
    if (configuredDefaultRole !== undefined) {
      log.info("Project default role configured", { defaultRole: configuredDefaultRole });
    }

    if (resolved === 0) {
      if (discovered > 0) {
        log.warn("All discovered roles failed to resolve — check role.yaml files");
      } else {
        log.info("No roles found — Pi extension has nothing to register");
      }
      return;
    }

    log.info("Agent registry synced");

    // ── 2b. Skill path registration (roles + subagents) ──────────────────
    //
    // Surface every resolved skill directory to Pi's resource discovery
    // so the `resources_discover` handler below can report it. Both
    // role-local skills (`{roleDir}/skills/...`) and global skills
    // (`{globalSkillsDir}/...`) are registered, keyed by the owning agent
    // id (role id, and recursively each subagent id). Each agent keeps a
    // SET of skill directories, so a role with multiple distinct skills
    // surfaces every directory; getSkillPaths() returns their unique union
    // (de-duplication is by path value across all agents).

    // Pi treats two skill directories that expose the same skill name as a
    // collision and skips that name. Assign each skill name to its first
    // occurrence in role/subagent traversal order so every role's directory
    // list still covers unique skills without re-emitting duplicate names.
    let skillPathRegistrations = 0;
    const registeredSkillNames = new Set<string>();
    const registerAgentSkillPaths = (
      agentId: string,
      skills: ResolvedSkill[],
    ): void => {
      for (const skill of skills) {
        if (registeredSkillNames.has(skill.name)) continue;
        registeredSkillNames.add(skill.name);
        registrar.registerSkillPath(agentId, dirname(skill.filePath));
        skillPathRegistrations++;
      }
    };
    const registerSubagentSkillPaths = (
      subagents: ResolvedSubAgent[],
    ): void => {
      for (const sub of subagents) {
        registerAgentSkillPaths(sub.id, sub.skills);
        registerSubagentSkillPaths(sub.subagents);
      }
    };
    for (const role of resolvedRoles) {
      registerAgentSkillPaths(role.id, role.skills);
      registerSubagentSkillPaths(role.subagents);
    }

    log.info("Skill paths registered", { skillPathRegistrations });

    // ── 3. Create platform adapters ─────────────────────────────────────

    const eventBridge = new PiEventBridge();
    // Dynamic session directory: real Pi 1.10 exposes it through the handler
    // context's sessionManager.getSessionDir(); the legacy pi.ctx.sessionDir /
    // pi.sessionDir fallbacks keep older hosts and mocks working.
    const piSessionDir = (): string | undefined => hostState.sessionDir();
    const capabilities = piCapabilities();

    // ── Active-agent ref (Pi "current agent" bridge) ──────────────────────
    //
    // Pi never populates `context.agent` on tool contexts. This session-aware
    // ref is the single source of truth for "which rolebox agent is acting"
    // in each Pi session: tools, memory, graph attribution, prompt transforms
    // and dispatch read it by the current session id, while the role switcher
    // writes per-session selections. In a spawned subagent process it is
    // seeded from ROLEBOX_ACTIVE_AGENT as a process default so nested
    // dispatch/tool policy still see the child's own role.
    const seededAgent = process.env.ROLEBOX_ACTIVE_AGENT?.trim() || null;
    const activeAgent = createActiveAgentRef(seededAgent);
    if (seededAgent) {
      log.info("Seeded active agent from environment", { agent: seededAgent });
    }
    // Call-time acting-role lookup shared by every Pi tool policy seam: an
    // explicit event/context agent wins, else the session-scoped selection
    // (falling back to the process seed when the session has no record).
    const activeRoleForSession = (sessionID: string, agent?: string): string | null =>
      agent !== undefined && agent.length > 0
        ? agent
        : activeAgent.get(sessionID) ?? null;

    // ── Interactive session tracking ─────────────────────────────────────
    //
    // Top-level Pi hosts one interactive session per process; teams and
    // external notification prompts need its current identity/file, busy/idle
    // lifecycle, transcript and prompt injection. Child, team-member and
    // graph-worker processes keep their own managed-session behavior and do
    // not construct a tracker. Handlers are registered before the canonical
    // status/event wiring so an agent_settled update is visible before the
    // team runtime reacts to the emitted idle event.
    const interactiveSession = !isChildProcess
      ? createPiInteractiveSessionTracker(pi, {
          log,
          activeAgent: (sessionId) => activeAgent.get(sessionId),
        })
      : undefined;
    if (interactiveSession && typeof pi.on === "function") {
      const observeInteractive =
        (eventName: string) =>
        (event: unknown, ctx: unknown): Promise<void> => {
          try {
            interactiveSession.observe(eventName, event, ctx);
          } catch (err) {
            log.debug("Interactive session observe error", {
              event: eventName,
              error: formatError(err),
            });
          }
          return Promise.resolve();
        };
      subscribePiEvent(pi, "session_start", observeInteractive("session_start"));
      subscribePiEvent(pi, "agent_start", observeInteractive("agent_start"));
      subscribePiEvent(pi, "agent_end", observeInteractive("agent_end"));
      subscribePiEvent(pi, "tool_call", observeInteractive("tool_call"));
      subscribePiEvent(pi, "tool_result", observeInteractive("tool_result"));
      subscribePiEvent(pi, "message_start", observeInteractive("message_start"));
      subscribePiEvent(pi, "message_update", observeInteractive("message_update"));
      subscribePiEvent(pi, "message_end", observeInteractive("message_end"));
      pi.on("agent_settled" satisfies PiEventType, observeInteractive("agent_settled"));
    }

    log.info("Platform adapters created", {
      events: "PiEventBridge",
      agents: "PiAgentRegistrar",
      sessionDir: piSessionDir() ?? "default",
      capabilities: capabilities.platformId,
    });

    // ── 4. Initialize real dispatch pipeline ──────────────────────────────
    //
    // Create a PiProcessSessionAdapter backed by child process spawning,
    // construct a DispatchManager with real multi-agent orchestration,
    // and wire parent notification through Pi's API when available.

    const sessionAdapter = new PiProcessSessionAdapter(undefined, piSessionDir);
    sessionAdapter.setEventBridge(eventBridge);

    // Pi-owned graph scope: refreshed on session_start from the active Pi
    // session directory, workspace sidecars/native transcripts, team peer
    // descriptors and the current session id.
    const teamWorkspace = resolvePiTeamWorkspace(process.env, process.cwd());
    const piOwnedScope = createPiOwnedSessionScope({
      workspace: process.cwd(),
      additionalWorkspaces:
        teamWorkspace === process.cwd() ? [] : [teamWorkspace],
      activeSessionDir: hostState.sessionDir(),
      currentSessionId: hostState.sessionId(),
    });

    // Recover orphaned Pi sessions from sidecar files.
    const recoveredSessions = await sessionAdapter.recoverOrphanedSessions();
    if (recoveredSessions > 0) {
      log.info("Recovered orphaned Pi sessions", { count: recoveredSessions });
    }

    // Build subagent maps from shared factory.
    const { resolvedSubagents, subagentModelKey } =
      buildSubagentLineage(resolvedRoles);

    // Pi-specific: register agent configs on the process adapter.
    //
    // Child model strings come from role.yaml (`provider/model-id`). Pi
    // rejects ids whose provider is not in its model catalog and bare ids that
    // are ambiguous across providers. Resolve each id against the captured host
    // model registry first (keeping resolvable configured models unchanged),
    // otherwise fall back to the host's fully qualified provider/model, then to
    // pi.getSettings() defaultProvider/defaultModel.
    function resolveChildModel(raw: string): string {
      try {
        let settings: unknown;
        try {
          settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
        } catch {
          settings = undefined;
        }
        const resolved = resolvePiChildModel(raw, {
          modelRegistry: hostState.modelRegistry(),
          model: hostState.model(),
          settings,
        });
        if (resolved !== raw) {
          log.debug("Child model resolved via host/default fallback", {
            configured: raw,
            resolved,
          });
        }
        return resolved;
      } catch (err) {
        log.debug("Child model resolution failed — passing through as-is", {
          model: raw,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return raw;
    }

    function registerPiAgentConfigs(
      subagents: (ResolvedRole | ResolvedSubAgent)[],
      parentModel: string | undefined,
    ): void {
      for (const sub of subagents) {
        const model = sub.config.model ?? parentModel;
        const key = model ? resolveChildModel(model) : resolveChildModel("default");
        sessionAdapter.registerAgentConfig(sub.id, {
          model: key,
          tools: PI_SUBAGENT_TOOLS,
          systemPrompt: sub.prompt,
          graphWorkerSystemPrompt: buildGraphWorkerRolePrompt(sub, {
            canDelegate: true,
            publishedToolNames: PI_PUBLISHED_GRAPH_TOOLS,
          }),
          memory: sub.config.memory,
          toolPolicy: sub.config.tools,
        });
        if (sub.subagents.length > 0) {
          registerPiAgentConfigs(sub.subagents, model);
        }
      }
    }
    refreshRegisteredAgentConfigs = () => {
      for (const role of resolvedRoles) {
        registerPiAgentConfigs([role], role.config.model);
      }
    };
    refreshRegisteredAgentConfigs();

    log.info("Subagent lineage registered", {
      subagents: resolvedSubagents.size,
    });

    // Wrap sessionAdapter to support parent notification via pi.sendUserMessage.
    const notifyClient = new PiNotificationSessionClient(
      sessionAdapter,
      pi,
      log,
      eventBridge,
      interactiveSession,
    );

    // Seed notification dedup from persistent storage to prevent duplicates
    // after restart. The state lives on the manager (seeded after creation).
    const dedup = loadNotifyDedup();

    /** Event bridge subscription cleanup functions. Populated after dispatch. */
    const bridgeUnsubscribers: Array<() => void> = [];

    // ── Loop subsystem references (assigned after dispatchManager init) ──
    let loopCoordinator!: LoopCoordinator;
    let loopStore!: LoopStore;

    // ── LSP manager references (subtask S10, assigned before extraTools) ──
    let lspClientManager!: LspClientManager;
    let lspDocManager!: LspDocumentManager;

    // ── Hook pipeline / notification references ─────────────────────────
    let piHookPipeline: Awaited<ReturnType<typeof createPiHookPipeline>> | undefined;
    let piNotification: NotificationManager | undefined;

    // ── Shutdown hooks ──────────────────────────────────────────────────
    //
    // Register process-level handlers to clean up child processes and
    // persist notification dedup on exit/SIGINT/SIGTERM.
    let disposeDispatch: (() => Promise<void>) | undefined;
    let dispatchDisposal: Promise<void> | undefined;
    let notifiedTaskIds: (() => Set<string>) | undefined;
    let shutdownPromise: Promise<void> | undefined;
    let piTeamWiring: PiTeamWiring | undefined;

    async function performShutdown(): Promise<void> {
      process.off("SIGINT", interruptHandler);
      process.off("SIGTERM", terminateHandler);
      process.off("exit", exitHandler);
      const pending: Promise<unknown>[] = [];
      if (piTeamWiring) {
        piTeamWiring.markStopping();
        piTeamWiring.stopSubscriptions();
        try {
          pending.push(
            Promise.allSettled(piTeamWiring.disposeRuntimes()).then((results) => {
              piTeamWiring?.clearRuntimes();
              const failures = results.flatMap((result) =>
                result.status === "rejected" ? [result.reason] : [],
              );
              if (failures.length > 0) {
                throw new AggregateError(failures, "Pi team shutdown did not complete");
              }
            }),
          );
        } catch (error) {
          log.warn("team shutdown could not start during Pi shutdown", {
            error: formatError(error),
          });
        }
      }
      try {
        dispatchDisposal = Promise.resolve(disposeDispatch?.()).catch((error: unknown) => {
          log.warn("dispatch disposal failed during Pi shutdown", { error: formatError(error) });
        });
        pending.push(dispatchDisposal);
      } catch (error) {
        log.warn("dispatch disposal could not start during Pi shutdown", { error: formatError(error) });
      }
      log.debug("Pi extension shutdown — persisting notification dedup");
      persistNotifyDedupSync(notifiedTaskIds?.() ?? new Set());
      for (const unsub of bridgeUnsubscribers.splice(0)) {
        try {
          unsub();
        } catch (error) {
          log.debug("bridge cleanup failed during Pi shutdown", { error: formatError(error) });
        }
      }
      // Custom-hook registry + onDispose lifecycle hooks owned by the pipeline.
      try {
        const disposal = piHookPipeline?.dispose();
        if (disposal !== undefined) pending.push(disposal);
      } catch (error) {
        log.warn("hook pipeline disposal failed during Pi shutdown", { error: formatError(error) });
      }
      // NotificationManager: scheduler idle timers/throttle clear synchronously,
      // cached channels are released asynchronously. Forget the instance only
      // after its disposal settles.
      if (piNotification !== undefined) {
        const manager = piNotification;
        piNotification = undefined;
        pending.push(manager.dispose().finally(() => releasePiNotificationManager(manager)));
      }
      // LSP managers: close documents, then shut down language-server children.
      if (lspClientManager && lspDocManager) {
        try {
          lspDocManager.closeAll(lspClientManager);
        } catch (error) {
          log.warn("LSP document close failed during Pi shutdown", { error: formatError(error) });
        }
        try {
          pending.push(lspClientManager.shutdownAll());
        } catch (error) {
          log.warn("LSP shutdown could not start during Pi shutdown", { error: formatError(error) });
        }
      }
      // Interactive terminal children belong to this plugin lifetime.
      pending.push(disposeTerminalSessions());
      // Persist loop state synchronously BEFORE clearing the coordinator's map.
      if (piHookPipeline?.state.activeLoopManager === loopCoordinator) {
        piHookPipeline.state.activeLoopManager = undefined;
      }
      try {
        if (loopStore && loopCoordinator) {
          loopStore.saveSync(loopCoordinator.getAllLoopStates());
        }
        loopCoordinator?.dispose();
        loopStore?.dispose();
      } catch (error) {
        log.warn("loop state persistence failed during Pi shutdown", { error: formatError(error) });
      }
      const results = await Promise.allSettled(pending);
      for (const result of results) {
        if (result.status === "rejected") {
          log.warn("an async Pi teardown step rejected", { error: formatError(result.reason) });
        }
      }
    }

    const shutdownHandler = (): Promise<void> => {
      shutdownPromise ??= performShutdown();
      return shutdownPromise;
    };
    const exitAfterShutdown = (code: number) => {
      void shutdownHandler()
        .catch((error: unknown) => {
          log.warn("Pi shutdown failed", { error: formatError(error) });
        })
        .finally(() => process.exit(code));
    };
    const interruptHandler = () => { exitAfterShutdown(130); };
    const terminateHandler = () => { exitAfterShutdown(143); };
    const exitHandler = (): void => { void shutdownHandler(); };
    process.once("SIGINT", interruptHandler);
    process.once("SIGTERM", terminateHandler);
    process.on("exit", exitHandler);
    if (typeof pi.on === "function") pi.on("session_shutdown", async () => {
      try {
        await shutdownHandler();
      } catch (error) {
        log.warn("Pi shutdown failed on session_shutdown", { error: formatError(error) });
      }
    });

    // Construct DispatchManager via shared factory.
    //
    // storeDirectory MUST be the workspace (process.cwd()), NOT dirs.configDir
    // (the pi home, ~/.pi/agent). The shared dispatch pipeline materializes
    // task results via writeResultSidecar(taskId, fullText, d.directory) and
    // persists checkpoints/progress under the same directory — pointing it at
    // the pi home made `.rolebox/state/results|checkpoints|progress` vanish
    // from the project (only the graph engine's `state/engine-*.json`, which
    // uses process.cwd(), survived). This matches opencode (ctx.directory) and
    // dsh (process.cwd()).
    //
    // Child-process mode (subtask S5): a spawned Pi subagent boots the same
    // entry point and must NOT share the host's `.rolebox/state` — its store
    // is isolated per-pid under `<tmpdir>/rolebox-dispatch/<pid>` via
    // resolveChildDispatchStoreDir, preventing host/child state collision.
    const result = await createDispatchManager({
      sessionClient: notifyClient,
      resolvedRoles,
      storeDirectory: resolveChildDispatchStoreDir(process.pid, isPiChildProcess()),
    });
    const dispatchManager = result.manager;
    if (dedup.size > 0) {
      dispatchManager.seedSentFinalNotifies(dedup);
      log.debug("Loaded notification dedup from disk", { count: dedup.size });
    }
    notifiedTaskIds = () => dispatchManager.getNotifiedTaskIds();
    disposeDispatch = () => dispatchManager.dispose();

    // Graceful degradation: recover() failure → log error + use empty state.
    // Mirrors the opencode path (dispatch-service.ts:120-126) so a pre-fix lock
    // EPERM throw (or any recover() failure) no longer aborts Pi initialization.
    if (result.recoverError) {
      log.error("DispatchManager.recover() failed, continuing with empty state", {
        error: result.recoverError.message,
      });
    }

    log.info("Dispatch manager initialized", {
      subagentKeys: subagentModelKey.size,
    });

    // ── Loop subsystem ──────────────────────────────────────────────────
    //
    // Create the loop coordinator, store, and dispatch adapter. Recover any
    // persisted loop state from disk and reconcile it against dispatch task
    // status to resume interrupted loops after a restart.

    // Per-workspace loop state for top-level Pi; spawned children get an
    // isolated per-pid store so they never load/save the parent's loops.
    const loopStoreDirectory = isChildProcess
      ? resolveChildDispatchStoreDir(process.pid, true)
      : process.cwd();
    loopStore = new LoopStore(loopStoreDirectory);
    const loopDispatchAdapter = new DispatchAdapter(
      dispatchManager,
      notifyClient,
      process.cwd(),
    );
    loopCoordinator = new LoopCoordinator(loopDispatchAdapter, {
      delayMs: 2000,
      persist: (loops) => {
        void loopStore.save(loops);
      },
    });

    // Recovery: load persisted loops, reconcile against dispatch task state and
    // restore into the coordinator. Children never read persisted loop state;
    // top-level Pi resubscribes only the matching session on session_start /
    // agent_settled instead of eagerly touching every stale loop here.
    const loadedLoops = isChildProcess ? null : loopStore.load();
    let reconciledCount = 0;
    if (loadedLoops && loadedLoops.size > 0) {
      const reconciled = await loopStore.reconcile(loadedLoops, async (taskId) => {
        const task = dispatchManager.getTask(taskId);
        return {
          status: task?.status ?? "unknown",
          exists: task !== undefined,
        };
      });
      for (const [id, state] of reconciled) {
        loopCoordinator.restoreState(state);
      }
      reconciledCount = reconciled.size;
      log.info("Loop state recovered", {
        loaded: loadedLoops.size,
        restored: reconciledCount,
      });
    }

    log.info("Loop coordinator initialized");
    log.debug("Loop coordinator details", {
      delayMs: 2000,
      loadedLoops: loadedLoops?.size ?? 0,
      reconciledLoops: reconciledCount,
      activeLocks: loopCoordinator.getAdvancingLockState().activeLocks,
    });

    // ── Outcome run path: host layer + boot recovery ───────────────────────
    //
    // A declared graph is dispatched by the host capability layer
    // (`src/graph/host/outcome-host.ts`), never by a legacy engine: the
    // `PiOutcomeDelivery` starts one dispatch-manager task per attempt (the
    // credential travels in that worker's prompt — the one channel it belongs
    // to), and the `OutcomeHost` holds the credential vault, the durable
    // execution index, the invocation identity (D9) and the completion bridge
    // that settles a finished attempt through `settleNatural`. The vault keeps
    // the `durableCredentialStore: "none"` default: no durable artifact holds a
    // credential value, and a crash-window attempt whose value is gone is
    // reported as unsettled rather than re-delivered with an invented one.
    //
    // The store root is a host directory beside the workspace state (workers are
    // not handed its path): see `credential-vault.ts` for what that can and
    // cannot isolate on a same-account platform.
    let outcomeHost: OutcomeHost | undefined;
    const outcomeDelivery = new PiOutcomeDelivery({
      observeWorker: execution => sessionAdapter.observeGraphWorker(execution.executionId),
      confirmWorkerStopped: execution => sessionAdapter.confirmGraphWorkerStopped(execution.executionId),
      manager: dispatchManager,
      launchWorker: (args, context, _inputView, request) => sessionAdapter.runGraphWorker(
        () => dispatchManager.launch(args, context), request),
      directory: process.cwd(),
      onStartFailed: (_request, effect, reason) => {
        outcomeHost?.reportDeliveryFailure(effect, reason);
      },
      onStarted: (_request, effect, execution) => {
        // The platform named the dispatch task it created: the host records the
        // FACT, which is what lets a restart reconcile the effect instead of
        // reporting it as an unknown create.
        outcomeHost?.confirmExecution(effect, execution);
      },
      onSettled: (settlement) => {
        const { request } = settlement;
        outcomeHost?.recordExecutionObservation(request.graphId, request.attemptId);
        if (settlement.kind === "failed") {
          void outcomeHost?.failObservedExecution(request.graphId, request.nodeId, request.attemptId)
            .catch((error: unknown) => log.warn("Graph failure settlement failed", { error: formatError(error) }));
          log.warn("Pi outcome dispatch: attempt did not complete", {
            graphId: request.graphId,
            nodeId: request.nodeId,
            attemptId: request.attemptId,
            reason: settlement.reason,
          });
          return;
        }
        void outcomeHost
          ?.complete(request.graphId, request.attemptId)
          .then((report) => {
            log.debug("Pi outcome completion settled", {
              graphId: request.graphId,
              attemptId: request.attemptId,
              kind: report.kind,
            });
          })
          .catch((err: unknown) => {
            log.warn("Pi outcome completion failed", {
              graphId: request.graphId,
              attemptId: request.attemptId,
              error: formatError(err),
            });
          });
      },
    });
    // TWO DIFFERENT SUBJECTS, TWO DIFFERENT DECISIONS.
    //
    // D9 IS NOT DECLARED. The runtime's dispatch-identity capability binds an
    // attempt to the invocation that ARMED it — the declaring parent. That is
    // attribution: the platform attributes a dispatched worker's own tool call
    // to the WORKER's session (the dispatch task is a separate invocation), so
    // a check against the declaring invocation would refuse exactly the
    // submission the delivery handoff asks the worker to make
    // (host-identity-mismatch), and a parent session is not the worker's
    // identity.
    //
    // THE WORKER BINDING IS DECLARED, because this host CAN substantiate it:
    // the dispatch task carries `sessionId` — the session the sub-agent runs
    // in, which is the session its own tool calls arrive from — and the
    // dispatch manager can answer for the task the platform confirmed. The
    // host therefore answers "the worker of attempt X is child session Y" from
    // its durable execution record plus the platform's own task record, and
    // the submission ingress refuses a call that arrives from any other
    // session. The bearer credential still binds the submission to its
    // attempt: the worker binding is an ADDITIONAL constraint, never a
    // replacement.
    // THE HOST'S OWN STATE ROOT IS NOT THE WORKSPACE. A dispatched worker runs
    // with the workspace as its root, so keeping the store under
    // `<workspace>/.rolebox/state` handed every worker the directory. This is
    // the one path-shaped part of the boundary — `credential-vault.ts` states
    // why it is not isolation by itself and what the vault does NOT put on
    // disk.
    const outcomeStoreRoot = graphStoreRoot(roleboxDataDir(), process.cwd());
    // THE SHIPPED CAPABILITY SET IS BUILT ONCE AND SHARED (P4 items 1, 3, 4).
    //
    // ONE validator registry and ONE completion-policy registry are handed to
    // the HOST (the run path) and to the TOOLSET (graph_declare's compile
    // step), so compile and run resolve against the same source of truth: a
    // plan can only pin a registration this process will look up at acceptance,
    // and a natural mapping can only be authorized by a policy revision this
    // process installed.
    //
    // WHY THE ENVIRONMENT IS THE AUTHORIZATION SURFACE. Completion policies are
    // declarations in reviewed source; the operator who launches the host
    // authorizes exact `id@revision` pairs through
    // `ROLEBOX_GRAPH_COMPLETION_POLICIES` (see
    // `src/graph/policy/declarations.ts`, which documents the JSON document).
    // Nothing in a graph declaration, a workspace file or a worker submission
    // can add an authorization: the loader recomputes each digest from the
    // reviewed or operator-declared body and installs nothing else. With no
    // configuration the registry is EMPTY and a natural mapping that requests
    // an `id@revision` is refused as `completion-policy-unknown` (the id is
    // not installed); `completion-policy-unavailable` names the other two
    // shapes — a natural mapping with no `completion_policy` request at all,
    // or a compile with no policy registry handed to it. Never silently
    // downgraded to explicit.
    //
    // THE TRUSTED COMMAND POLICY, when an operator configures one, is what a
    // `command-exit` acceptance requirement is judged by; it is host
    // configuration keyed by (graph, node, outcome), so a worker can neither
    // author nor select the command.
    let graphSessionId: (() => string | undefined) | undefined;
    const graphWait = new GraphWait(outcomeStoreRoot);
    const graphApplication = GraphApplication.open({
      notifications: {
        send: createPiGraphNotificationSender({
          client: notifyClient,
          canDeliver: id => graphSessionId?.() === id,
          waiter: graphWait,
          onSuppressed: notification => {
            log.debug("Graph notification suppressed for active graph_wait", {
              graphId: notification.graphId,
              runId: notification.runId,
              sessionId: notification.sessionId,
            });
          },
        }),
        ownedSessionIds: () => piOwnedScope.sessionIds(),
      },
      workspaceDir: process.cwd(),
      storeRoot: outcomeStoreRoot,
      deliver: outcomeDelivery.deliver,
      defaultWorkerToolPresentation: { mode: "native" },
      workerTaskToolsOf: createPiWorkerTaskToolsResolver(
        resolvedRoles,
        () => (pi.getAllTools?.() ?? []).map((tool: { name: string }) => tool.name),
      ),
      workerDelegationToolsOf: (_invocation, workerRoleId) =>
        workerDelegationToolsForRole(resolvedRoles, workerRoleId, PI_PUBLISHED_GRAPH_TOOLS),
      // THE SHIPPED ACCEPTANCE PRIMITIVES (P4 items 2 and 4): schema, artifact,
      // command exit and human approval are installed here, each with a real
      // implementation, and the SAME registry is handed to the toolset below so
      // a declaration is compiled against exactly what the run path can check.
      env: process.env,
      // Natural completion is authorized by the operator's configuration, and
      // the run path corroborates a plan's pinned revision against the same
      // registry graph_declare compiled with.

      declareInvocationIdentity: false,
      // The platform's own child-session fact, read back from the task the
      // delivery started: `DispatchTask.sessionId` is the session the
      // sub-agent runs in. A task the manager no longer knows (a restart it
      // could not reconcile) answers NOTHING, and the attempt is then unbound
      // and refuses a worker submission rather than accepting one on its
      // credential alone.
      workerSessionOf: (execution) => execution.executionId,
      // THE PLATFORM PORTS (P2 part 2 / F3). The dispatch adapter's own question
      // — "does an execution already exist for this stable effect id, and which
      // one?" — is answered from the manager's own task records by the stable
      // key the create carried as the task description; the boot sweep's
      // terminal read is the task's status (with a completion separated from an
      // end that is not one), and its re-subscribe is
      // `onTaskTerminated`, which fires immediately for a task that is already
      // terminal.
      query: outcomeDelivery.executionQuery,
      observeExecution: outcomeDelivery.observeExecution,
      // THE PLATFORM CANCEL PORT (P3): a trusted cancel command's durable
      // intents are handed to the Pi dispatch manager through it. Only the
      // manager's OWN task record reading `cancelled` is a confirmation; a
      // reported transition without that record is a request, and every other
      // answer leaves the execution visible.
      cancelExecution: outcomeDelivery.cancelExecution,
      watchCompletion: outcomeDelivery.watchCompletion,
    });
    outcomeHost = graphApplication.host;
    bridgeUnsubscribers.push(() => { graphWait.close(); outcomeDelivery.close(); graphApplication.close(); });
    let workerToolDefinitions: Readonly<Record<string, CanonicalToolDef>> = {};
    const workerToolConfigs = new Map<string, PiWorkerToolConfig>();
    const graphEffectiveAgent = (sessionId?: string) => activeAgent.get(sessionId) ?? "";
    const isGraphWorkerSession = (sessionId?: string): boolean => {
      if (!sessionId) return false;
      if (workerToolConfigs.has(sessionId)) return true;
      try { return outcomeHost?.workerPrincipalOf(sessionId) !== undefined; } catch { return false; }
    };
    const graphHostTools = graphApplication.createTools(graphEffectiveAgent);
    const graphWaitTool = outcomeHost.bindTools(
      { graph_wait: createGraphWaitTool(graphWait) },
      graphEffectiveAgent,
    ).graph_wait;
    const graphWorkerChannel = await openGraphWorkerChannel(
      bindRoleVisibility(
        { ...graphHostTools, graph_wait: graphWaitTool },
        resolvedRoles,
        graphEffectiveAgent,
        isGraphWorkerSession,
      ),
      process.cwd(),
      graphStoreRoot(roleboxDataDir(), process.cwd()),
      {
        // Pi owns its native session layout, so the entry — not the neutral graph
        // layer — places the channel's route files beside the native sessions.
        routeDir: join(process.cwd(), ".rolebox", "pi-sessions", "native"),
        delegationToolsOf(context) {
          const principal = outcomeHost?.workerPrincipalOf(context.sessionID);
          return principal === undefined ? undefined : outcomeHost?.workerToolGrantOf(principal).delegationTools;
        },
        resolveTool(name, context) {
          const principal = outcomeHost?.workerPrincipalOf(context.sessionID);
          const grant = principal === undefined ? undefined : outcomeHost?.workerToolGrantOf(principal);
          const config = workerToolConfigs.get(context.sessionID) ?? (principal === undefined ? undefined :
            piWorkerToolConfig(PI_SUBAGENT_TOOLS, outcomeHost?.workerDeclaredToolsOf(principal), outcomeHost?.workerToolPresentationOf(principal), workerToolDefinitions,
              outcomeHost?.workerToolGrantOf(principal).inheritedTools, grant?.delegationTools));
          if (config === undefined || !piWorkerToolAllowed(name, config)) return undefined;
          if (grant?.inheritedTools !== undefined && !grant.inheritedTools.includes(name)) return undefined;
          return workerToolDefinitions[name];
        },
      },
    );
    sessionAdapter.setGraphWorkerToolConfig((request, baseline) => piWorkerToolConfig(
      baseline,
      request?.declaredTools,
      request?.toolPresentation,
      workerToolDefinitions,
      request?.inheritedTools,
      workerDelegationToolsForRole(resolvedRoles, request?.agent, PI_PUBLISHED_GRAPH_TOOLS),
    ));
    sessionAdapter.setGraphWorkerChannel((sessionId, agent, config) => {
      if (config) workerToolConfigs.set(sessionId, config);
      return graphWorkerChannel.issue(sessionId, agent);
    });
    bridgeUnsubscribers.push(() => graphWorkerChannel.close());
    const hostCapabilities = graphApplication.capabilities;
    for (const issue of hostCapabilities.completionPolicyIssues) {
      log.warn("Pi outcome graph: completion-policy configuration", {
        issue: describeCompletionPolicyIssue(issue),
      });
    }
    for (const issue of hostCapabilities.approvalPolicyIssues) {
      log.warn("graph approval-policy configuration", { issue });
    }
    for (const issue of hostCapabilities.commandPolicyIssues) {
      log.warn("Pi outcome graph: trusted command policy", {
        index: issue.index,
        issue: issue.message,
      });
    }
    log.info("Pi outcome graph capabilities installed", {
      validators: hostCapabilities.validatorIds.join(","),
      commandBindings: hostCapabilities.commandBindings,
      completionPolicies: hostCapabilities.authorizedCompletionPolicies
        .map((ref) => ref.id + "@" + ref.revision)
        .join(","),
      completionPolicyEnv: COMPLETION_POLICY_AUTHORIZATION_ENV,
    });


    // Boot recovery for DECLARED graphs: a graph interrupted by the previous
    // process is continued from its persisted state, and one that was declared
    // but never started gets its first execution — through the same runtime
    // entry the declaration seam uses. Opt-out: `ROLEBOX_ENGINE_RECOVERY`.
    //
    // Deferred to the first top-level `session_start` (non-session CLI
    // invocations such as `pi --help` perform no recovery), skipped in
    // child/team-worker processes, and filtered to Pi-owned session origins so
    // foreign (e.g. DSH) graphs in the shared workspace store are untouched.
    const graphRecoveryValue = (process.env.ROLEBOX_ENGINE_RECOVERY ?? "").trim().toLowerCase();
    const graphRecoveryEnabled =
      graphRecoveryValue !== "off" &&
      graphRecoveryValue !== "0" &&
      graphRecoveryValue !== "false";
    let bootGraphRecoveryPromise: Promise<void> | undefined;
    const runPiBootGraphRecovery = (): void => {
      if (isChildProcess || !graphRecoveryEnabled || bootGraphRecoveryPromise !== undefined) return;
      const host = outcomeHost;
      if (!host) return;
      bootGraphRecoveryPromise = (async () => {
        try {
          const outcomeRecovery = await host.recoverDeclaredGraphs({
            sessionIds: piOwnedScope.sessionIds(),
          });
        if (
          outcomeRecovery.started.length > 0 ||
          outcomeRecovery.resumed.length > 0 ||
          outcomeRecovery.refused.length > 0 ||
          outcomeRecovery.effectRefusals.length > 0 ||
          outcomeRecovery.divergences.length > 0 ||
          // A controlled run is reported in `resumed` too, but it is named here
          // so the gate cannot depend on that staying true (P3 item 1).
          outcomeRecovery.controlled.length > 0 ||
          outcomeRecovery.unconfirmedExecutions.length > 0 ||
          outcomeRecovery.cancellations.length > 0 ||
          outcomeRecovery.cancelBlocked.length > 0
        ) {
          log.info("Declared outcome graphs recovered", {
            started: outcomeRecovery.started,
            resumed: outcomeRecovery.resumed,
            refused: outcomeRecovery.refused,
            // Per-effect facts a visited graph still owes: an effect the resume
            // would not launch, and a row the host's fact contradicted.
            effectRefusals: outcomeRecovery.effectRefusals.map(
              (refusal) => refusal.graphId + ":" + refusal.code,
            ),
            divergences: outcomeRecovery.divergences.map(
              (divergence) =>
                divergence.graphId +
                ":" +
                divergence.effectId +
                ":" +
                divergence.local +
                "->" +
                divergence.host,
            ),
            // WHAT A TRUSTED CONTROL COMMAND STOPPED (P3 item 1): `graph:command`
            // for every run a failure / timeout / cancel ended. The values are
            // computed by the sweep, and logging them here is what keeps a
            // restart from presenting a stopped run as merely `resumed`.
            controlled: outcomeRecovery.controlled,
            // WHAT THE SWEEP'S CANCEL DELIVERIES ESTABLISHED (P3): confirmed /
            // requested / unsupported / blocked, per attempt. Only `confirmed`
            // is the platform's own substantiation; everything else leaves the
            // execution visible and unsettled.
            cancellations: outcomeRecovery.cancellations.map(
              (entry) =>
                entry.graphId + ":" + entry.attemptId + ":" + entry.state,
            ),
            cancelBlocked: outcomeRecovery.cancelBlocked,
            // THE EXTERNAL WORK A STOP LEFT UNCONFIRMED (P3 item 1): every
            // `pending` / `creating` execution behind a controlled run, as
            // `graph:attempt:state`. A `creating` row may name a task the
            // platform really started, so it is REPORTED here rather than
            // hidden; this runs AFTER the cancel deliveries above, so an
            // execution the platform has since confirmed is no longer
            // unconfirmed.
            unconfirmedExecutions: outcomeRecovery.unconfirmedExecutions.map(
              (entry) =>
                entry.graphId + ":" + entry.attemptId + ":" + entry.state,
            ),
          });
        }
        // THE AWAITING INVENTORY IS CONSUMED, NOT JUST PRINTED (F4). Every
        // confirmed execution the sweep is still waiting on is handed back to
        // the platform adapter: Pi re-subscribes through
        // `dispatchManager.onTaskTerminated` — which fires immediately for a
        // task that is already terminal, so an end that happened while nobody
        // was listening is applied through the SAME completion bridge — and any
        // execution the manager cannot name is reported as unwatched rather
        // than silently awaited.
        const watching = await host.retainAwaitingCompletions(
          outcomeRecovery.awaitingCompletion,
        );
        if (
          watching.watched.length > 0 ||
          watching.settled.length > 0 ||
          watching.unwatched.length > 0
        ) {
          log.info("Declared outcome graph observation re-established", {
            watched: watching.watched,
            settled: watching.settled,
            unwatched: watching.unwatched.map(
              (entry) =>
                entry.graphId + ":" + entry.attemptId + ":" + entry.executionId,
            ),
          });
        }
        } catch (err) {
          log.warn("Declared outcome graph recovery failed", {
            error: formatError(err),
          });
        }
      })();
    };

    onSessionStartHandler = (event, ctx) => {
      const sessionId =
        extensionEventSessionId(isExtensionRecord(event) ? event : {}, ctx) ??
        hostState.sessionId();
      piOwnedScope.refresh({
        currentSessionId: sessionId,
        activeSessionDir: hostState.sessionDir(),
      });
      graphApplication.notifications?.refresh();
      runPiBootGraphRecovery();
    };


    // ── session.status synthesis ────────────────────────────────────────
    //
    // Synthetic busy/idle status events mapped from pi.on("agent_start") /
    // pi.on("agent_settled") and the adapter's turn_end emission. This
    // wiring only SYNTHESIZES canonical session.status events into the
    // bridge — the routing to dispatchManager.handleSessionStatus is owned
    // by the PiHookPipeline below (S6), whose session.status case keeps the
    // completion pipeline's progress-heartbeat path alive on Pi.
    const statusWiring = wirePiSessionStatusEvents({
      pi,
      eventBridge,
      dispatchManager,
      observeContext: (event, ctx) => captureHostState(event, ctx),
    });
    bridgeUnsubscribers.push(statusWiring.unsubscribe);

    // session.deleted (loop) — clean up worker-to-origin mappings when a
    // session is deleted. Loop teardown is NOT part of handleEvent (the
    // pipeline's session.deleted case handles dispatch + notifications
    // only), so this subscription stays.
    bridgeUnsubscribers.push(
      eventBridge.onType("session.deleted", async (event) => {
        try {
          const info = event.properties.info as { id?: string } | undefined;
          const did = info?.id ?? extractSessionId(event.properties);
          if (did) {
            await loopCoordinator.cancelNow(did);
            log.debug("bridge:session.deleted (loop): cancelled loop", { sessionId: did });
          }
        } catch (err) {
          log.debug("bridge:session.deleted loop handler error", { error: formatError(err) });
        }
      }),
    );

    // ── PiEventBridge → NotificationManager wiring ─────────────────────
    //
    // Construct the shared NotificationManager (config resolution from
    // ROLEBOX_NOTIFICATIONS_CONFIG / ROLEBOX_NOTIFICATIONS_ENABLED and each
    // role's `notifications:` block) and subscribe it to the canonical
    // session lifecycle events. The instance is exposed via
    // getPiNotificationManager() and also passed to the hook pipeline for the
    // chat-message activity sink (chat.message is not a bridge lifecycle
    // event). Lifecycle notifications have this single owner; event-handler
    // no longer calls the manager inline. The bridge subscriptions are torn
    // down by the shutdown handler through bridgeUnsubscribers, and the
    // manager itself is disposed there too.

    const notifWiring = wirePiNotifications({
      eventBridge,
      resolvedRoles,
      client: notifyClient,
      dir: process.cwd(),
    });
    bridgeUnsubscribers.push(notifWiring.unsubscribe);
    piNotification = notifWiring.manager;

    log.info("NotificationManager wired", {
      subscriptions: 4, // session.idle / session.error / session.deleted / message.updated
    });

    // ── 5. Tool registration via PiLightweightServiceStack ──────────────
    //
    // Subtask 5: pass the REAL task_* tool set (from the shared factory) so
    // pi.registerTool registers the live tools. The factory delegates to the
    // live DispatchManager and reads the platform active-agent ref as the
    // context.agent fallback, since Pi never populates context.agent on tool
    // contexts.
    //
    // `loop_*` is the six-tool shared loop surface delegated to the live
    // LoopCoordinator (and `|loop|` activation through the shared chat-message
    // pipeline); `dispatch_*` remains withheld because bare dispatch calls
    // bypass the graph engine's budget accounting and approval gates.
    // task_retry is withheld: it re-dispatches outside the graph engine.
    const { task_retry: _omittedTaskRetry, ...taskTools } = createTaskTools(dispatchManager, process.cwd());

    // ── extraTools: opencode-side extras adapted for Pi ────────────────────
    //
    // Mirrors the opencode wiring at src/core/services/tool-service.ts:91-106,
    // forwarding every tool that makes sense on Pi (asset_hot_reload remains
    // opencode-only and intentionally omitted). The full lsp_* surface
    // (subtask S10) rides the same channel: Pi constructs the two
    // platform-agnostic LSP managers directly — LspClientManager(process.cwd())
    // + LspDocumentManager, exactly as LspService.init() does — rather than
    // running LspService itself (which needs a PluginCore that Pi cannot
    // execute). Merged by PiLightweightServiceStack.init() into
    // buildCanonicalTools({ extraTools }).
    lspClientManager = new LspClientManager(process.cwd());
    lspDocManager = new LspDocumentManager();

    // Computer tools are available unless explicitly disabled in configuration.
    const computerUseGate = resolveComputerUseGate({ workspaceDir: process.cwd() });
    log.info("Computer use gate resolved", {
      enabled: computerUseGate.enabled,
      reason: computerUseGate.reason,
    });

    // Browse tools follow their own gate: explicit setting first, AUTO (the
    // optional playwright driver resolves from rolebox) when none is given.
    const browseUseGate = resolveBrowseUseGate({ workspaceDir: process.cwd() });
    log.info("Browse use gate resolved", {
      enabled: browseUseGate.enabled,
      driverAvailable: browseUseGate.driver.available,
      reason: browseUseGate.reason,
    });

    const extraTools = {
      function_graph: createFunctionGraphTool(resolvedRoles),
      skill_compose: createSkillComposeTool(resolvedRoles),
      // load_role_skill is Pi-only (opencode has its own native skill tool).
      load_role_skill: createLoadRoleSkillTool(resolvedRoles),
      context_assemble: createContextAssembleTool({
        dispatchManager,
        sessionClient: notifyClient,
        resolvedRoles,
        directory: process.cwd(),
      }),
      // LSP tools: the same 30+ tool surface opencode exposes via
      // LspService.getTools() (lsp_diagnostics / lsp_hover /
      // lsp_find_references / lsp_rename / lsp_servers, …).
      ...createAllLspTools(lspClientManager, lspDocManager),
      // Computer use — the canonical family, present ONLY when the gate is on.
      ...(computerUseGate.enabled ? createComputerTools() : {}),
      // Browse — the 23-tool browser family, likewise present ONLY when its own
      // gate is on (an explicit opt-in, or AUTO with the driver installed).
      ...(browseUseGate.enabled ? createBrowseTools() : {}),
    };

    // Subtask S9: the stack receives a mutable carrier populated with the hook
    // pipeline's state + deps right after the pipeline is built (before init()
    // compiles the tools).
    const interceptorHooks: ToolInterceptorHooks = {};

    // Shared loop tools delegate to the live LoopCoordinator. Pi never
    // populates context.agent on normal tool contexts, so the active-agent ref
    // supplies the acting role (the worker channel supplies its own agent).
    const loopTools = createLoopTools(loopCoordinator, notifyClient, {
      resolveAgent: (context) =>
        (context.agent && context.agent.length > 0 ? context.agent : activeAgent.get(context.sessionID) ?? undefined),
    });

    // ── The outcome run path's tool face ──────────────────────────────────
    //
    // The Pi entry owns the host layer (constructed above): the toolset is
    // built with the outcome deps and WITHOUT a legacy manager/dispatch seam,
    // and `graph_declare` starts (or resumes) the declared graph through the
    // host's own runtime entry. `graph_wait` observes the same outcome store
    // through its own closed waiter (bound with the host's invocation
    // attribution so only the declaring session can wait); the legacy
    // construction tools are not assembled.
    const outcomeGraphTools = {
      ...graphHostTools,
      graph_wait: graphWaitTool,
    };

    // Durable team wiring: parent top-level Pi processes own the shared
    // TeamRuntime and delivery loop; spawned team member processes expose only
    // the member-safe team tools against the shared workspace store; ordinary
    // dispatch children receive no team tools.
    const teamWiringMode = isTeamMemberProcess
      ? "member"
      : isChildProcess
        ? "disabled"
        : "parent";
    piTeamWiring = createPiTeamWiring({
      mode: teamWiringMode,
      log,
      resolvedRoles,
      activeAgent,
      ...(teamWiringMode === "parent" ? { eventBridge } : {}),
      resolveModel: resolveChildModel,
      baseSubagentTools: PI_SUBAGENT_TOOLS,
      workspace: resolvePiTeamWorkspace(process.env, process.cwd()),
      sessionDir: piSessionDir,
      ...(interactiveSession === undefined ? {} : { interactive: interactiveSession }),
    });

    const serviceStack = new PiLightweightServiceStack({
      pi,
      resolvedRoles,
      sessionDir: piSessionDir,
      // dispatchTools remains withheld (graph-only orchestration); the shared
      // six-tool loop_* surface is registered from the live coordinator.
      loopTools,
      taskTools,
      extraTools,
      dispatchManager,
      interceptorHooks,
      // The OUTCOME run path's tool face (host layer above). Absent → the
      // stack registers no graph tools.
      outcomeGraphTools,
      teamTools: piTeamWiring.tools,
      memoryRoleFor: (sessionID) => activeAgent.get(sessionID),
      isWorkerSession: isGraphWorkerSession,
      roleFunctionsMap,
    });

    // ── PiHookPipeline — single handleEvent dispatch (subtask S6) ──────
    //
    // Replaces the five ad-hoc dispatchManager bridge handlers
    // (session.idle / session.status / session.error / session.deleted /
    // message.updated) that previously routed Pi lifecycle events straight
    // to dispatchManager. The pipeline assembles the full HookDeps (session
    // = notifyClient, role maps from resolvedRoles, dir = process.cwd(),
    // the live dispatchManager + LoopCoordinator, a CustomHookRegistry
    // populated from each role's `hooks.custom`, and the S3-wired
    // NotificationManager) and subscribes a single general handler that
    // funnels every canonical event through handleEvent
    // (src/hooks/event-handler.ts). handleEvent itself dispatches to
    // dispatchManager AND the notification manager, so keeping the old
    // handlers would double-handle every lifecycle event. It also wires the
    // pipeline's functionRuntime / sessionSignalLedger stores to
    // process.cwd() and recovers them (hook-service.ts:59-66 pattern).

    const hookPipeline = await createPiHookPipeline({
      eventBridge,
      session: notifyClient,
      resolvedRoles,
      roleFunctionsMap,
      dispatchManager,
      loopManager: loopCoordinator,
      notificationManager: notifWiring.manager,
      // Resolved subagent registry retained for host adapters that
      // assemble it; the turn-end pipeline no longer consumes it.
      resolvedSubagents,
      dir: process.cwd(),
    });
    piHookPipeline = hookPipeline;
    bridgeUnsubscribers.push(hookPipeline.unsubscribe);
    // Pi loop activation (`|loop|` and loop-owned phases) reads the active
    // manager from the pipeline's HookState. Clear it on shutdown alongside
    // the coordinator so a disposed manager is never reachable.
    hookPipeline.state.activeLoopManager = loopCoordinator;
    const toolAfterWiring = wirePiToolAfter({
      pi,
      state: hookPipeline.state,
      deps: hookPipeline.deps,
    });
    bridgeUnsubscribers.push(toolAfterWiring.unsubscribe);

    // Pi memory awareness: one runtime owns the captured per-session prompt,
    // per-turn recall cache, scout offers and compaction markers. `message_start`
    // captures the current user prompt before the prompt transform, and
    // `session_compact` records only the compaction timestamp (never the
    // summary text) so session focus can ask for a refresh.
    const memoryRuntime = createPiMemoryRuntime({
      roles: () => resolvedRoles,
      activeAgent: sessionId => activeAgent.get(sessionId),
      workspace: () => process.cwd(),
      availableTools: sessionId => hookPipeline.deps.availableTools?.(sessionId),
      memoryStoreProvider: () => hookPipeline.deps.memoryStoreProvider?.(),
      isWorker: sessionId => isChildProcess || workerToolConfigs.has(sessionId),
      workerToolAllowed: (sessionId, tool) => {
        const config = workerToolConfigs.get(sessionId);
        return config === undefined ? true : piWorkerToolAllowed(tool, config);
      },
    });
    const memoryEventWiring = wirePiMemoryEvents({ pi, memory: memoryRuntime });
    bridgeUnsubscribers.push(memoryEventWiring.unsubscribe);

    log.info("PiHookPipeline wired — single handleEvent dispatch", {
      subscriptions: bridgeUnsubscribers.length,
    });

    // Subtask 9: populate the stack's interceptor-hooks carrier now that the
    // pipeline exists (the stack was constructed before it so the interceptor
    // hooks carrier exists). init() below compiles the tools with
    // these — every Pi tool execute runs the shared handleToolBefore pipeline.
    interceptorHooks.state = hookPipeline.state;
    interceptorHooks.deps = hookPipeline.deps;
    // Computer-use enforcement seam: Pi carries the acting role in its
    // session-scoped active-agent ref (never in the tool context), so the
    // entry supplies the call-time session lookup. With the gate off the seam
    // is inert and nothing about the existing pipeline changes.
    interceptorHooks.computerUse = {
      enabled: computerUseGate.enabled,
      activeRoleFor: activeRoleForSession,
      roles: () => resolvedRoles,
    };
    // The browse family's enforcement seam — same semantics, its own gate.
    interceptorHooks.browseUse = {
      enabled: browseUseGate.enabled,
      activeRoleFor: activeRoleForSession,
      roles: () => resolvedRoles,
    };
    // General per-role `tools:` policy seam — the Pi counterpart of DSH's
    // role-tool guard. The interceptor reads the acting role at call time so
    // `/role` switches are observed immediately. The same policy object feeds
    // the host `tool_call` hook below, which covers Pi's own built-in tools
    // (bash/read/write/edit/grep/find/ls/...) that never pass through
    // PiToolFactory.
    const roleToolPolicy = {
      activeRoleFor: activeRoleForSession,
      roles: () => resolvedRoles,
    };
    interceptorHooks.roleToolPolicy = roleToolPolicy;
    const roleToolCallWiring = wirePiRoleToolCallPolicy({
      pi,
      state: hookPipeline.state,
      roleToolPolicy,
      familySeams: {
        browseUseEnabled: browseUseGate.enabled,
        computerUseEnabled: computerUseGate.enabled,
      },
    });
    bridgeUnsubscribers.push(roleToolCallWiring.unsubscribe);

    // ── 5. Tool registration via PiLightweightServiceStack ──────────────
    //
    // Build real dispatch CanonicalToolDefs and pass them to the service
    // stack instead of stub tools. All other tools (standalone, session,
    // asset) are built as before.

    // ── Child-process mode guard (subtask S2) ─────────────────────────────
    //
    // A spawned Pi subagent (process-session.ts) is seeded with
    // ROLEBOX_ACTIVE_AGENT and receives its dispatch prompt via
    // --append-system-prompt. In that process the parent-side prompt /
    // function machinery must NOT re-run on top of the appended prompt, so
    // the chat activation wiring, the loop lifecycle event handlers, and
    // the before_agent_start system-prompt injection are all skipped below
    // (guarded by `isChildProcess`). Everything a nested dispatch needs is
    // kept: tool registration via serviceStack.init(), the dispatchManager,
    // the hook pipeline, event wiring, resources_discover, LSP managers,
    // and the activeAgent seeding above.
    if (isChildProcess) {
      log.info("Pi extension in child-process mode — parent-side wiring skipped", {
        agent: seededAgent,
      });
    }

    // ── 4a. In-session role switching (Pi-only capability) ──────────────
    //
    // Pi has no native agent picker. Surface rolebox top-level roles (mode
    // `primary` or `all`, undefined defaulting to `primary`) as switchable
    // via `/role`, a selector, and Ctrl+Shift+R — driven by the
    // AgentDefinition registry. Gated by the `hasRoleSwitch` capability
    // so other platforms (opencode has its own picker) are unaffected.
    //
    // Wired BEFORE chat activation: both subscribe to `session_start`, and
    // the restored/default role must be in the session-scoped active-agent
    // store when chat activation resolves the agent for replay/auto-activation.
    // Child and graph-worker processes do not register the switcher and keep
    // their ROLEBOX_ACTIVE_AGENT-seeded role fixed.
    if (capabilities.hasRoleSwitch && !isChildProcess) {
      wireRoleSwitcher({
        pi,
        registrar,
        activeAgent,
        ...(configuredDefaultRole === undefined ? {} : { defaultRoleId: configuredDefaultRole }),
      });
      log.info("Role switcher wired", {
        ...(configuredDefaultRole === undefined ? {} : { defaultRole: configuredDefaultRole }),
      });
    } else if (isChildProcess) {
      log.info("Role switcher disabled in child-process mode");
    }

    // ── 4b. Pi chat-message activation wiring (subtask S8) ───────────────
    //
    // Detect user messages on Pi — pi.on("message_start") events whose
    // message.role === "user", or the last JSONL user message of the
    // invoking session as a restore fallback — and run the shared opencode
    // handleChatMessage pipeline against them using the S6 hook pipeline's
    // state + deps, so function activation (|fn| parsing, auto-activation,
    // wake-event unblocking, session-agent registry) works on Pi exactly
    // like the opencode chat.message hook. Synthetic injections are skipped
    // exactly as chat-message.ts:26-29 (the shared pipeline applies the
    // predicate on live events; the JSONL replay path applies it here).
    //
    // Skipped entirely in child-process mode (subtask S2): a spawned Pi
    // subagent must not re-run handleChatMessage on top of the
    // --append-system-prompt it already received — its parent already ran
    // the pipeline against the originating user message.
    if (!isChildProcess) {
      const chatActivation = wirePiChatActivation({
        pi,
        state: hookPipeline.state,
        deps: hookPipeline.deps,
        activeAgent,
      });
      bridgeUnsubscribers.push(chatActivation.unsubscribe);

      log.info("Pi chat activation wired — message_start → handleChatMessage");
    }

    await serviceStack.init();
    hookPipeline.deps.availableTools = () => Object.keys(serviceStack.getCanonicalTools());
    workerToolDefinitions = Object.fromEntries(Object.entries(serviceStack.getCanonicalTools()).map(([name, definition]) => [name, {
      ...definition,
      execute: async (args, context) => {
        // The interceptor passes the worker context's explicit agent (when
        // present) to every seam, falling back to the acting session role.
        const before = await interceptToolBefore(name, "worker-channel", args, context, interceptorHooks);
        if (!before.ok) throw new Error(before.error);
        return definition.execute(before.value, context);
      },
    }]));

    // ── 6. Event wiring ─────────────────────────────────────────────────
    //
    // Subscribe to Pi's lifecycle events and forward them through the
    // canonical event bridge. Every subscription is wrapped in a try/catch
    // to avoid crashing the Pi runtime if eventBridge.emit() fails.

    /** Wrap a Pi event handler so errors are logged but never thrown to Pi. */
    function wireEvent(piEventName: PiEventType): void {
      if (typeof pi.on !== "function") return;
      subscribePiEvent(pi, piEventName, async (event: unknown, ctx: unknown) => {
        try {
          captureHostState(event, ctx);
          const context = extensionContext(ctx) ?? extensionContext(pi.ctx);
          if (context?.sessionManager?.getSessionId || hostState.sessionId()) {
            graphSessionId = () => hostState.sessionId();
          }
          const canonical = eventBridge.normalize(event);
          await eventBridge.emit(canonical);
        } catch (err) {
          log.debug("Event handler error", {
            event: piEventName,
            error: formatError(err),
          });
        }
      });
    }

    wireEvent("session_start");
    wireEvent("session_shutdown");
    wireEvent("agent_start");
    wireEvent("agent_end");
    wireEvent("tool_call");
    wireEvent("tool_result");
    wireEvent("message_start");
    wireEvent("message_update");
    wireEvent("message_end");

    log.info("Event wiring complete", { events: 9 });

    // ── 6b. Node-liveness relay: REMOVED with the legacy graph runtime ────
    //
    // The relay resolved a live session to its owning graph node through the
    // legacy GraphToolSet's engine-level reverse index. The outcome run path has
    // no such in-memory node index — attempts live in the acceptance ledger and
    // a completion is settled through the host's completion bridge — so there is
    // nothing here to relay into. A future slice may add an outcome-backed
    // liveness query; until then a worker's session activity is not mirrored
    // into graph state.

    // ── /rolebox-reload command ─────────────────────────────────────────
    //
    // Manual reload for top-level Pi hosts. Pi's ExtensionCommandContext
    // exposes `reload()` — the same flow as `/reload`: emit `session_shutdown`
    // for the current extension runtime, reload extensions/skills/prompts/
    // themes/context, emit `session_start` with reason `reload`, and emit
    // `resources_discover` with reason `reload`. Rolebox relies on that
    // lifecycle to dispose its runtime and reinitialize from disk; the role
    // switcher restores the session's persisted role before
    // `resources_discover`, so role-scoped skill paths refresh for the active
    // role. Not registered in child, team-member or graph-worker processes.
    if (!isChildProcess && typeof pi.registerCommand === "function") {
      pi.registerCommand("rolebox-reload", {
        description:
          "Reload Pi extensions, skills, prompts, themes and context files (refresh rolebox state and role-scoped skills)",
        handler: async (_args: string, commandCtx: unknown) => {
          const notifyError = (message: string): void => {
            try {
              for (const candidate of [extensionContext(commandCtx), extensionContext(pi.ctx)]) {
                if (candidate?.ui !== undefined && typeof candidate.ui.notify === "function") {
                  candidate.ui.notify(message, "error");
                  return;
                }
              }
            } catch (err) {
              log.debug("rolebox-reload notification failed", { error: formatError(err) });
            }
          };
          const reload = extensionField(commandCtx, "reload");
          if (typeof reload !== "function") {
            const message =
              "rolebox-reload is unavailable: this Pi host does not provide command-context reload(). " +
              "Use Pi's built-in /reload instead.";
            log.warn("rolebox-reload unavailable: command context has no reload()", {
              hasContext: extensionContext(commandCtx) !== undefined,
            });
            notifyError(message);
            return;
          }
          log.info("rolebox-reload: requesting Pi host reload");
          try {
            await (reload as (this: unknown) => Promise<void> | void).call(commandCtx);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            log.warn("rolebox-reload failed", { error: formatError(err) });
            notifyError(`rolebox-reload failed: ${detail}. Use Pi's built-in /reload to retry.`);
          }
        },
      });
      log.info("rolebox-reload command registered");
    }

    // ── /stop-loop command ─────────────────────────────────────────────
    //
    // Register a Pi slash command that cancels the active loop for the
    // current session. Uses pi.registerCommand (available since Pi 2.x).
    if (typeof pi.registerCommand === "function") {
      pi.registerCommand("stop-loop", {
        description: "Cancel the active loop for the current session",
        handler: async (_args: string, ctx: PiExtensionContext) => {
          try {
            const sessionId = extensionSessionId(ctx);
            if (sessionId) {
              await loopCoordinator.cancelNow(sessionId);
              log.info("stop-loop: cancelled loop", { sessionId });
            }
          } catch (err) {
            log.debug("stop-loop handler error", { error: formatError(err) });
          }
        },
      });
      log.info("stop-loop command registered");
    }

    // ── Loop lifecycle Pi event handlers ───────────────────────────────
    //
    // Register Pi lifecycle event hooks that manage the loop coordinator:
    // agent_settled → re-subscribe listeners for completed workers,
    // session_shutdown → cancel active loops and dispose coordinator,
    // before_agent_start → scan for [rolebox:stop-loop] marker.
    //
    // Skipped entirely in child-process mode (subtask S2): a spawned Pi
    // subagent owns a fresh LoopCoordinator with no parent loops to manage —
    // wiring these handlers would re-run parent-side loop lifecycle
    // machinery on top of the --append-system-prompt it already received.
    if (!isChildProcess && typeof pi.on === "function") {
      const loopSessionIdOf = (event: unknown, ctx: unknown): string | undefined =>
        extensionEventSessionId(isExtensionRecord(event) ? event : {}, ctx) ??
        hostState.sessionId();

      // session_start: resubscribe only the current session's persisted loops.
      pi.on("session_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          const sessionId = loopSessionIdOf(event, ctx);
          if (!sessionId) return;
          await loopCoordinator.reSubscribeListeners(sessionId);
          log.debug("session_start: loop listeners re-subscribed", { sessionId });
        } catch (err) {
          log.debug("session_start loop handler error", { error: formatError(err) });
        }
      });

      // agent_settled: fires after agent finishes and no retry/compaction
      // is pending. Use this to recover loops whose workers completed
      // while the agent was busy streaming or processing.
      pi.on("agent_settled" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          const sessionId = loopSessionIdOf(event, ctx);
          if (!sessionId) return;
          await loopCoordinator.reSubscribeListeners(sessionId);
          log.debug("agent_settled: loop listeners re-subscribed", { sessionId });
        } catch (err) {
          log.debug("agent_settled loop handler error", { error: formatError(err) });
        }
      });

      // session_shutdown: fires when the extension runtime is torn down
      // (quit, reload, new session, resume, fork). Cancel any active loop
      // bound to this session, then dispose the coordinator to release
      // all resources.
      pi.on("session_shutdown" satisfies PiEventType, async (_event: unknown, ctx: unknown) => {
        try {
          const sessionId = extensionSessionId(ctx) ?? hostState.sessionId();
          if (sessionId) {
            await loopCoordinator.cancelNow(sessionId);
            log.debug("session_shutdown: cancelled loop", { sessionId });
          }
          loopCoordinator.dispose();
          if (hookPipeline.state.activeLoopManager === loopCoordinator) {
            hookPipeline.state.activeLoopManager = undefined;
          }
        } catch (err) {
          log.debug("session_shutdown loop handler error", { error: formatError(err) });
        }
      });

      log.info("Loop lifecycle event handlers wired");
    }

    // ── 7. Agent system prompt injection ────────────────────────────────
    //
    // Before Pi starts an agent, advertise only top-level teammates plus the
    // bounded memory blocks (session focus and relevant-memory recall).
    //
    // In child-process mode the spawned subagent already received its dispatch
    // prompt via --append-system-prompt — re-injecting available_roles /
    // available_functions would duplicate the parent-side prompt machinery.
    // The one registration still runs the memory-only transform there so a
    // child role's `memory` configuration and authorized memory tools are
    // respected.
    if (typeof pi.on === "function") {
      pi.on("before_agent_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          captureHostState(event, ctx);
          interactiveSession?.observe("before_agent_start", event, ctx);
          const eventRecord: Record<string, unknown> =
            typeof event === "object" && event !== null ? event as Record<string, unknown> : {};
          const ctxRecord = typeof ctx === "object" && ctx !== null
            ? ctx as Record<string, unknown>
            : typeof pi.ctx === "object" && pi.ctx !== null
              ? pi.ctx as Record<string, unknown>
              : undefined;
          if (isChildProcess) {
            if (resolvedRoles.length === 0 || !piHookPipeline) return;
            const currentPrompt = extensionString(eventRecord, "systemPrompt") ?? "";
            const augmented = await runPiMemoryTransform(
              {
                event: eventRecord,
                ctx: ctxRecord,
                activeAgent,
                memory: memoryRuntime,
              },
              piHookPipeline.state,
              piHookPipeline.deps,
            );
            return { systemPrompt: augmented ?? currentPrompt };
          }
          // The single before_agent_start registration handles both concerns
          // in the historical order: stop-loop marker first, then prompt
          // augmentation. A second registration would make ordering implicit.
          const marker = "[rolebox:stop-loop]";
          const systemPrompt = extensionString(eventRecord, "systemPrompt") ?? "";
          const userPrompt = extensionString(eventRecord, "prompt") ?? "";
          if (systemPrompt.includes(marker) || userPrompt.includes(marker)) {
            const sessionId = extensionSessionId(ctx);
            if (sessionId) {
              await loopCoordinator.cancelNow(sessionId);
              log.info("stop-loop detected via before_agent_start marker", { sessionId });
            }
          }
          if (resolvedRoles.length === 0) return;

          // Follow a session workspace change into an existing team store.
          const workspace = extensionString(ctxRecord, "cwd");
          if (workspace) piTeamWiring?.restoreWorkspace(workspace);

          // Both sections are rendered by the shared block constructor, so the
          // entry hands over declarations instead of assembling markdown. The
          // id-first bullet intentionally omits the display name. The shared
          // loop_* tools are registered in the tool surface; the prompt carries
          // no separate loop-tool section.
          const agentSection = piTeamWiring?.wired
            ? [
                "",
                buildPublicAgentsBlock(resolvedRoles.map((role) => ({
                  id: role.id,
                  name: role.config.name,
                  description: role.config.description,
                }))),
                "",
              ].join("\n")
            : "";
          const currentPrompt = extensionString(eventRecord, "systemPrompt") ?? "";

          // ── S7: opencode system-transform pipeline (Pi adapter) ──────
          //
          // Run the shared handleSystemTransform pipeline (corrections,
          // available_functions, memory, active_functions + gate/transition
          // kernel, artifact consumption, graph-state block) against the Pi
          // event shape, using the S6 hook pipeline's state (so corrections
          // queued by handleChatMessage/tool hooks land in the next prompt)
          // and deps (the shared role maps + custom-hook registry). The
          // static role guidance above is preserved as baseSection — the
          // pipeline appends its blocks AFTER it. If no session id can be
          // resolved (or the transform throws), fall back to the static prompt
          // unchanged.
          let augmentedPrompt: string | undefined;
          if (piHookPipeline) {
            augmentedPrompt = await runPiSystemTransform(
              {
                event: eventRecord,
                ctx: ctxRecord,
                baseSection: agentSection,
                activeAgent,
                memory: memoryRuntime,
              },
              piHookPipeline.state,
              piHookPipeline.deps,
            );
          }

          return {
            systemPrompt: augmentedPrompt ?? currentPrompt + agentSection,
          };
        } catch (err) {
          log.debug("before_agent_start handler error", {
            error: formatError(err),
          });
          return undefined;
        }
      });

      log.info("Agent prompt injection wired");
    }

    // ── 8. Skill path contribution ──────────────────────────────────────
    //
    // Surface rolebox skill directories to Pi's resource discovery system,
    // scoped to the session's active role/agent. Pi calls `resources_discover`
    // after `session_start` on startup and reload, so the role switcher's
    // restore handler has already recorded the session's persisted role. A
    // child process seeded through ROLEBOX_ACTIVE_AGENT resolves that seeded
    // role/subagent id from the active-agent fallback. When no active role
    // resolves (no session selection, or an explicit base-agent clear), keep
    // the backward-compatible deduplicated union so base-agent profiles keep
    // seeing every registered skill directory. Role switches themselves cannot
    // push new resources until the host reloads (`/rolebox-reload` or `/reload`).

    if (typeof pi.on === "function") {
      pi.on("resources_discover" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
        try {
          const eventRecord = isExtensionRecord(event) ? event : {};
          const ctxRecord = isExtensionRecord(ctx) ? ctx : undefined;
          const explicitAgent = extensionEventAgent(eventRecord, undefined, ctxRecord);
          if (explicitAgent !== undefined) {
            return { skillPaths: registrar.getSkillPathsForAgent(explicitAgent) };
          }
          const sessionId =
            extensionEventSessionId(eventRecord, ctx) ?? hostState.sessionId();
          const activeRole = activeAgent.get(sessionId);
          const skillPaths =
            activeRole !== null && activeRole.length > 0
              ? registrar.getSkillPathsForAgent(activeRole)
              : registrar.getSkillPaths();
          return { skillPaths };
        } catch (err) {
          log.debug("resources_discover handler error", {
            error: formatError(err),
          });
          return { skillPaths: [] };
        }
      });
    }

    log.info("Skill path contribution wired");

    // Track shutdown last so the interactive-session handler never displaces
    // the entry's primary lifecycle handlers in registration order.
    if (interactiveSession && typeof pi.on === "function") {
      pi.on("session_shutdown" satisfies PiEventType, (event: unknown, ctx: unknown) => {
        try {
          interactiveSession.observe("session_shutdown", event, ctx);
        } catch (err) {
          log.debug("Interactive session observe error", {
            event: "session_shutdown",
            error: formatError(err),
          });
        }
      });
    }

    piTeamWiring.markReady();

    // ── 9. Initialization complete ─────────────────────────────────────

    // Install the rolebox-branded TUI startup header after every other
    // initialization step has succeeded, so an initialization failure or the
    // zero-resolved-roles early return above leaves Pi's built-in header
    // untouched. Pi resets extension UI on reload/session switches and emits
    // session_start again, so the header is applied per TUI session_start.
    if (!isChildProcess) {
      wirePiHeader({ pi });
      log.info("Pi TUI header wiring registered");
    }

    const agentCount = registrar.getRegisteredAgents().length;
    log.info("Pi extension initialized", {
      rolesResolved: resolved,
      agentsRegistered: agentCount,
      skillPaths: registrar.getSkillPaths().length,
    });
  } catch (err) {
    log.error("Pi extension initialization failed", formatError(err));
    // Re-throw so Pi's extension loader sees the failure.
    throw err;
  }
}
