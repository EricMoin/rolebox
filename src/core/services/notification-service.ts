import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import type { EventBus } from "../event-bus.ts";
import { NotificationManager } from "../../notifications/manager.ts";
import { createNotificationManager } from "../../notifications/setup.ts";

export class NotificationService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.notification;
  readonly dependencies: readonly ServiceName[] = [];

  private notificationManager?: NotificationManager;
  private bus?: EventBus;
  /** Unsubscribe functions returned by bus.on() — called during dispose. */
  private unsubs: Array<() => void> = [];

  async init(ctx: PluginContext): Promise<void> {
    const mgr = createNotificationManager({
      resolvedRoles: ctx.resolvedRoles,
      client: ctx.session,
      dir: ctx.directory,
    });
    this.notificationManager = mgr;

    // Subscribe to lifecycle events instead of ad-hoc hook mounting
    this.bus = ctx.bus;

    this.unsubs.push(
      this.bus.on("hook:chat.message", (payload: { sessionID: string; agent?: string }) => {
        try { mgr.handleChatMessage(payload.sessionID, payload.agent); } catch { /* best effort */ }
      }),
    );

    this.unsubs.push(
      this.bus.on("hook:tool.execute.before", (payload: { tool: string; sessionID: string; callID: string; args?: unknown }) => {
        try { mgr.handleToolBefore(payload.sessionID, payload.tool, payload.args); } catch { /* best effort */ }
      }),
    );

    this.unsubs.push(
      this.bus.on("event:session.idle", (payload: { sessionID: string; agent?: string }) => {
        try { mgr.scheduleIdle(payload.sessionID, payload.agent); } catch { /* best effort */ }
      }),
    );

    this.unsubs.push(
      this.bus.on("event:session.error", (payload: { sessionID: string; agent?: string }) => {
        try { mgr.handleSessionError(payload.sessionID, payload.agent); } catch { /* best effort */ }
      }),
    );

    this.unsubs.push(
      this.bus.on("event:session.deleted", (payload: { sessionID: string }) => {
        try { mgr.handleSessionDeleted(payload.sessionID); } catch { /* best effort */ }
      }),
    );

    this.unsubs.push(
      this.bus.on("event:message.updated", (payload: { sessionID: string; agent?: string }) => {
        try { mgr.handleMessageUpdated(payload.sessionID, payload.agent); } catch { /* best effort */ }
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
