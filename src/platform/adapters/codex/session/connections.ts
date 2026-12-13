/**
 * Bounded execution-connection pool for the Codex session adapter.
 *
 * A connection is keyed by the host's complete launch authority, closed after
 * an idle TTL when no worker turn is active, released immediately when its
 * authority is superseded, and bounded by maxConnections (only idle
 * connections may be evicted to make room). All connection closure flows go
 * through release(), which marks managed threads rpcClosed and closes the rpc
 * exactly once.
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

  find(rpc: CodexRpc): ExecutionConnection | undefined {
    for (const entry of this.#connections.values()) if (entry.rpc === rpc) return entry;
    return undefined;
  }

  schedule(entry: ExecutionConnection): void {
    if (this.#options.isClosed() || entry.released) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.#options.hasActiveTurn(entry.rpc)) return;
    if (!this.#options.isAuthorityCurrent(entry.key)) {
      this.release(entry);
      return;
    }
    const timer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (this.#options.isClosed() || entry.released) return;
      if (this.#options.hasActiveTurn(entry.rpc)) {
        this.schedule(entry);
        return;
      }
      this.release(entry);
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

  release(entry: ExecutionConnection): void {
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
    for (const entry of [...this.#connections.values()]) {
      if (this.#options.isAuthorityCurrent(entry.key)) {
        this.schedule(entry);
        continue;
      }
      if (this.#options.hasActiveTurn(entry.rpc)) continue;
      this.release(entry);
    }
  }

  open(authority: CodexLaunchAuthority): CodexRpc {
    let entry = this.#connections.get(authority.key);
    if (!entry) {
      this.retireObsolete();
      while (this.#connections.size >= this.#options.maxConnections) {
        const idle = [...this.#connections.values()].find(candidate =>
          !candidate.released && !this.#options.hasActiveTurn(candidate.rpc));
        if (!idle) {
          throw new Error(`Codex session runtime reached its ${this.#options.maxConnections}-connection limit while all connections have active worker turns`);
        }
        this.release(idle);
      }
      const rpc = this.#options.createRpc(authority);
      this.#options.attachRpc(rpc);
      entry = { key: authority.key, rpc };
      this.#connections.set(authority.key, entry);
    }
    this.schedule(entry);
    return entry.rpc;
  }

  closeAll(): void {
    for (const entry of [...this.#connections.values()]) this.release(entry);
    this.#connections.clear();
  }
}
