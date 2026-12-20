/**
 * Pi graph notification sender: suppresses a durable notification when a
 * graph_wait for the same session/graph is active or already returned the
 * terminal (complete/stopped) result. Returning `true` marks the durable
 * effect done so it is not retried; other sessions, non-terminal attention
 * results and non-waited graphs go through the shared sender.
 *
 * @module
 */

import type { GraphNotification } from "../../../../graph/application/graph-notifications.ts";
import { createGraphNotificationSender } from "../../../graph-notifications.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";

/** Waiter surface the sender consults. */
export interface PiGraphNotificationWaiter {
  isWaiting(graphId: string, sessionId?: string): boolean;
  wasDeliveredByWait?(graphId: string, sessionId: string, runId: string): boolean;
}

export interface CreatePiGraphNotificationSenderOptions {
  readonly client: Pick<ISessionClient, "prompt">;
  readonly canDeliver?: (sessionId: string) => boolean;
  readonly waiter: PiGraphNotificationWaiter;
  readonly onSuppressed?: (notification: GraphNotification) => void;
}

export function createPiGraphNotificationSender(
  options: CreatePiGraphNotificationSenderOptions,
): (notification: GraphNotification) => Promise<boolean> {
  const send = createGraphNotificationSender(options.client, options.canDeliver);
  return async (notification: GraphNotification): Promise<boolean> => {
    const active = options.waiter.isWaiting(
      notification.graphId,
      notification.sessionId,
    );
    const delivered =
      options.waiter.wasDeliveredByWait?.(
        notification.graphId,
        notification.sessionId,
        notification.runId,
      ) === true;
    if (active || delivered) {
      options.onSuppressed?.(notification);
      return true;
    }
    return send(notification);
  };
}
