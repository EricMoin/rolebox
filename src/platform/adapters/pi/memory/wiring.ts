/**
 * Pi event wiring for memory awareness.
 *
 * Subscribes the host events that carry the CURRENT user prompt and Pi
 * compaction timestamps:
 *   - `message_start`: a user message records the turn's prompt in the shared
 *     memory runtime, so the later `before_agent_start` transform recalls for
 *     the current prompt instead of a stale previous-turn transcript read;
 *   - `session_compact`: the compaction entry's timestamp (never its summary)
 *     is recorded as a marker so session focus can ask for a refresh even when
 *     the host does not expose session entries on the next transform.
 *
 * Every handler is contained: a malformed event or throwing runtime never
 * breaks the Pi host.
 */

import { createSubLogger, formatError } from "../../../../logger.ts";
import {
  extensionEventSessionId,
  isExtensionRecord,
  subscribeExtensionEvent,
  type PiExtensionEventHost,
} from "../extension-api.ts";
import type { PiMemoryRuntime } from "./memory-runtime.ts";

const log = createSubLogger("pi-memory-wiring");

export interface WirePiMemoryEventsOptions {
  /** Structural Pi extension host (optional peer dependency). */
  pi: PiExtensionEventHost;
  /** Shared memory runtime receiving captured prompts and compaction markers. */
  memory: PiMemoryRuntime;
  /** When false, subscribe nothing (default true). */
  enabled?: boolean;
}

export interface PiMemoryEventsWiring {
  /** Remove the host subscriptions and make handlers inert. */
  unsubscribe: () => void;
}

/** Subscribe `message_start` and `session_compact` to the memory runtime. */
export function wirePiMemoryEvents(options: WirePiMemoryEventsOptions): PiMemoryEventsWiring {
  const { pi, memory, enabled = true } = options;
  const unsubscribers: Array<() => void> = [];
  let active = true;

  const contextOf = (ctx: unknown): Record<string, unknown> | undefined => {
    if (isExtensionRecord(ctx)) return ctx;
    return isExtensionRecord(pi.ctx) ? pi.ctx : undefined;
  };

  const subscribe = (eventName: string): void => {
    const result = subscribeExtensionEvent(pi, eventName, (event, ctx) => {
      if (!active) return;
      try {
        const eventRecord = isExtensionRecord(event) ? event : {};
        const context = contextOf(ctx);
        const sessionId = extensionEventSessionId(eventRecord, context);
        if (!sessionId) return;
        if (eventName === "message_start") {
          memory.noteEvent(sessionId, eventRecord);
        } else if (eventName === "session_compact") {
          memory.observeCompactionEvent(sessionId, eventRecord);
        }
      } catch (error) {
        log.debug(`${eventName} memory handler error`, { error: formatError(error) });
      }
    });
    if (!result.ok) {
      log.debug("Pi memory subscription failed", {
        event: eventName,
        error: result.error instanceof Error ? result.error.message : String(result.error),
      });
      return;
    }
    if (result.unsubscribe !== undefined) unsubscribers.push(result.unsubscribe);
  };

  if (enabled && typeof pi.on === "function") {
    subscribe("message_start");
    subscribe("session_compact");
  }

  return {
    unsubscribe: () => {
      if (!active) return;
      active = false;
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch (error) {
          log.debug("Pi memory unsubscribe failed", { error: formatError(error) });
        }
      }
    },
  };
}
