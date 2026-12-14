/**
 * Durable team-session wiring for the dsh entry.
 *
 * Extracted from `src/entries/dsh.ts` with identical boot gating, role
 * resolution, workspace restore, session subscriptions, worker/tool permission
 * checks and shutdown behavior. The entry owns the plugin lifecycle; this
 * module owns the team runtime cache and the team tool surface.
 *
 * @module
 */

import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../types.ts";
import type { Logger } from "../../../../logger.ts";
import type { ResolvedRole } from "../../../../types.ts";
import type { DshAgentRegistrar } from "../roles/agent-registrar.ts";
import type { ActiveRoleStore } from "../roles/active-role-store.ts";
import type { ActiveRoleRef } from "../roles/role-switcher.ts";
import { DshTeamSessionAdapter, type DshTeamSessionAdapterOptions } from "../session/team-session.ts";
import { readDshExecutionEvents } from "../execution/graph-observation.ts";
import { probeAgentPresets, probeWorkspaceRegistry, type DshAgentRegistryLike } from "./context-probes.ts";
import { readHostAgentDefaults } from "./service-probes.ts";
import { resolveDshSessionContext, type DshContextOptions } from "../context/session-context.ts";
import { dshAgentPreset } from "../preset-discovery.ts";
import { readDshSessionEvents } from "../session/session-events.ts";
import { TeamRuntime } from "../../../../team/runtime.ts";
import { createTeamTools } from "../../../../team/tools.ts";
import { resolveTeamAgentOptions, type TeamAgentOptions } from "../../../../team/agent-options.ts";
import type { DshPluginContext } from "./plugin-contract.ts";
import type { DshWorkerAgent } from "../execution/graph-worker-types.ts";
import type { DshSessionStoreLike } from "../session/session.ts";

/** Structural worker-boundary check used by team callers. */
export interface DshTeamWorkerBoundary {
  isWorker(agent?: DshWorkerAgent): boolean;
}

export interface DshTeamWiringDeps {
  readonly ctx: DshPluginContext;
  readonly log: Logger;
  readonly registrar: DshAgentRegistrar;
  readonly resolvedRoles: ResolvedRole[];
  readonly activeRole: ActiveRoleRef;
  readonly activeRoleStore: Pick<ActiveRoleStore, "saveSync">;
  readonly actingRole: (sessionId: string) => string | null;
  readonly refreshSkillCatalog: () => void;
  readonly contextOptions: DshContextOptions;
  readonly workerBoundary: DshTeamWorkerBoundary | undefined;
  readonly currentAgentRegistry: () => DshAgentRegistryLike | undefined;
  /** Whether the session-level role prompt seam registered successfully. */
  readonly rolePromptWired: boolean;
  /** Probed `sessionPersistence` service (optional). */
  readonly sessionPersistence: unknown;
}

export interface DshTeamWiring {
  /** Durable peer teams are available only with resumable agents and role prompts. */
  readonly wired: boolean;
  /** Team tool definitions (empty when the host lacks required capabilities). */
  readonly tools: Record<string, CanonicalToolDef>;
  /** True once the entry's disposer has started team shutdown. */
  isStopping(): boolean;
  /** Enter shutdown: refuse new runtimes and fail team tool calls loud. */
  markStopping(): void;
  /** Release the team session event subscriptions. */
  stopSubscriptions(): void;
  /** Per-runtime shutdown work (runtime.dispose then session.dispose). */
  disposeRuntimes(): Promise<unknown>[];
  /** Drop cached runtimes after disposal. */
  clearRuntimes(): void;
  /** Mark boot ready and start runtimes created during boot recovery. */
  markReady(): void;
  /** Bounded evidence for every live team runtime. */
  observe(): import("../../../../team/runtime-observe.ts").TeamRuntimeObservation[];
  /** True while any live team has pending managed-member work. */
  pendingWork(): boolean;
}

/** Build and mount the dsh entry's durable team-session wiring. */
export function createDshTeamWiring(deps: DshTeamWiringDeps): DshTeamWiring {
  const {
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
  } = deps;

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

  let agentLoop: { createAgent?: unknown; resume?: unknown } | undefined;
  try {
    agentLoop = ctx.get("agentLoop") as typeof agentLoop;
  } catch (error) {
    log.warn("optional agentLoop service probe failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const currentTeamAgents = () =>
    currentAgentRegistry() as DshTeamSessionAdapterOptions["agents"] | undefined;
  const persistence = sessionPersistence as { open?: unknown; inspect?: unknown } | undefined;
  const teamAgentsAtBoot = currentTeamAgents();
  // Durable team tools are registered conditionally at boot; a service that
  // mounts later cannot add them retroactively, so this remains a boot gate.
  const teamWired = rolePromptWired && typeof ctx.tools.guard === "function" && typeof ctx.sessions.flush === "function" &&
    typeof teamAgentsAtBoot?.create === "function" && typeof teamAgentsAtBoot?.resume === "function" &&
    typeof agentLoop?.createAgent === "function" && typeof agentLoop?.resume === "function" &&
    (typeof persistence?.open === "function" || typeof persistence?.inspect === "function");
  if (!teamWired) {
    log.warn(
      "Durable DSH team sessions disabled — required host capabilities were not mounted at boot",
      {
        rolePromptWired,
        toolGuard: typeof ctx.tools.guard === "function",
        sessionsFlush: typeof ctx.sessions.flush === "function",
        agents: typeof teamAgentsAtBoot?.create === "function" && typeof teamAgentsAtBoot?.resume === "function",
        agentLoop: typeof agentLoop?.createAgent === "function" && typeof agentLoop?.resume === "function",
        sessionPersistence: typeof persistence?.open === "function" || typeof persistence?.inspect === "function",
      },
    );
  }
  let teamStopping = false;
  let teamReady = false;
  const teamRuntimes = new Map<string, { runtime: TeamRuntime; session: DshTeamSessionAdapter }>();
  const teamSubscriptions: Array<() => void> = [];

  function teamRuntime(directory: string) {
    if (teamStopping) throw new Error("Team runtime is shutting down");
    const teamAgents = currentTeamAgents();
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
          // Failed peer creation rolls the unpublished binding back so no
          // stale role survives in memory, the sidecar, or the skill catalog.
          return () => {
            if (activeRole.get(sessionId) !== roleId) return;
            activeRole.set(sessionId, null);
            activeRoleStore.saveSync(activeRole.snapshot());
            refreshSkillCatalog();
          };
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
          const live = currentAgentRegistry()?.get(sessionId);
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
    const live = currentAgentRegistry()?.get(context.sessionID);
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

  return {
    wired: teamWired,
    tools: teamTools,
    isStopping: () => teamStopping,
    markStopping: () => {
      teamStopping = true;
    },
    stopSubscriptions: () => {
      for (const stop of teamSubscriptions) stop();
      teamSubscriptions.length = 0;
    },
    disposeRuntimes: () => [...teamRuntimes.values()].map(async entry => {
      try {
        await entry.runtime.dispose();
      } finally {
        await entry.session.dispose();
      }
    }),
    clearRuntimes: () => {
      teamRuntimes.clear();
    },
    markReady: () => {
      teamReady = true;
      for (const { runtime } of teamRuntimes.values()) runtime.start();
    },
    observe: () => {
      const observed: import("../../../../team/runtime-observe.ts").TeamRuntimeObservation[] = [];
      for (const { runtime } of teamRuntimes.values()) {
        try { observed.push(...runtime.observe()); }
        catch (error) {
          log.warn("dsh team observation failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return observed;
    },
    pendingWork: () => {
      for (const { runtime } of teamRuntimes.values()) {
        try { if (runtime.pendingWork()) return true; }
        catch (error) {
          log.warn("dsh team pending-work probe failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return false;
    },
  };
}
