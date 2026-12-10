import type { CanonicalEventType } from "../platform/types.ts";
import type { HookContext, HookEvent } from "./custom/types.ts";

export interface HookFilterLike {
  tools?: readonly string[];
  eventTypes?: readonly string[];
}

export interface HookHandlerModule {
  onChatMessage?: (ctx: HookContext, input: { text: string }) => void | Promise<void>;
  onToolBefore?: (ctx: HookContext, input: { tool: string; args: unknown }) => void | Promise<void>;
  onToolAfter?: (ctx: HookContext, input: { tool: string; args: unknown; output: unknown }) => void | Promise<void>;
  onSystemTransform?: (ctx: HookContext, input: { system: string[] }) => void | Promise<void>;
  onEvent?: (ctx: HookContext, input: { type: string; properties?: Record<string, unknown> }) => void | Promise<void>;
}

/** Whether a hook filter admits this event/input pair. */
export function hookFilterMatches(
  filter: HookFilterLike | undefined,
  event: HookEvent,
  input: unknown,
): boolean {
  if (!filter) return true;
  if (filter.tools && (event === "tool.execute.before" || event === "tool.execute.after")) {
    const toolInput = input as { tool?: string } | undefined;
    if (toolInput?.tool && !filter.tools.includes(toolInput.tool)) return false;
  }
  if (filter.eventTypes && event === "event") {
    const eventInput = input as { type?: string } | undefined;
    const eventTypes: readonly string[] = filter.eventTypes as readonly CanonicalEventType[];
    if (eventInput?.type && !eventTypes.includes(eventInput.type)) return false;
  }
  return true;
}

/** Invoke the handler method for one hook event. */
export async function dispatchHookHandler(
  module: HookHandlerModule,
  event: HookEvent,
  ctx: HookContext,
  input: unknown,
): Promise<void> {
  switch (event) {
    case "chat.message":
      await module.onChatMessage?.(ctx, input as { text: string });
      break;
    case "tool.execute.before":
      await module.onToolBefore?.(ctx, input as { tool: string; args: unknown });
      break;
    case "tool.execute.after":
      await module.onToolAfter?.(ctx, input as { tool: string; args: unknown; output: unknown });
      break;
    case "system.transform":
      await module.onSystemTransform?.(ctx, input as { system: string[] });
      break;
    case "event":
      await module.onEvent?.(ctx, input as { type: string; properties?: Record<string, unknown> });
      break;
  }
}

/** Shared event → hooks index used by custom and built-in hook registries. */
export class HookEventIndex<T> {
  private readonly byEvent = new Map<HookEvent, T[]>();

  add(event: HookEvent, item: T): void {
    const list = this.byEvent.get(event);
    if (list) list.push(item);
    else this.byEvent.set(event, [item]);
  }

  get(event: HookEvent): readonly T[] {
    return this.byEvent.get(event) ?? [];
  }

  entries(): Array<[HookEvent, T[]]> {
    return [...this.byEvent.entries()];
  }

  clear(): void {
    this.byEvent.clear();
  }
}
