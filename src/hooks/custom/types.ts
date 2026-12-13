import type { Logger, ILogObj } from "../../logger.ts";
import type { RecoveryConfig } from "../../recovery/types.ts";
import type { CanonicalEventType } from "../../platform/types.ts";
import type { DispatchTaskStatus } from "../../dispatch/types.ts";

/** The lifecycle events a custom hook can listen to. */
export type HookEvent =
  | "chat.message"
  | "tool.execute.before"
  | "tool.execute.after"
  | "system.transform"
  | "event";

/** Filter criteria to limit when a hook fires. */
export interface HookFilter {
  /** Only fire for these tool names (tool.execute.before/after only) */
  tools?: readonly string[];
  /** Only fire for these event subtypes (event hook only: session.idle, session.error, etc.) */
  eventTypes?: readonly CanonicalEventType[];
}

/** A single custom hook declaration from role.yaml. */
export interface CustomHookConfig {
  name: string;
  description?: string;
  events: HookEvent[];
  module: string;
  config?: Record<string, unknown>;
  filter?: HookFilter;
  priority?: number;   // default 50, lower = earlier
  phase?: "before" | "after"; // default "after" (after built-in hooks)
}

/** The hooks block in role.yaml. */
export interface HooksBlock {
  builtin?: Record<string, boolean>;
  custom?: CustomHookConfig[];
  recovery?: RecoveryConfig;
}

export interface PromptBlock {
  tag: string;
  content: string;
}

export interface DispatchSnapshot {
  activeTaskCount: number;
  tasks: Array<{ id: string; status: DispatchTaskStatus; subagent: string }>;
}

export interface HookContext {
  hookName: string;
  config: Record<string, unknown> | undefined;
  sessionID?: string;
  agent?: string;
  /**
   * Append a guardrail correction to the active session. In lifecycle calls
   * (`onLoad`/`onDispose`) no session is bound, so the implementation is a
   * no-op.
   */
  inject: (text: string) => void;
  log: Logger<ILogObj>;

  replaceBlock?: (tag: string, newContent: string) => void;
  removeBlock?: (tag: string) => void;
  getBlocks?: () => PromptBlock[];

  getFunctionState?: (fnName: string) => unknown | undefined;
  getDispatchState?: () => DispatchSnapshot | undefined;
}

/** The event-handler module surface shared by custom and built-in hooks. */
export interface HookHandlerModule {
  onChatMessage?: (ctx: HookContext, input: { text: string }) => void | Promise<void>;
  onToolBefore?: (ctx: HookContext, input: { tool: string; args: unknown }) => void | Promise<void>;
  onToolAfter?: (ctx: HookContext, input: { tool: string; args: unknown; output: unknown }) => void | Promise<void>;
  onSystemTransform?: (ctx: HookContext, input: { system: string[] }) => void | Promise<void>;
  onEvent?: (ctx: HookContext, input: { type: string; properties?: Record<string, unknown> }) => void | Promise<void>;
}

/** The module interface that custom hook files must export. */
export interface HookModule extends HookHandlerModule {
  /** Called once when the hook is loaded (lifecycle) */
  onLoad?: (ctx: HookContext) => void | Promise<void>;
  /** Called once when the plugin disposes (lifecycle) */
  onDispose?: (ctx: HookContext) => void | Promise<void>;
}
