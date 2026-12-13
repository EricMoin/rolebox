import type { CanonicalEventType } from "../platform/types.ts";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("event-bus");

/** Payload shared by every `event:<canonicalType>` channel emitted by HookService. */
export interface CanonicalBusEventPayload {
  readonly sessionID: string;
  readonly agent?: string | undefined;
  readonly properties?: Record<string, unknown> | undefined;
}

/** Payload for `hook:chat.message`. */
export interface HookChatMessagePayload {
  readonly sessionID: string;
  readonly agent?: string | undefined;
}

/** Payload for `hook:tool.execute.before`. */
export interface HookToolBeforePayload {
  readonly tool: string;
  readonly sessionID: string;
  readonly callID: string;
  readonly args?: unknown;
}

/** Payload for `service.permanently_degraded`. */
export interface ServicePermanentlyDegradedPayload {
  readonly name: string;
  readonly diagnostics?: string | undefined;
}

/** Patterned canonical event channel name (`event:<type>`). */
export type CanonicalBusEventName = `event:${CanonicalEventType}`;

/**
 * Typed payload contract for the core service bus. Host-extensible event
 * names outside this map remain supported through the string-keyed fallback
 * contract with an `unknown` payload.
 */
export type CoreEventMap = {
  [K in CanonicalBusEventName]: CanonicalBusEventPayload;
} & {
  "hook:chat.message": HookChatMessagePayload;
  "hook:tool.execute.before": HookToolBeforePayload;
  "service.permanently_degraded": ServicePermanentlyDegradedPayload;
};

/**
 * Handler for one event payload. Known events receive their mapped payload;
 * host-extensible event names receive `unknown` at the subscription boundary.
 */
export type EventHandler<Payload = unknown> = (payload: Payload) => void | Promise<void>;

type EventHandlerFor<Events, K extends string> =
  EventHandler<K extends keyof Events ? Events[K] : unknown>;

type EventEmitArgs<Events, K extends string> = K extends keyof Events
  ? undefined extends Events[K]
    ? [payload?: Events[K]]
    : [payload: Events[K]]
  : [payload?: unknown];

type StoredEventHandler = EventHandler<unknown>;

/**
 * Lightweight publish/subscribe event bus for inter-service communication.
 * Replaces direct ad-hoc calls between services (e.g. notification hook
 * bolted onto every hook handler).
 *
 * Known core channels are typed through {@link CoreEventMap} (including the
 * patterned `event:<canonicalType>` channels); arbitrary string-keyed host
 * events still dispatch through the `unknown`-payload fallback contract so
 * listener and custom channel semantics stay unchanged.
 *
 * Handlers run sequentially in subscription order; each handler's error is
 * caught and logged, never propagated to the emitter. Each emit snapshots the
 * subscriber set first, so subscriptions added or removed during an emit only
 * affect later emits.
 */
export class EventBus<Events extends object = CoreEventMap> {
  private handlers = new Map<string, Set<StoredEventHandler>>();

  /**
   * Subscribe to an event. Known channels receive their mapped payload;
   * host-extensible names receive `unknown`. Returns an unsubscribe function.
   */
  on<K extends string>(event: K, handler: EventHandlerFor<Events, K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    // Heterogeneous subscriber storage is unavoidable on a string-keyed bus;
    // the generic signatures keep each known channel's payload type paired.
    const stored = handler as unknown as StoredEventHandler;
    set.add(stored);
    return () => this.detach(event, stored);
  }

  /** Unsubscribe a handler from an event. */
  off<K extends string>(event: K, handler: EventHandlerFor<Events, K>): void {
    this.detach(event, handler as unknown as StoredEventHandler);
  }

  private detach(event: string, handler: StoredEventHandler): void {
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(event);
  }

  /**
   * Emit an event to all subscribers. Known channels require their mapped
   * payload; host-extensible names accept an optional `unknown` payload.
   */
  async emit<K extends string>(event: K, ...args: EventEmitArgs<Events, K>): Promise<void> {
    const set = this.handlers.get(event);
    if (!set || set.size === 0) return;
    const payload: unknown = args[0];
    const snapshot = [...set];
    for (const handler of snapshot) {
      try {
        await handler(payload);
      } catch (err) {
        log.warn("Event handler failed", { event, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Remove all handlers for a specific event (or all events if no arg). */
  clear(event?: string): void {
    if (event) {
      this.handlers.delete(event);
    } else {
      this.handlers.clear();
    }
  }
}
