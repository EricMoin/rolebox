/**
 * In-memory registry for host-driven graph worker attempts: dispatch entries,
 * execution observations, and graph_wait dispatch wake listeners.
 */

import type { HostExecutionObservation } from "../../../../graph/host/outcome-host.ts";
import type { AntigravitySessionStateStore } from "../hooks/state.ts";
import type { HostDrivenAttemptEntry, HostDrivenEntryState } from "./graph-host-types.ts";

export class HostDrivenRegistry {
  private readonly entries = new Map<string, HostDrivenAttemptEntry>();
  private readonly observations = new Map<string, HostExecutionObservation>();
  private readonly dispatchListeners = new Map<string, Set<() => void>>();

  constructor(private readonly stateStore: AntigravitySessionStateStore) {}

  get(key: string): HostDrivenAttemptEntry | undefined {
    return this.entries.get(key);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  set(key: string, entry: HostDrivenAttemptEntry): void {
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  entriesSnapshot(): Array<[string, HostDrivenAttemptEntry]> {
    return [...this.entries.entries()];
  }

  values(): IterableIterator<HostDrivenAttemptEntry> {
    return this.entries.values();
  }

  evict(
    key: string,
    entry: HostDrivenAttemptEntry,
    nextState: Extract<HostDrivenEntryState, "settled" | "expired" | "superseded">,
    opts: { clearConfirmed: boolean },
  ): void {
    entry.state = nextState;
    entry.timer?.cancel();
    entry.timer = undefined;
    this.stateStore.clearWorkerLaunch(entry.launchToken);
    this.stateStore.clearWorkerTerminal(entry.request.graphId, entry.request.attemptId);
    if (opts.clearConfirmed) {
      this.stateStore.clearConfirmedWorker(entry.request.graphId, entry.request.attemptId);
    }
    if (entry.confirmedConversationId) {
      this.observations.delete(entry.confirmedConversationId);
    }
    this.entries.delete(key);
  }

  observationFor(conversationId: string): HostExecutionObservation | undefined {
    return this.observations.get(conversationId);
  }

  hasObservation(conversationId: string): boolean {
    return this.observations.has(conversationId);
  }

  setObservation(conversationId: string, observation: HostExecutionObservation): void {
    this.observations.set(conversationId, observation);
  }

  deleteObservation(conversationId: string): void {
    this.observations.delete(conversationId);
  }

  subscribeDispatches(graphId: string, listener: () => void): () => void {
    let listeners = this.dispatchListeners.get(graphId);
    if (!listeners) {
      listeners = new Set();
      this.dispatchListeners.set(graphId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        this.dispatchListeners.delete(graphId);
      }
    };
  }

  notifyDispatchListeners(graphId: string): void {
    const listeners = this.dispatchListeners.get(graphId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /** Cancel timers, clear launch tokens, then clear state and wake listeners. */
  dispose(): void {
    for (const entry of this.entries.values()) {
      entry.timer?.cancel();
      entry.timer = undefined;
      this.stateStore.clearWorkerLaunch(entry.launchToken);
    }
    this.entries.clear();
    this.observations.clear();
    for (const listeners of this.dispatchListeners.values()) {
      for (const listener of listeners) listener();
    }
    this.dispatchListeners.clear();
  }
}
