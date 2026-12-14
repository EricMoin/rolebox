/**
 * Bounded execution-connection pool for the Codex session adapter.
 *
 * A connection is keyed by the host's complete launch authority, closed after
 * an idle TTL when neither worker setup nor a turn is active, and released when
 * its authority is superseded and it becomes idle. At maxConnections, only idle
 * connections may be evicted. release() marks managed threads rpcClosed and
 * closes the RPC exactly once.
 */

import type { CodexLaunchAuthority, CodexRpc } from "../app-server/app-server.ts";
import type { ExecutionConnection } from "./types.ts";

export interface CodexConnectionPoolOptions {
  maxConnections: number;
  connectionIdleMs: number;
  isClosed: () => boolean;
  isAuthorityCurrent: (key: string) => boolean;
  hasActiveTurn: (rpc: CodexRpc) => boolean;
  createRpc: (authority: CodexLaunchAuthority) => CodexRpc;
  attachRpc: (rpc: CodexRpc) => void;
  onRelease: (rpc: CodexRpc) => void;
}

export class CodexConnectionPool {
  readonly #options: CodexConnectionPoolOptions;
  readonly #connections = new Map<string, ExecutionConnection>();

  constructor(options: CodexConnectionPoolOptions) {
    this.#options = options;
  }

  private find(rpc: CodexRpc): ExecutionConnection | undefined {
    for (const entry of this.#connections.values()) if (entry.rpc === rpc) return entry;
    return undefined;
  }

  private isBusy(entry: ExecutionConnection): boolean {
    return entry.pendingOperations > 0 || this.#options.hasActiveTurn(entry.rpc);
  }

  private schedule(entry: ExecutionConnection): void {
    if (this.#options.isClosed() || entry.released) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.isBusy(entry)) return;
    if (!this.#options.isAuthorityCurrent(entry.key)) {
      this.release(entry);
      return;
    }
    const timer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (this.#options.isClosed() || entry.released) return;
      if (!this.isBusy(entry)) this.release(entry);
    }, this.#options.connectionIdleMs);
    timer.unref();
    entry.idleTimer = timer;
  }

  refresh(rpc: CodexRpc): void {
    const entry = this.find(rpc);
    if (entry) this.schedule(entry);
  }

  pause(rpc: CodexRpc): void {
    const entry = this.find(rpc);
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private release(entry: ExecutionConnection): void {
    if (entry.released) return;
    entry.released = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.#connections.get(entry.key) === entry) this.#connections.delete(entry.key);
    this.#options.onRelease(entry.rpc);
    try {
      entry.rpc.close();
    } catch {
      /* Closing a failed or already-closed connection must not break cleanup. */
    }
  }

  releaseByRpc(rpc: CodexRpc): void {
    const entry = this.find(rpc);
    if (entry) this.release(entry);
  }

  retireObsolete(): void {
    for (const entry of [...this.#connections.values()]) this.schedule(entry);
  }

  async withConnection<T>(authority: CodexLaunchAuthority, operation: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    const entry = this.open(authority);
    entry.pendingOperations++;
    this.schedule(entry);
    try {
      return await operation(entry.rpc);
    } finally {
      entry.pendingOperations--;
      this.schedule(entry);
    }
  }

  private open(authority: CodexLaunchAuthority): ExecutionConnection {
    let entry = this.#connections.get(authority.key);
    if (!entry) {
      this.retireObsolete();
      while (this.#connections.size >= this.#options.maxConnections) {
        const idle = [...this.#connections.values()].find(candidate =>
          !candidate.released && !this.isBusy(candidate));
        if (!idle) {
          throw new Error(`Codex session runtime reached its ${this.#options.maxConnections}-connection limit while all connections are busy`);
        }
        this.release(idle);
      }
      const rpc = this.#options.createRpc(authority);
      this.#options.attachRpc(rpc);
      entry = { key: authority.key, rpc, pendingOperations: 0 };
      this.#connections.set(authority.key, entry);
    }
    return entry;
  }

  closeAll(): void {
    for (const entry of [...this.#connections.values()]) this.release(entry);
    this.#connections.clear();
  }
}
