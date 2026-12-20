/**
 * Durable team wiring for the Pi entry.
 *
 * Parent Pi process:
 *   - exposes the full `team_*` tool face backed by one shared
 *     {@link TeamRuntime} per realpath workspace;
 *   - owns reconciliation/delivery, spawning/resuming managed member child
 *     processes through {@link PiTeamSessionAdapter};
 *   - forwards canonical Pi event-bridge events (session.idle / status /
 *     error / deleted) into runtime.handleEvent;
 *   - restores existing workspace team state at boot after registration and
 *     disposes runtimes/subscriptions during session shutdown.
 *
 * Member child process:
 *   - exposes only the member-safe team tools (`team_list_roles`,
 *     `team_send_event`, `team_status`) against the shared workspace team
 *     store, using the seeded role (`ROLEBOX_ACTIVE_AGENT`) and the child's
 *     real Pi session id;
 *   - never starts a reconciliation/delivery loop, so the parent runtime
 *     remains the single delivery owner.
 *
 * Ordinary spawned dispatch children receive no team tools. Graph workers exit
 * through `registerPiGraphWorker` before this wiring exists.
 */

import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createSubLogger } from "../../../logger.ts";
import type { Logger, ILogObj } from "../../../logger.ts";
import type { IEventBridge } from "../../ports/event-bridge.ts";
import type { ISessionClient } from "../../ports/session-client.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../types.ts";
import type { ResolvedRole } from "../../../types.ts";
import { roleToolRule } from "../../role-tool-rule.ts";
import type { ActiveAgentRef } from "./roles/active-agent.ts";
import { PiProcessSessionAdapter } from "./session/process-session.ts";
import type { PiProcessAgentConfig } from "./session/process-session-types.ts";
import {
  PiTeamSessionAdapter,
  type PiTeamProcessAdapter,
} from "./session/team-session.ts";
import type { PiInteractiveSessionSeam } from "./session/interactive-session.ts";
import { TeamRuntime } from "../../../team/runtime.ts";
import { createTeamTools } from "../../../team/tools.ts";
import type { TeamRuntimeObservation } from "../../../team/runtime-observe.ts";

/** Full team tool surface for a top-level Pi session. */
export const PI_TEAM_TOOL_NAMES = [
  "team_list_roles",
  "team_create",
  "team_add",
  "team_send_event",
  "team_status",
  "team_remove",
  "team_delete",
  "team_resume",
] as const;

/**
 * Member-safe team surface for a spawned team peer. Delivery/reconciliation
 * and creator lifecycle operations stay in the parent Pi session.
 */
export const PI_TEAM_MEMBER_TOOLS = [
  "team_list_roles",
  "team_send_event",
  "team_status",
] as const;

export type PiTeamWiringMode = "parent" | "member" | "disabled";

export interface CreatePiTeamWiringDeps {
  readonly mode: PiTeamWiringMode;
  readonly log?: Logger<ILogObj>;
  readonly resolvedRoles: ResolvedRole[];
  readonly activeAgent: ActiveAgentRef;
  /** Required in parent mode; canonical Pi event bridge for team event ingestion. */
  readonly eventBridge?: IEventBridge;
  /** Resolve a role's raw model declaration through the Pi model registry/default. */
  readonly resolveModel: (raw: string) => string;
  /** Base spawned-child tool allowlist (PI_SUBAGENT_TOOLS); team tools are added. */
  readonly baseSubagentTools: readonly string[];
  /** Workspace used for boot recovery and member fallback. */
  readonly workspace?: string;
  /** Optional Pi session root for the default process adapter. */
  readonly sessionDir?: string | (() => string | undefined);
  /** Interactive top-level Pi session seam for creator auto-wake. */
  readonly interactive?: PiInteractiveSessionSeam;
  /** Test seam: replace the default PiProcessSessionAdapter. */
  readonly createProcessAdapter?: () => PiTeamProcessAdapter;
}

export interface PiTeamWiring {
  readonly wired: boolean;
  readonly memberMode: boolean;
  readonly tools: Record<string, CanonicalToolDef>;
  isStopping(): boolean;
  markStopping(): void;
  stopSubscriptions(): void;
  disposeRuntimes(): Promise<unknown>[];
  clearRuntimes(): void;
  markReady(): void;
  /** Best-effort boot/workspace recovery for a workspace team store. */
  restoreWorkspace(directory?: string): void;
  observe(): TeamRuntimeObservation[];
  pendingWork(): boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storeOnlySessionClient(): ISessionClient {
  return {
    async list() { return []; },
    async get() { return null; },
    async messages() { return []; },
    async children() { return []; },
    async todo() { return []; },
    async diff() { return []; },
    async fork() { return null; },
    async status() { return null; },
    async observeActivity() { return "unknown"; },
    async prepareResume() { return false; },
    async prompt() { return null; },
    async promptSync() { return null; },
    async create() { return null; },
    async abort() { return false; },
    async compact() { return false; },
    async forget() {},
  };
}

/** Build and mount the Pi entry's durable team wiring. */
export function createPiTeamWiring(deps: CreatePiTeamWiringDeps): PiTeamWiring {
  const {
    mode,
    resolvedRoles,
    activeAgent,
    eventBridge,
    resolveModel,
    baseSubagentTools,
  } = deps;
  const log = deps.log ?? createSubLogger("pi-team");
  const memberMode = mode === "member";
  const parentMode = mode === "parent";
  const teamWired = memberMode || (parentMode && eventBridge !== undefined);
  const fallbackWorkspace = deps.workspace ?? process.cwd();

  function canonicalWorkspace(directory: string | undefined): string {
    const raw = directory && directory.length > 0 ? directory : fallbackWorkspace;
    if (!isAbsolute(raw)) throw new Error("Team tools require an absolute session workspace");
    try {
      return realpathSync(raw);
    } catch {
      throw new Error("Team tools require an existing session workspace");
    }
  }

  const teamMemberTools = [
    ...new Set([...baseSubagentTools, ...PI_TEAM_MEMBER_TOOLS]),
  ];

  function teamRoleConfig(roleId: string): PiProcessAgentConfig | undefined {
    const role = resolvedRoles.find((candidate) => candidate.id === roleId);
    if (!role) return undefined;
    const resolvedModel = resolveModel(role.config.model ?? "default");
    const model = typeof resolvedModel === "string" ? resolvedModel.trim() : "";
    if (!model || model === "default") return undefined;
    return {
      model,
      tools: [...teamMemberTools],
      systemPrompt: role.prompt,
      memory: role.config.memory,
      toolPolicy: role.config.tools,
      teamMember: true,
    };
  }

  function memberProblem(roleId: string): string | undefined {
    const role = resolvedRoles.find((candidate) => candidate.id === roleId);
    if (!role) return `Role "${roleId}" is not a known top-level role`;
    const resolvedModel = resolveModel(role.config.model ?? "default");
    const model = typeof resolvedModel === "string" ? resolvedModel.trim() : "";
    if (!model || model === "default") {
      return `Role "${roleId}" has no usable model; set model in its role.yaml or select a model in Pi`;
    }
    return undefined;
  }

  function caller(
    context: CanonicalToolContext,
    toolName: string,
    workspace: string | undefined,
  ): { sessionID: string; roleId: string; workspace: string } {
    if (!context.sessionID) throw new Error("Team tools require a Pi session identity");
    const explicit = context.agent && context.agent.length > 0 ? context.agent : undefined;
    const roleId = explicit ?? activeAgent.get(context.sessionID) ?? "";
    const resolvedWorkspace = canonicalWorkspace(
      context.directory || context.worktree || workspace,
    );
    if (roleId.length > 0) {
      const role = resolvedRoles.find((candidate) => candidate.id === roleId);
      if (!role) {
        if (toolName === "team_list_roles") {
          return { sessionID: context.sessionID, roleId, workspace: resolvedWorkspace };
        }
        throw new Error(
          "Team tools require an active top-level role; select one for this session, or configure rolebox.defaultRole",
        );
      }
      if (roleToolRule(role.config.tools, toolName) === false) {
        throw new Error(`Tool ${toolName} is disabled for the active role`);
      }
      return { sessionID: context.sessionID, roleId, workspace: resolvedWorkspace };
    }
    if (toolName !== "team_list_roles") {
      throw new Error(
        "Team tools require an active top-level role; select one for this session, or configure rolebox.defaultRole",
      );
    }
    return { sessionID: context.sessionID, roleId: "", workspace: resolvedWorkspace };
  }

  let teamStopping = false;
  let teamReady = false;
  const teamSubscriptions: Array<() => void> = [];
  const teamRuntimes = new Map<
    string,
    { runtime: TeamRuntime; session?: PiTeamSessionAdapter }
  >();

  function createTeamRuntime(workspace: string) {
    if (teamStopping) throw new Error("Team runtime is shutting down");
    let entry = teamRuntimes.get(workspace);
    if (entry) return entry.runtime;
    const processes =
      deps.createProcessAdapter?.() ??
      new PiProcessSessionAdapter(undefined, deps.sessionDir);
    if (!parentMode || !eventBridge) {
      throw new Error("This Pi host cannot run durable team sessions");
    }
    processes.setEventBridge?.(eventBridge);
    const session = new PiTeamSessionAdapter({
      directory: workspace,
      processes,
      resolveRole: (roleId) => teamRoleConfig(roleId),
      roleOf: (id) => activeAgent.getRecorded(id),
      bindRole: (id, roleId) => {
        activeAgent.setForSession(id, roleId);
      },
      unbindRole: (id) => {
        if (activeAgent.getRecorded(id) === undefined) return;
        activeAgent.setForSession(id, null);
      },
      ...(deps.interactive === undefined ? {} : { interactive: deps.interactive }),
      ...(deps.log === undefined ? {} : { log: deps.log }),
    });
    const runtime = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session,
      roles: () => resolvedRoles,
      canPollStatus: true,
      memberProblem,
      memberAuthorized: (member) =>
        !member.sessionId ||
        session.memberAuthorized(member.sessionId, member.roleId),
    });
    entry = { runtime, session };
    teamRuntimes.set(workspace, entry);
    if (teamReady) runtime.start();
    return runtime;
  }

  function memberRuntime(workspace: string): TeamRuntime {
    if (teamStopping) throw new Error("Team runtime is shutting down");
    let entry = teamRuntimes.get(workspace);
    if (!entry) {
      const runtime = new TeamRuntime({
        directory: workspace,
        platformId: "pi",
        session: storeOnlySessionClient(),
        roles: () => resolvedRoles,
        canPollStatus: false,
      });
      entry = { runtime };
      teamRuntimes.set(workspace, entry);
    }
    return entry.runtime;
  }

  function buildTools(): Record<string, CanonicalToolDef> {
    if (!teamWired) return {};
    const allowedNames = memberMode
      ? new Set<string>(PI_TEAM_MEMBER_TOOLS)
      : new Set<string>(PI_TEAM_TOOL_NAMES);
    const source = createTeamTools((context) => {
      const workspace = canonicalWorkspace(context.directory);
      return memberMode ? memberRuntime(workspace) : createTeamRuntime(workspace);
    });
    const tools: Record<string, CanonicalToolDef> = {};
    for (const [name, tool] of Object.entries(source)) {
      if (!allowedNames.has(name)) continue;
      tools[name] = {
        ...tool,
        execute: (async (args: unknown, context: CanonicalToolContext) => {
          if (teamStopping) throw new Error("Team runtime is shutting down");
          if (!teamReady) throw new Error("Team runtime is still initializing");
          const resolved = caller(context, name, fallbackWorkspace);
          return tool.execute(args as never, {
            ...context,
            agent: resolved.roleId,
            directory: resolved.workspace,
            worktree: resolved.workspace,
          });
        }) as CanonicalToolDef["execute"],
      } satisfies CanonicalToolDef;
    }
    return tools;
  }

  function restoreWorkspace(directory?: string): void {
    if (!parentMode || !teamWired || teamStopping) return;
    const raw = directory && directory.length > 0 ? directory : fallbackWorkspace;
    if (!isAbsolute(raw)) return;
    let workspace: string;
    try {
      workspace = realpathSync(raw);
    } catch {
      return;
    }
    if (!existsSync(join(workspace, ".rolebox", "team"))) return;
    try {
      createTeamRuntime(workspace);
    } catch (error) {
      log.warn("pi team recovery failed", { error: errorText(error) });
    }
  }

  if (parentMode && teamWired && eventBridge) {
    const stop = eventBridge.on((event) => {
      if (teamStopping || !teamReady) return;
      if (
        event.type !== "session.idle" &&
        event.type !== "session.status" &&
        event.type !== "session.error" &&
        event.type !== "session.deleted"
      ) {
        return;
      }
      for (const { runtime } of teamRuntimes.values()) {
        void runtime.handleEvent(event).catch((error: unknown) => {
          log.warn("pi team event handling failed", { error: errorText(error) });
        });
      }
    });
    if (typeof stop === "function") teamSubscriptions.push(stop);
    restoreWorkspace(fallbackWorkspace);
  }

  const tools = buildTools();

  return {
    wired: teamWired,
    memberMode,
    tools,
    isStopping: () => teamStopping,
    markStopping: () => {
      teamStopping = true;
    },
    stopSubscriptions: () => {
      for (const stop of teamSubscriptions) stop();
      teamSubscriptions.length = 0;
    },
    disposeRuntimes: () =>
      [...teamRuntimes.values()].map(async (entry) => {
        try {
          await entry.runtime.dispose();
        } finally {
          await entry.session?.dispose();
        }
      }),
    clearRuntimes: () => {
      teamRuntimes.clear();
    },
    markReady: () => {
      if (teamStopping) return;
      teamReady = true;
      if (parentMode) {
        for (const { runtime } of teamRuntimes.values()) runtime.start();
      }
    },
    restoreWorkspace,
    observe: () => {
      const observed: TeamRuntimeObservation[] = [];
      for (const { runtime } of teamRuntimes.values()) {
        try {
          observed.push(...runtime.observe());
        } catch (error) {
          log.warn("pi team observation failed", { error: errorText(error) });
        }
      }
      return observed;
    },
    pendingWork: () => {
      for (const { runtime } of teamRuntimes.values()) {
        try {
          if (runtime.pendingWork()) return true;
        } catch (error) {
          log.warn("pi team pending-work probe failed", { error: errorText(error) });
        }
      }
      return false;
    },
  };
}
