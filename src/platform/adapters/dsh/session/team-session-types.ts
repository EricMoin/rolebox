/**
 * Structural host seams and public option shapes for the dsh team-session
 * adapter. Extracted from `team-session.ts` so the adapter module keeps the
 * lifecycle implementation and these contracts stay reusable by wiring code.
 */

import type { DshSessionEventLike, DshSessionLike, DshSessionStoreLike } from "./session-types.ts";
import type { DshWorkerAgent } from "../execution/graph-worker.ts";

export interface DshTeamAgentOptions {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

/**
 * The host agent composition resolved for one team peer.
 *
 * A host that composes agents through an agent-preset registry (the DSH Web
 * profile) exposes a per-agent capability set: the preset's child plugin rows
 * supply the tools, prompt sections and loops of a new conversation. A peer is
 * created through the agent factory, which — unlike the gateway session path —
 * does not run that composition, so the adapter records the preset identity on
 * the session header and asks the host to mount it into the peer's own scoped
 * agent context before its first turn.
 */
export interface DshPeerComposition {
  /** Host preset identity written to the peer's session header and descriptor. */
  presetId: string;
  /** Mount the preset's composition into the unpublished peer's agent context. */
  mount(agentCtx: unknown): Promise<void>;
}

export interface TeamPrompt {
  id: string;
  role: "user";
  content: Array<{ type: "text"; text: string }>;
  source: { kind: "rolebox"; form: "notice"; summary: string };
}

export interface PendingMessage {
  readonly id: string;
  readonly source?: { readonly kind?: string };
  readonly content: readonly unknown[];
}

/** The live DSH agent operations required to execute a team turn. */
export interface DshTeamAgent {
  readonly id: string;
  readonly session: DshSessionLike;
  readonly status: "idle" | "running";
  readonly model?: {
    select(selection: { provider: string; model: string; reasoningEffort?: string }): void;
  };
  readonly ctx?: NonNullable<DshWorkerAgent["ctx"]> & {
    on?(event: "agent/request", listener: (payload: unknown, next: () => Promise<DshTeamAgentOptions>) => Promise<DshTeamAgentOptions>): () => void;
  };
  readonly inbox: {
    readonly nextTurn: readonly PendingMessage[];
    readonly nextStep: readonly PendingMessage[];
    remove(messageId: string): boolean;
  };
  followup(message: TeamPrompt): void;
  inject(message: TeamPrompt): void;
  cancel(cause: { kind: "hook"; reason: string }, options?: { keepInbox?: boolean }): void;
  whenIdle(): Promise<void>;
}

export interface DshTeamAgentHandle {
  agent: DshTeamAgent;
  dispose(): Promise<void>;
}

export type AgentSetup = (context: unknown, agent: DshTeamAgent) => void | Promise<void>;

/** DSH's registry delegates create/resume to the mounted agent-loop factory. */
export interface DshTeamAgents {
  get(id: string): DshTeamAgent | undefined;
  create(options: {
    sessionId: string;
    meta: { cwd: string; agentPreset?: string };
    agentOptions?: DshTeamAgentOptions;
    setup: AgentSetup;
    signal: AbortSignal;
  }): Promise<DshTeamAgentHandle>;
  resume(options: {
    resumeSessionId: string;
    agentOptions?: DshTeamAgentOptions;
    setup: AgentSetup;
    signal: AbortSignal;
  }): Promise<DshTeamAgentHandle>;
}

export interface DshTeamSessionAdapterOptions {
  directory: string;
  sessions: DshSessionStoreLike;
  agents: DshTeamAgents;
  /**
   * Bind before publication so prompt, skill and permission readers see the
   * role. May return a rollback invoked when a failed peer creation must undo
   * the binding; {@link unbindRole} covers hosts whose binder returns void.
   */
  bindRole(sessionId: string, roleId: string): void | (() => void);
  /** Clear a role binding recorded by a failed peer creation when bindRole returned no rollback. */
  unbindRole?(sessionId: string): void;
  /** Detect user role changes on resident peers without overwriting their selection. */
  roleOf?(sessionId: string): string | null | undefined;
  /**
   * Resolve a role's CURRENT spawn options. Returning `undefined` means the
   * role is unknown (or is no longer a top-level candidate); a known role with
   * no `agentOptions` has no usable provider/model.
   */
  resolveRole(roleId: string): { agentOptions?: DshTeamAgentOptions } | undefined;
  /** Read resident or persisted history without creating a live agent. */
  readExecutionEvents(id: string): Promise<readonly DshSessionEventLike[] | undefined>;
  /**
   * DSH Workspace attach seam: group the peer session under the Workspace that
   * owns the adapter's directory. Optional — a host without a Workspace
   * registry leaves the peer where the agent factory put it.
   */
  attachWorkspace?: (sessionId: string) => Promise<void>;
  /**
   * Host agent-composition seam: resolve the agent preset a peer records and
   * mounts before its first turn — the host's per-agent capability set.
   *
   * Creation uses the team's captured preset; resume uses the peer's recorded
   * preset. An absent ID selects the host default when the service is present.
   */
  composePeer?: (presetId: string | undefined, phase: "create" | "resume") => Promise<DshPeerComposition | undefined>;
}

export interface TeamSessionDescriptor {
  version: 1;
  sessionId: string;
  roleId: string;
  directory: string;
  createdAt: number;
  agentOptions?: DshTeamAgentOptions;
  /** Host agent preset this peer records and mounts; absent on preset-free hosts. */
  agentPreset?: string;
}
