/** Rendering of one durable graph notification into the waking system reminder. */
import type { GraphNotification } from "./graph-notification-types.ts";

export function graphNotificationText(notification: GraphNotification): string {
  const marker = notification.kind === "complete" ? "[GRAPH COMPLETE]" : "[GRAPH BLOCKED]";
  return `<system-reminder>\n${marker}\n${JSON.stringify({
    notification_id: notification.id, graph_id: notification.graphId, run_id: notification.runId,
    status: notification.kind, node_id: notification.nodeId, reason: notification.reason.slice(0, 1200),
  })}\nRead graph_status(${JSON.stringify({ graph_id: notification.graphId, run_id: notification.runId, format: "json" })}) ` +
    "for the committed result and any remaining external work. Continue the task or report the result to the user.\n</system-reminder>";
}
