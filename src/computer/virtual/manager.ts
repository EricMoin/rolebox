/**
 * Lifecycle manager for isolated off-screen virtual display sessions
 * (`kind: "xvfb"` on Linux, `kind: "vnc"` cross-platform).
 *
 * Sessions are owned by `(sessionID, worktree)`, bounded to at most four live
 * (plus in-flight) sessions per manager, serialized on per-session operation
 * queues so they never contend with the host desktop or each other, and
 * cleaned up on idle timeout or process exit.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ComputerOperationQueue } from "../queue.ts";
import {
  VncBackend,
  XvfbBackend,
  type VirtualBackendDetails,
  type VirtualDisplayBackend,
  type VirtualSessionKind,
} from "./backend.ts";
import { isLoopbackHost, VncClient, type VncTransportFactory } from "./vnc-client.ts";
import { XvfbSession } from "./xvfb-session.ts";

export type { VirtualDisplayBackend, VirtualSessionKind };

export const MAX_VIRTUAL_SESSIONS = 4;
export const DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS = 30 * 60_000;

export interface VirtualSessionOwner {
  readonly sessionID: string;
  readonly worktree: string;
}

export interface VirtualSessionSummary extends VirtualBackendDetails {
  readonly session_id: string;
  readonly kind: VirtualSessionKind;
  readonly name: string;
  readonly open: boolean;
  readonly created_at: string;
  readonly idle_timeout_ms: number;
}

export interface ManagedVirtualSession {
  readonly id: string;
  readonly kind: VirtualSessionKind;
  readonly name: string;
  readonly ownerKey: string;
  readonly createdAt: string;
  readonly idleTimeoutMs: number;
  readonly queue: ComputerOperationQueue;
  readonly backend: VirtualDisplayBackend;
  touch(): void;
  isOpen(): boolean;
  summary(): VirtualSessionSummary;
  close(): void;
}

export interface VirtualSessionManagerOptions {
  readonly vncTransport?: VncTransportFactory;
  readonly xvfbBinary?: string;
}

export type StartVirtualSessionOptions =
  | {
      readonly kind: "xvfb";
      readonly name?: string;
      readonly width?: number;
      readonly height?: number;
      readonly depth?: 16 | 24;
      readonly wm?: boolean;
      readonly idleTimeoutMs?: number;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly env?: NodeJS.ProcessEnv;
      readonly xvfbBinary?: string;
    }
  | {
      readonly kind: "vnc";
      readonly name?: string;
      readonly host?: string;
      readonly port?: number;
      readonly password?: string;
      readonly passwordEnv?: string;
      readonly allowRemote?: boolean;
      readonly idleTimeoutMs?: number;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly env?: NodeJS.ProcessEnv;
      readonly transport?: VncTransportFactory;
    };

function ownerKeyOf(owner: VirtualSessionOwner): string {
  return JSON.stringify([resolve(owner.worktree), owner.sessionID.trim() || "default"]);
}

export class ComputerVirtualSessionManager {
  private readonly sessions = new Map<string, ManagedVirtualSession>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlightStarts = 0;
  private exitHookInstalled = false;

  constructor(private readonly defaults: VirtualSessionManagerOptions = {}) {}

  private ensureExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => this.stopAll());
  }

  private pruneClosed(): void {
    for (const [id, session] of this.sessions) {
      if (!session.isOpen()) this.remove(id);
    }
  }

  private remove(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const existing = this.sessions.get(id);
    if (existing !== undefined) {
      this.sessions.delete(id);
      existing.close();
    }
  }

  private armIdleTimer(id: string, idleTimeoutMs: number): void {
    const previous = this.timers.get(id);
    if (previous !== undefined) clearTimeout(previous);
    const timer = setTimeout(() => this.remove(id), idleTimeoutMs);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  async start(owner: VirtualSessionOwner, options: StartVirtualSessionOptions): Promise<VirtualSessionSummary> {
    this.pruneClosed();
    if (this.sessions.size + this.inFlightStarts >= MAX_VIRTUAL_SESSIONS) {
      throw new Error(`At most ${MAX_VIRTUAL_SESSIONS} virtual display sessions may run at once; stop an existing session first.`);
    }
    this.ensureExitHook();
    this.inFlightStarts += 1;
    try {
      const id = randomUUID();
      const ownerKey = ownerKeyOf(owner);
      const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS;
      const createdAt = new Date().toISOString();
      const queue = new ComputerOperationQueue();

      let backend: VirtualDisplayBackend;
      let defaultName: string;

      if (options.kind === "xvfb") {
        const xvfb = await XvfbSession.start({
          width: options.width ?? 1280,
          height: options.height ?? 800,
          depth: options.depth ?? 24,
          startWm: options.wm ?? true,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          env: options.env,
          xvfbBinary: options.xvfbBinary ?? this.defaults.xvfbBinary,
        });
        backend = new XvfbBackend(xvfb);
        defaultName = `xvfb-${xvfb.display}`;
      } else {
        const host = options.host?.trim() || "127.0.0.1";
        const port = options.port ?? 5900;
        const env = options.env ?? process.env;
        let password = options.password;
        if (options.passwordEnv !== undefined) {
          const fromEnv = env[options.passwordEnv];
          if (fromEnv === undefined || fromEnv.length === 0) {
            throw new Error(`Environment variable "${options.passwordEnv}" is not set or empty`);
          }
          password = fromEnv;
        }
        const vnc = await VncClient.connect({
          host,
          port,
          password,
          allowRemote: options.allowRemote,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          transport: options.transport ?? this.defaults.vncTransport,
        });
        backend = new VncBackend(vnc);
        defaultName = vnc.displays()[0]?.name || `vnc-${host}:${port}`;
      }

      const name = options.name?.trim() || defaultName;
      const managed: ManagedVirtualSession = {
        id,
        kind: backend.kind,
        name,
        ownerKey,
        createdAt,
        idleTimeoutMs,
        queue,
        backend,
        touch: () => this.armIdleTimer(id, idleTimeoutMs),
        isOpen: () => backend.isOpen(),
        summary: () => ({
          session_id: id,
          kind: backend.kind,
          name,
          open: backend.isOpen(),
          created_at: createdAt,
          idle_timeout_ms: idleTimeoutMs,
          ...backend.details(),
        }),
        close: () => backend.close(),
      };
      this.sessions.set(id, managed);
      this.armIdleTimer(id, idleTimeoutMs);
      return managed.summary();
    } finally {
      this.inFlightStarts -= 1;
    }
  }

  get(id: string, owner: VirtualSessionOwner): ManagedVirtualSession {
    this.pruneClosed();
    const session = this.sessions.get(id);
    if (session === undefined || session.ownerKey !== ownerKeyOf(owner)) {
      throw new Error(`Virtual display session "${id}" is unknown, closed, or belongs to another session.`);
    }
    if (!session.isOpen()) {
      this.remove(id);
      throw new Error(`Virtual display session "${id}" has closed.`);
    }
    session.touch();
    return session;
  }

  list(owner: VirtualSessionOwner): VirtualSessionSummary[] {
    this.pruneClosed();
    const key = ownerKeyOf(owner);
    return [...this.sessions.values()].filter(s => s.ownerKey === key).map(s => s.summary());
  }

  activeCount(owner?: VirtualSessionOwner): number {
    this.pruneClosed();
    if (owner === undefined) return this.sessions.size;
    const key = ownerKeyOf(owner);
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.ownerKey === key) count += 1;
    }
    return count;
  }

  status(id: string, owner: VirtualSessionOwner): VirtualSessionSummary {
    return this.get(id, owner).summary();
  }

  stop(id: string, owner: VirtualSessionOwner): VirtualSessionSummary {
    const session = this.get(id, owner);
    const summary = { ...session.summary(), open: false };
    this.remove(id);
    return summary;
  }

  stopAll(): void {
    for (const id of [...this.sessions.keys()]) this.remove(id);
  }

  /** Dry-run description without mutating state or exposing credentials. */
  describeStartPlan(options: StartVirtualSessionOptions): Record<string, unknown> {
    if (options.kind === "xvfb") {
      const width = options.width ?? 1280;
      const height = options.height ?? 800;
      const depth = options.depth ?? 24;
      return {
        kind: "xvfb",
        command: ["Xvfb", "-displayfd", "3", "-screen", "0", `${width}x${height}x${depth}`, "-nolisten", "tcp"],
        wm: options.wm ?? true,
        idle_timeout_ms: options.idleTimeoutMs ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
      };
    }
    const host = options.host?.trim() || "127.0.0.1";
    const port = options.port ?? 5900;
    return {
      kind: "vnc",
      host,
      port,
      loopback: isLoopbackHost(host),
      allow_remote: options.allowRemote === true,
      has_password: options.passwordEnv !== undefined || options.password !== undefined,
      ...(options.passwordEnv !== undefined ? { password_env: options.passwordEnv } : {}),
      idle_timeout_ms: options.idleTimeoutMs ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
    };
  }
}

export const computerVirtualSessions = new ComputerVirtualSessionManager();
