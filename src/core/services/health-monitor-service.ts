import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { createSubLogger } from "../../logger.ts";
import { logEvent } from "../../log/index.ts";
import type { ServiceSupervisor } from "../service-supervisor.ts";

/** Minimal interface for accessing the supervisor through PluginCore. */
interface CoreWithSupervisor {
  getSupervisor(): ServiceSupervisor;
}

const log = createSubLogger("health-monitor");

const DEFAULT_INTERVAL_MS = 30_000; // 30 seconds

export class HealthMonitorService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.healthMonitor;
  // No service dependency: monitoring must keep running even when another
  // service (e.g. hook-service) is degraded or skipped. Composition registers
  // this service last, so it still initializes after the rest of the graph.
  readonly dependencies: readonly ServiceName[] = [];

  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private checkInFlight: Promise<void> | undefined;
  private ctx?: PluginContext;
  private disabled = false;
  private stopped = true;

  async init(ctx: PluginContext): Promise<void> {
    // Re-init starts a fresh generation; clear any previous timer first so a
    // repeated init cannot leak an interval or inherit a stale disabled flag.
    this.clearTimer();
    this.ctx = ctx;
    this.stopped = false;
    this.disabled = false;

    // Check env var: ROLEBOX_HEALTH_CHECK=false disables health monitoring
    if (process.env.ROLEBOX_HEALTH_CHECK === "false" || process.env.ROLEBOX_HEALTH_CHECK === "0") {
      this.disabled = true;
      this.stopped = true;
      log.info("Health monitoring disabled by env var");
      return;
    }

    const intervalMs = this.parseInterval();
    this.intervalTimer = setInterval(() => {
      this.kickCheck();
    }, intervalMs);
    if (this.intervalTimer && typeof this.intervalTimer === "object" && "unref" in this.intervalTimer) {
      this.intervalTimer.unref();
    }

    log.info("Health monitor started", { intervalMs });
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    this.ctx = undefined;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  /**
   * One scheduled tick. A slow pass (for example a long supervised restart)
   * keeps holding the in-flight promise, so later timer ticks are skipped
   * instead of re-entering and restarting the same service concurrently.
   */
  private kickCheck(): void {
    if (this.stopped || this.checkInFlight) return;
    const ctx = this.ctx;
    if (!ctx) return;
    this.checkInFlight = this.checkAll(ctx)
      .catch((err) => {
        log.warn("Health check pass failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.checkInFlight = undefined;
      });
  }

  health(): ServiceHealth {
    if (this.disabled) return { status: "healthy", detail: "disabled" };
    if (!this.intervalTimer) return { status: "degraded", detail: "timer not running" };
    return { status: "healthy" };
  }

  private parseInterval(): number {
    const raw = process.env.ROLEBOX_HEALTH_CHECK_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (Number.isNaN(n) || n <= 0) return DEFAULT_INTERVAL_MS;
    return n;
  }

  private async checkAll(ctx: PluginContext): Promise<void> {
    const services = ctx.core.getServices();
    for (const [name, svc] of services) {
      if (this.stopped) return;
      // Skip self to avoid recursive restart
      if (name === this.name) continue;
      // Skip services without health()
      if (typeof svc.health !== "function") continue;

      let result: ServiceHealth;
      try {
        result = svc.health();
      } catch (err) {
        result = {
          status: "unhealthy",
          detail: `health() threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      log.debug("Health check", {
        service: name,
        status: result.status,
        ...(result.detail ? { detail: result.detail } : {}),
      });

      // Degraded: log detail, do not trigger restart
      if (result.status === "degraded") {
        log.info("Service is degraded (no restart triggered)", {
          service: name,
          detail: result.detail,
        });
        continue;
      }

      // Unhealthy: delegate restart decision to ServiceSupervisor
      if (result.status === "unhealthy") {
        logEvent("health-monitor.service-unhealthy", {
          service: name,
          detail: result.detail,
        });

        try {
          const supervisor = (ctx.core as unknown as CoreWithSupervisor).getSupervisor();
          await supervisor.tryRestart(name);
          if (this.stopped) return;

          const state = supervisor.getStatus(name);
          if (state.status === "permanently_degraded") {
            logEvent("health-monitor.service-degraded", {
              service: name,
              detail: result.detail,
            });
            await ctx.bus.emit("service.permanently_degraded", {
              name,
              diagnostics: result.detail,
            });
          }
        } catch (err) {
          logEvent("health-monitor.supervisor-error", {
            service: name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
}
