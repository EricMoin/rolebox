/**
 * Public facade of durable graph notifications.
 *
 * Notice derivation (`graphRunNotices`), rendering (`graphNotificationText`),
 * durable delivery envelope decoding (`readDelivery`) and the delivery engine
 * (`GraphNotifications`) live in their focused sibling modules; every public
 * export stays reachable from this module.
 */
export type {
  GraphNotification,
  GraphNotificationOptions,
} from "./graph-notification-types.ts";
export { graphRunNotices } from "./graph-run-notices.ts";
export { graphNotificationText } from "./graph-notification-render.ts";
export { GraphNotifications } from "./graph-notification-delivery.ts";
