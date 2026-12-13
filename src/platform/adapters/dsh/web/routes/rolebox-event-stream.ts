/**
 * The `/rolebox/events` server-sent-events channel for the monitor route.
 *
 * Deliberately a SIGNAL and not a payload: the client answers by refetching
 * the composed snapshot, so the composition stays the single source of truth
 * and this channel never has to model a delta. Frames are coalesced into at
 * most one `changed` frame per {@link EVENT_COALESCE_MS} window so a graph's
 * burst of node completions is one wake-up rather than hundreds.
 *
 * Extracted from `web-rolebox-monitor-route.ts`; protocol constants and frame
 * types stay re-exported from the route module for existing importers.
 *
 * @module
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { formatError, type Logger } from "../../../../../logger.ts";

/**
 * Sub-path of the change-signal channel (server-sent events).
 */
export const EVENTS_SUB_PATH = "/events";

/**
 * Shortest gap between two `changed` frames.
 *
 * The signal channel exists to say "the snapshot you are holding is stale", and
 * a single graph can produce a burst of them (every node completion, every
 * persisted state write). Frames are therefore coalesced into at most one per
 * window — a console needs to know THAT something moved, not how many times —
 * which also keeps a burst from turning into a burst of client refetches.
 */
export const EVENT_COALESCE_MS = 250;

/**
 * Comment heartbeat cadence.
 *
 * A comment frame is invisible to `EventSource.onmessage` and exists only to
 * keep intermediaries (proxies, the OS socket) from closing an idle channel
 * between two runs, when nothing may change for minutes.
 */
export const EVENT_HEARTBEAT_MS = 25_000;

/**
 * Why the snapshot moved. PURELY INFORMATIVE: every consumer refetches the whole
 * composed snapshot on any frame, and the reason only labels the status line —
 * NO CONSUMER MAY ROUTE ON IT. Two properties make routing on it wrong rather
 * than merely redundant:
 *
 *   1. it is LOSSY. {@link RoleboxEventStream.notifyChanged} coalesces a burst
 *      to at most one frame per {@link EVENT_COALESCE_MS} and keeps only the
 *      LAST reason in the window, so a `"log"` change arriving behind a
 *      `"graph"` one is announced as `"log"` alone;
 *   2. it is a producer's own label, not a partition of the state. A watcher
 *      signal says "something in this location moved", and a consumer that
 *      wanted only some reasons would silently drop the wake-ups it filtered
 *      out.
 */
export type RoleboxChangeReason = "loop" | "graph" | "file" | "log";

/**
 * One frame of the `/rolebox/events` channel.
 *
 * `hello` is written on connect so a client can tell "connected and idle" from
 * "never connected" without sending anything of its own.
 */
export type RoleboxEventFrame =
  | { type: "hello"; at: number; coalesceMs: number }
  | { type: "changed"; at: number; reason: RoleboxChangeReason };

/**
 * Write one server-sent event frame. SSE frames are `field: value` lines ended
 * by a blank line; `data` carries JSON so a frame can grow fields later
 * without a protocol change.
 */
function sendSse(res: ServerResponse, frame: RoleboxEventFrame): void {
  res.write("data: " + JSON.stringify(frame) + "\n\n");
}

/**
 * Owns every open `/events` response and the timers that serve them.
 *
 * Held by {@link DshRoleboxMonitorWebRoute}; a set (not a count) because each
 * connection has to be written to, closed on teardown, and removed on its own
 * `close`.
 */
export class RoleboxEventStream {
  private readonly streams = new Set<ServerResponse>();
  /** Trailing-write timer for the coalescing window, when one is pending. */
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Heartbeat timer, alive only while at least one stream is open. */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Timestamp of the last `changed` frame, for the coalescing window. */
  private lastFlushAt = 0;
  /** Reason carried by the pending trailing frame, if any. */
  private pendingReason: RoleboxChangeReason | null = null;

  constructor(private readonly log: Pick<Logger, "warn">) {}

  /**
   * Tell every connected console that the rolebox state it is holding is stale.
   *
   * Called from the plugin's own event hooks (loop state persistence, graph
   * terminal events, the state-directory watcher) — never from a timer.
   *
   * @param reason - what kind of change happened (labels the status line).
   */
  notifyChanged(reason: RoleboxChangeReason = "file"): void {
    if (this.streams.size === 0) return;
    const elapsed = Date.now() - this.lastFlushAt;
    if (elapsed >= EVENT_COALESCE_MS) {
      this.flush(reason);
      return;
    }
    // Inside the window: remember the reason and let one trailing frame carry
    // it, so the burst costs exactly two frames.
    this.pendingReason = reason;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const pending = this.pendingReason ?? reason;
      this.pendingReason = null;
      try {
        this.flush(pending);
      } catch (err) {
        // The timer callback has no caller to absorb a throw: isolate the
        // flush so one bad connection cannot become an uncaught exception.
        this.log.warn("Rolebox monitor trailing flush failed", {
          error: formatError(err),
        });
      }
    }, EVENT_COALESCE_MS - elapsed);
    this.flushTimer.unref?.();
  }

  /**
   * Open one SSE response: write headers, register the stream, start the
   * heartbeat and send the initial `hello` frame with close teardown edges.
   */
  connect(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // nginx and friends buffer proxied responses unless told not to, which
      // would hold every frame until the buffer fills.
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    this.streams.add(res);
    this.startHeartbeat();
    this.writeSse(res, {
      type: "hello",
      at: Date.now(),
      coalesceMs: EVENT_COALESCE_MS,
    });
    const drop = (): void => {
      this.dropStream(res);
    };
    res.on("close", drop);
    res.on("error", drop);
    // The request object's own close fires first on some teardown paths (the
    // client aborting mid-flight), so both edges drop the stream.
    req.on("close", drop);
  }

  /** Close every open stream and stop the timers that serve them. */
  closeAllStreams(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingReason = null;
    this.stopHeartbeat();
    for (const res of this.streams) {
      try {
        res.end();
      } catch {
        /* already closed by the peer — nothing to end */
      }
    }
    this.streams.clear();
  }

  /** Write one `changed` frame to every open stream. */
  private flush(reason: RoleboxChangeReason): void {
    this.lastFlushAt = Date.now();
    const frame: RoleboxEventFrame = { type: "changed", at: this.lastFlushAt, reason };
    for (const res of [...this.streams]) {
      this.writeSse(res, frame);
    }
  }

  /** Start the comment heartbeat if it is not already running. */
  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return;
    this.heartbeatTimer = setInterval(() => {
      for (const res of [...this.streams]) {
        // A COMMENT frame: invisible to EventSource.onmessage, and enough to
        // keep an idle channel open between runs.
        if (res.destroyed || res.writableEnded) {
          this.dropStream(res);
          continue;
        }
        try {
          res.write(": ping\n\n");
        } catch {
          this.dropStream(res);
        }
      }
    }, EVENT_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  /** Remove one stream and stop the heartbeat once none remain. */
  private dropStream(res: ServerResponse): void {
    this.streams.delete(res);
    if (this.streams.size === 0) this.stopHeartbeat();
  }

  /** Stop the heartbeat (no streams left to keep alive). */
  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Write one frame, dropping the stream if the socket has gone away.
   *
   * `res.write` may throw synchronously on a closing/ended response even when
   * `destroyed` is still false, and frames are also written from a coalescing
   * timer with no caller to catch the error. This is therefore the single
   * guarded write path: fatal socket state or a write throw drops the stream.
   */
  private writeSse(res: ServerResponse, frame: RoleboxEventFrame): void {
    if (res.destroyed || res.writableEnded) {
      this.dropStream(res);
      return;
    }
    try {
      sendSse(res, frame);
    } catch {
      this.dropStream(res);
    }
  }
}
