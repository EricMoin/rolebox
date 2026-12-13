import type { PluginService, PluginCoreLike } from "./service.ts";
import type { ServiceName } from "./service-names.ts";
import type { PluginContext } from "./context.ts";
import { EventBus } from "./event-bus.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent } from "../log/index.ts";
import { runStartupCheck } from "../recovery/startup-check.ts";
import { stateDirFor } from "../utils/state-paths.ts";
import { ServiceSupervisor } from "./service-supervisor.ts";

export class DescriptiveCycleError extends Error {
  public readonly cycleMembers: string[];

  constructor(cycleMembers: string[]) {
    const message = `Circular dependency detected among services: [${cycleMembers.join(", ")}]`;
    super(message);
    this.name = "DescriptiveCycleError";
    this.cycleMembers = cycleMembers;
  }
}

const log = createSubLogger("plugin-core");

export class PluginCore implements PluginCoreLike {
  private services = new Map<ServiceName, PluginService>();
  private ctx?: PluginContext;
  private disposed = false;
  private disposePromise?: Promise<void>;
  private bus = new EventBus();
  private degraded = new Set<ServiceName>();
  /** Serializes init-adjacent mutations (restart/dispose) within this core. */
  private lifecycleLock: Promise<void> = Promise.resolve();

  private supervisor: ServiceSupervisor;

  constructor() {
    this.supervisor = new ServiceSupervisor(this);
  }

  registerService(svc: PluginService): void {
    if (this.services.has(svc.name)) {
      logEvent("plugin-core.registration-replaced", { service: svc.name });
    }
    this.services.set(svc.name, svc);
  }

  getService<T>(name: ServiceName): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  getServices(): ReadonlyMap<ServiceName, PluginService> {
    return this.services;
  }

  getBus(): EventBus {
    return this.bus;
  }

  isDegraded(name: ServiceName): boolean {
    return this.degraded.has(name);
  }

  getSupervisor(): ServiceSupervisor {
    return this.supervisor;
  }

  async init(ctx: PluginContext): Promise<void> {
    // A fresh init starts a fresh generation.
    this.degraded.clear();
    this.disposed = false;
    this.disposePromise = undefined;

    // Run startup consistency check once before initializing services; the
    // service layer reads this result instead of scanning/quarantining again.
    const health = runStartupCheck(ctx.directory, stateDirFor(ctx.directory));
    this.ctx = { ...ctx, bus: this.bus, startupHealth: health };
    if (health.warnings.length > 0) {
      log.info(`Startup check completed: ${health.warnings.length} warning(s)`, {
        quarantined: health.quarantined.length,
        staleLocksBroken: health.staleLocksBroken,
        orphanTmpsRemoved: health.orphanTmpsRemoved,
      });
    }

    // Topological sort by dependencies
    const ordered = this.topoSort();
    const initialized: PluginService[] = [];
    for (const svc of ordered) {
      // If any dependency is degraded, skip this service entirely
      const degradedDeps = svc.dependencies.filter(d => this.degraded.has(d));
      if (degradedDeps.length > 0) {
        logEvent("plugin-core.init-skipped", {
          service: svc.name,
          degradedDeps,
        });
        this.degraded.add(svc.name);
        continue;
      }

      log.debug("Initializing service", { name: svc.name, deps: svc.dependencies });
      try {
        await svc.init(this.ctx);
        initialized.push(svc);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // A failed init may have allocated partial resources; dispose is
        // required to be safe even when init failed.
        await this.disposeServiceBestEffort(svc);
        if (svc.critical) {
          log.fatal("Critical service init failed, aborting", { name: svc.name, error: errMsg });
          // Release every service that already initialized, newest first.
          for (let i = initialized.length - 1; i >= 0; i--) {
            await this.disposeServiceBestEffort(initialized[i]);
          }
          this.ctx = undefined;
          this.degraded.clear();
          this.disposed = true;
          // The failure cleanup already ran; a follow-up dispose() is a no-op
          // instead of disposing the same services a second time.
          this.disposePromise = Promise.resolve();
          throw err;
        }
        logEvent("plugin-core.init-failed", {
          service: svc.name,
          error: errMsg,
        });
        this.degraded.add(svc.name);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.withLifecycleLock(async () => {
      // Dispose in reverse order
      const ordered = this.topoSort();
      for (const svc of ordered.reverse()) {
        await this.disposeServiceBestEffort(svc);
      }
      this.degraded.clear();
      this.ctx = undefined;
    });
    return this.disposePromise;
  }

  /**
   * Restart a single service and all its transitive dependents.
   *
   * Two-phase and serialized: every affected service is disposed in reverse
   * topological order before any is re-initialized in forward order, so no
   * service is re-initialized while its dependents still hold its old
   * instance. Init failures mark the service degraded, skip its dependents and
   * propagate the first error; successful restarts clear the degraded flag.
   */
  async restartService(name: ServiceName): Promise<void> {
    return this.withLifecycleLock(async () => {
      if (this.disposed) {
        log.warn("restartService ignored after dispose", { service: name });
        return;
      }
      const svc = this.services.get(name);
      if (!svc) {
        logEvent("plugin-core.restart-unknown-service", { service: name });
        return;
      }
      const ctx = this.ctx;
      if (!ctx) {
        logEvent("plugin-core.restart-no-context", { service: name });
        return;
      }

      // Build reverse dependency map to compute transitive dependents
      const revDeps = new Map<ServiceName, ServiceName[]>();
      for (const [, s] of this.services) {
        for (const dep of s.dependencies) {
          const list = revDeps.get(dep);
          if (list) {
            list.push(s.name);
          } else {
            revDeps.set(dep, [s.name]);
          }
        }
      }

      // BFS to find the target + all transitive dependents
      const affected = new Set<ServiceName>([name]);
      const queue: ServiceName[] = [name];
      for (let index = 0; index < queue.length; index++) {
        for (const dependent of revDeps.get(queue[index]) ?? []) {
          if (!affected.has(dependent)) {
            affected.add(dependent);
            queue.push(dependent);
          }
        }
      }

      // Reorder affected services by the topological sort order
      const ordered = this.topoSort();
      const toRestart = ordered.filter(s => affected.has(s.name));

      // Phase 1: dispose dependents before the services they depend on.
      for (const s of [...toRestart].reverse()) {
        log.debug("Restarting service (dispose)", { name: s.name });
        try {
          await s.dispose();
        } catch (err) {
          logEvent("plugin-core.restart-dispose-failed", {
            service: s.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Phase 2: re-initialize in forward topological order.
      let firstError: unknown;
      for (const s of toRestart) {
        const degradedDeps = s.dependencies.filter(d => this.degraded.has(d));
        if (degradedDeps.length > 0) {
          logEvent("plugin-core.init-skipped", {
            service: s.name,
            degradedDeps,
          });
          this.degraded.add(s.name);
          continue;
        }
        log.debug("Restarting service (init)", { name: s.name });
        try {
          await s.init(ctx);
          this.degraded.delete(s.name);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          await this.disposeServiceBestEffort(s);
          logEvent("plugin-core.init-failed", {
            service: s.name,
            error: errMsg,
          });
          this.degraded.add(s.name);
          if (firstError === undefined) firstError = err;
        }
      }

      if (firstError !== undefined) {
        throw firstError;
      }
      log.info("Service restart complete", { target: name, restarted: toRestart.map(s => s.name) });
    });
  }

  private withLifecycleLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleLock.then(task, task);
    this.lifecycleLock = run.then(() => undefined, () => undefined);
    return run;
  }

  private async disposeServiceBestEffort(svc: PluginService): Promise<void> {
    try {
      await svc.dispose();
    } catch (err) {
      logEvent("plugin-core.dispose-failed", {
        service: svc.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private topoSort(): PluginService[] {
    const visited = new Set<ServiceName>();
    const result: PluginService[] = [];
    const visiting = new Set<ServiceName>();
    const path: ServiceName[] = [];

    const visit = (name: ServiceName) => {
      if (visited.has(name)) return;
      if (visiting.has(name)) {
        // Recover the cycle members from the current DFS path
        const cycleStart = path.indexOf(name);
        const cycleMembers = path.slice(cycleStart);
        throw new DescriptiveCycleError(cycleMembers);
      }
      visiting.add(name);
      path.push(name);
      const svc = this.services.get(name);
      if (svc) {
        for (const dep of svc.dependencies) {
          visit(dep);
        }
        result.push(svc);
      }
      path.pop();
      visiting.delete(name);
      visited.add(name);
    };

    for (const name of this.services.keys()) {
      visit(name);
    }
    return result;
  }
}
