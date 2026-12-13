import type { HookContext, HookEvent, HookFilter, HookHandlerModule } from "./custom/types.ts";

export type { HookHandlerModule } from "./custom/types.ts";

/** Whether a hook filter admits this event/input pair. */
export function hookFilterMatches(
  filter: HookFilter | undefined,
  event: HookEvent,
  input: unknown,
): boolean {
  if (!filter) return true;
  if (filter.tools && (event === "tool.execute.before" || event === "tool.execute.after")) {
    const toolInput = input as { tool?: unknown } | undefined;
    // With a tools filter present, a missing/non-string discriminator cannot
    // prove the hook applies: fail closed instead of letting malformed input
    // bypass the filter.
    if (typeof toolInput?.tool !== "string" || !filter.tools.includes(toolInput.tool)) return false;
  }
  if (filter.eventTypes && event === "event") {
    const eventInput = input as { type?: unknown } | undefined;
    if (typeof eventInput?.type !== "string" ||
      !filter.eventTypes.some((type) => type === eventInput.type)) return false;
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
    const list = this.byEvent.get(event);
    return list ? [...list] : [];
  }

  clear(): void {
    this.byEvent.clear();
  }
}
