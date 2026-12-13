import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { NotificationManager } from "../../notifications/manager.ts";
import { createNotificationManager } from "../../notifications/setup.ts";

export class NotificationService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.notification;
  readonly dependencies: readonly ServiceName[] = [];

  private notificationManager?: NotificationManager;
  /** Unsubscribe functions returned by bus.on() — called during dispose. */
  private unsubs: Array<() => void> = [];

  async init(ctx: PluginContext): Promise<void> {
    // A re-init without an explicit dispose must not leave the previous
    // generation's manager/subscriptions alive alongside the new ones.
    await this.dispose();
    const mgr = createNotificationManager({
      resolvedRoles: ctx.resolvedRoles,
      client: ctx.session,
      dir: ctx.directory,
    });
    this.notificationManager = mgr;

    // Subscribe to lifecycle events instead of ad-hoc hook mounting. The
    // core EventMap pins every payload type; handler failures stay isolated.
    const guard = (action: () => void): void => {
      try { action(); } catch { /* best effort */ }
    };
    this.unsubs.push(
      ctx.bus.on("hook:chat.message", (payload) => {
        guard(() => { mgr.handleChatMessage(payload.sessionID, payload.agent); });
      }),
      ctx.bus.on("hook:tool.execute.before", (payload) => {
        guard(() => { mgr.handleToolBefore(payload.sessionID, payload.tool, payload.args); });
      }),
      ctx.bus.on("event:session.idle", (payload) => {
        guard(() => { mgr.scheduleIdle(payload.sessionID, payload.agent); });
      }),
      ctx.bus.on("event:session.error", (payload) => {
        guard(() => { mgr.handleSessionError(payload.sessionID, payload.agent); });
      }),
      ctx.bus.on("event:session.deleted", (payload) => {
        guard(() => { mgr.handleSessionDeleted(payload.sessionID); });
      }),
      ctx.bus.on("event:message.updated", (payload) => {
        guard(() => { mgr.handleMessageUpdated(payload.sessionID, payload.agent); });
      }),
    );
  }

  async dispose(): Promise<void> {
    // Unsubscribe all bus handlers owned by this service
    for (const unsub of this.unsubs) {
      try { unsub(); } catch { /* best effort */ }
    }
    this.unsubs = [];
    try { await this.notificationManager?.dispose(); } catch { /* best effort */ }
  }

  getNotificationManager(): NotificationManager | undefined {
    return this.notificationManager;
  }

  health(): ServiceHealth {
    if (!this.notificationManager) {
      return { status: "unhealthy", detail: "NotificationManager not initialized" };
    }
    if (this.unsubs.length === 0) {
      return { status: "degraded", detail: "bus subscriptions not established" };
    }
    return { status: "healthy" };
  }
}
