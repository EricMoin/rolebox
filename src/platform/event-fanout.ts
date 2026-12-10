/**
 * Shared canonical event fan-out for platform event bridges.
 *
 * Every adapter's bridge exposes the same IEventBridge subscription/emission
 * semantics: general handlers first, then type-specific handlers, each awaited
 * in subscription order, every rejection collected and rethrown as one
 * AggregateError after all handlers settle. Host adapters only own event
 * normalization and host wiring.
 */

import type {
  CanonicalEvent,
  CanonicalEventHandler,
  CanonicalEventType,
} from "./ports/event-bridge.ts";

export class CanonicalEventFanout {
  private readonly handlers: Set<CanonicalEventHandler> = new Set();
  private readonly typeHandlers: Map<CanonicalEventType, Set<CanonicalEventHandler>> = new Map();

  /** @param label Bridge name used in AggregateError messages. */
  constructor(private readonly label: string) {}

  on(handler: CanonicalEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onType(type: CanonicalEventType, handler: CanonicalEventHandler): () => void {
    let handlers = this.typeHandlers.get(type);
    if (!handlers) {
      handlers = new Set();
      this.typeHandlers.set(type, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.typeHandlers.delete(type);
      }
    };
  }

  async emit(event: CanonicalEvent): Promise<void> {
    const errors: unknown[] = [];
    for (const handler of this.handlers) {
      try {
        await handler(event);
      } catch (err) {
        errors.push(err);
      }
    }
    const typeHandlerSet = this.typeHandlers.get(event.type);
    if (typeHandlerSet) {
      for (const handler of typeHandlerSet) {
        try {
          await handler(event);
        } catch (err) {
          errors.push(err);
        }
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `${this.label}.emit: ${errors.length} handler(s) failed for event "${event.type}"`,
      );
    }
  }
}
