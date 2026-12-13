/**
 * Completion watch and end-feed registry for the opencode-family
 * declared-graph host.
 *
 * Owns the armed platform waits (the host owns the `watches` map reference for
 * compatibility with existing white-box tests) and the event-feed watchers used
 * on hosts without a platform `wait` call.
 */

import type {
  HostCompletionWatchPort,
  OutcomeHostAwaitingCompletion,
} from "../../../../graph/host/outcome-host.ts";
import type { ILogObj, Logger } from "../../../../logger.ts";
import { errorText } from "../../../../utils/error-text.ts";
import type { OpencodeGraphSessionPort } from "./types.ts";

export interface OpencodeCompletionWatchesDeps {
  readonly session: OpencodeGraphSessionPort;
  readonly maxTrackedSessions: number;
  /** Host-owned watch map; the registry mutates it in place. */
  readonly watches: Map<string, Set<() => void>>;
  readonly isClosed: () => boolean;
  readonly sessionEndFeed: boolean;
  readonly hasEnded: (sessionId: string) => boolean;
  /** Records the end the platform wait reported (host's noteSessionEnded). */
  readonly onWaitEnded: (sessionId: string) => void;
  /** Host pruning pass (also prunes the in-flight binding map). */
  readonly prune: () => void;
  readonly log: Logger<ILogObj>;
}

export class OpencodeCompletionWatches {
  private readonly deps: OpencodeCompletionWatchesDeps;
  /** Event-feed watchers for hosts without a platform `wait` call. */
  private readonly endFeedWatchers = new Map<string, Set<() => void>>();
  private readonly watches: Map<string, Set<() => void>>;

  constructor(deps: OpencodeCompletionWatchesDeps) {
    this.deps = deps;
    this.watches = deps.watches;
  }

  /** The host's completion watch port implementation. */
  watch(
    entry: OutcomeHostAwaitingCompletion,
    onEnded: () => void,
  ): ReturnType<HostCompletionWatchPort> {
    if (this.deps.isClosed()) return "unsupported";
    if (this.deps.hasEnded(entry.executionId)) {
      // The end is already established: the caller's callback is delivered on a
      // microtask so a synchronous caller cannot re-enter this host's own
      // settlement path, and the answer is still "watching" (there IS something
      // to look at).
      this.scheduleEndCallback(entry.executionId, onEnded);
      return "watching";
    }
    if (this.armWatch(entry.executionId, onEnded)) return "watching";
    if (this.deps.sessionEndFeed && this.registerEndFeedWatcher(entry.executionId, onEnded)) {
      return "watching";
    }
    return "unsupported";
  }

  /** Deliver any event-fed watcher registered for a session whose end arrived. */
  notifyEnded(sessionId: string): void {
    this.notifyEndFeedWatchers(sessionId);
  }

  /** Prune fired/settled watch entries according to the host's predicate. */
  pruneSettledTracking(isPruned: (sessionId: string) => boolean): void {
    for (const id of [...this.watches.keys()]) {
      if (isPruned(id)) this.watches.delete(id);
    }
    for (const id of [...this.endFeedWatchers.keys()]) {
      if (isPruned(id)) this.endFeedWatchers.delete(id);
    }
  }

  /** Release every armed wait/listener and notify pending callbacks. Idempotent. */
  close(): void {
    const listenerSets = [
      ...this.watches.values(),
      ...this.endFeedWatchers.values(),
    ];
    this.watches.clear();
    this.endFeedWatchers.clear();
    for (const listeners of listenerSets) {
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          this.deps.log.warn("opencode graph host: a completion watch callback threw during close", {
            error: errorText(error),
          });
        }
      }
    }
  }

  /**
   * Arm the platform's own wait for one session, ONCE, and remember the
   * callback that must be told when it fires. `false` means this host has no
   * wait at all (the v2 case is the opposite: it has one and no status read), or
   * the active-watch cap is already reached; the entry's event feed is then the
   * completion channel. Existing active watches are never evicted to make room.
   */
  armWatch(sessionId: string, onEnded?: () => void): boolean {
    const wait = this.deps.session.wait;
    if (wait === undefined) return false;
    const listeners = this.watches.get(sessionId);
    if (listeners !== undefined) {
      // NEVER ARM TWICE: one platform wait is already in flight for this
      // session, and a second caller's callback joins the same end signal.
      if (onEnded !== undefined) listeners.add(onEnded);
      return true;
    }
    this.deps.prune();
    if (this.watches.size >= this.deps.maxTrackedSessions) {
      this.deps.log.warn("opencode graph host: cannot arm another session wait — tracked-session cap reached", {
        sessionId,
      });
      return false;
    }
    const own = new Set<() => void>();
    if (onEnded !== undefined) own.add(onEnded);
    this.watches.set(sessionId, own);
    void (async () => {
      try {
        await wait.call(this.deps.session, { sessionID: sessionId });
      } catch (error) {
        // A wait the platform refused proves nothing about the turn: the watch
        // is dropped (a later question may arm it again) and the execution is
        // reported unsettled rather than ended.
        this.watches.delete(sessionId);
        this.deps.log.warn("opencode graph host: the session wait failed — the end of that session was NOT observed", {
          sessionId,
          error: errorText(error),
        });
        return;
      }
      if (this.deps.isClosed()) return;
      this.deps.onWaitEnded(sessionId);
      if (this.deps.isClosed()) return;
      for (const listener of own) {
        try {
          listener();
        } catch (error) {
          // A callback is invoked from the platform's own signal: an escaping
          // throw would have no catcher on this path.
          this.deps.log.warn("opencode graph host: a completion watch callback threw", {
            sessionId,
            error: errorText(error),
          });
        }
      }
    })();
    return true;
  }

  private scheduleEndCallback(sessionId: string, callback: () => void): void {
    queueMicrotask(() => {
      if (this.deps.isClosed()) return;
      try {
        callback();
      } catch (error) {
        this.deps.log.warn("opencode graph host: a completion watch callback threw", {
          sessionId,
          error: errorText(error),
        });
      }
    });
  }

  private registerEndFeedWatcher(sessionId: string, onEnded: () => void): boolean {
    this.deps.prune();
    const existing = this.endFeedWatchers.get(sessionId);
    if (existing !== undefined) {
      existing.add(onEnded);
      return true;
    }
    if (this.endFeedWatchers.size >= this.deps.maxTrackedSessions) {
      this.deps.log.warn("opencode graph host: cannot register another session-end watcher — tracked-session cap reached", {
        sessionId,
      });
      return false;
    }
    this.endFeedWatchers.set(sessionId, new Set([onEnded]));
    return true;
  }

  private notifyEndFeedWatchers(sessionId: string): void {
    const listeners = this.endFeedWatchers.get(sessionId);
    if (listeners === undefined) return;
    this.endFeedWatchers.delete(sessionId);
    for (const listener of listeners) {
      this.scheduleEndCallback(sessionId, listener);
    }
  }
}
