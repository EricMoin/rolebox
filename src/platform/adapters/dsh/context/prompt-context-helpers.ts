/**
 * Shared structural helpers for reading the DSH system-prompt context.
 *
 * The session-focus and memory-recall providers resolve the session id, the
 * acting agent, the session handle, registered tool names and the canonical
 * tool alias map through the same tolerant rules; keeping them here makes the
 * two context blocks agree on every fallback.
 */

import type { DshContextAgent, DshContextOptions } from "./session-context.ts";
import type { DshSystemPromptContext } from "./system-prompt.ts";

/**
 * Resolve the session id from a dsh prompt context, skipping empty strings.
 *
 * Every prompt contribution (role/context/focus/memory/recall) uses this one
 * rule: the explicit dsh `sessionID`, then the explicit rolebox `sessionId`,
 * then `agent.id` (the real harness context carries `{ agent, scope }` with
 * the agent as session). An empty string never shadows a later spelling.
 */
export function promptSessionId(ctx: DshSystemPromptContext): string | undefined {
  if (typeof ctx.sessionID === "string" && ctx.sessionID) return ctx.sessionID;
  if (typeof ctx.sessionId === "string" && ctx.sessionId) return ctx.sessionId;
  if (typeof ctx.session?.id === "string" && ctx.session.id) return ctx.session.id;
  if (typeof ctx.agent?.id === "string" && ctx.agent.id) return ctx.agent.id;
  return undefined;
}

/**
 * Compatibility alias for {@link promptSessionId}; kept for existing importers
 * now that the system-prompt adapter shares the same resolution rule.
 */
export function explicitPromptSessionId(ctx: DshSystemPromptContext): string | undefined {
  return promptSessionId(ctx);
}

/**
 * Resolve the agent for a prompt context: the model-facing agent, the assembly
 * scope when it is an object, or a minimal id-only agent.
 */
export function promptAgent(ctx: DshSystemPromptContext, sessionId: string): DshContextAgent {
  const candidate = ctx.agent ?? ctx.scope;
  if (typeof candidate === "object" && candidate !== null) return candidate as DshContextAgent;
  return { id: sessionId };
}

/** Session id plus resolved agent for a prompt context, or undefined without one. */
export interface DshPromptScope {
  readonly sessionId: string;
  readonly agent: DshContextAgent;
}

/** Resolve the session id and agent together using the tolerant prompt rules. */
export function promptScope(ctx: DshSystemPromptContext): DshPromptScope | undefined {
  const sessionId = promptSessionId(ctx);
  if (!sessionId) return undefined;
  return { sessionId, agent: promptAgent(ctx, sessionId) };
}

/** Resolve the host's session object, tolerating a resolver that throws. */
export function sessionOf(
  context: DshContextOptions,
  sessionId: string,
): DshContextAgent["session"] {
  try {
    return context.session(sessionId);
  } catch {
    return undefined;
  }
}

/** Registered tool names for the acting agent, tolerating a resolver that throws. */
export function registeredTools(
  context: DshContextOptions,
  agent: DshContextAgent,
): ReadonlySet<string> {
  try {
    return new Set(context.tools(agent));
  } catch {
    return new Set<string>();
  }
}

/** The host's canonical → registered tool-name map (empty when absent). */
export function toolAliases(context: DshContextOptions): ReadonlyMap<string, string> {
  try {
    return context.names?.() ?? new Map<string, string>();
  } catch {
    return new Map<string, string>();
  }
}

/** Resolve a tool's ACTUAL registered name. */
export function toolName(names: ReadonlyMap<string, string>, name: string): string {
  return names.get(name) ?? name;
}
