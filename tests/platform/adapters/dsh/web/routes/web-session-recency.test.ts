/**
 * Contract tests for the shared DSH session recency projection (DH-02).
 *
 * The pinned host exposes `snapshotEvents()` and `{type, seq, time: number,
 * data}` envelopes; `SessionStore.list()` returns creation order (oldest
 * first). A legacy `timestamp` fixture must not mask a missing `time:number`
 * score or a direct `session.events` read.
 *
 * @module
 */

import { describe, expect, it } from "vitest";
import {
  mostRecentSessionId,
  sessionLastActivity,
} from "../../../../../../src/platform/adapters/dsh/web/routes/web-session-recency.ts";
import type { DshSessionLike } from "../../../../../../src/platform/adapters/dsh/session/session.ts";

function sessionWith(
  id: string,
  snapshotEvents: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): DshSessionLike {
  return {
    id,
    seq: snapshotEvents.length,
    snapshotEvents: () => snapshotEvents as never,
    deriveMessages: () => [],
    ...extra,
  } as unknown as DshSessionLike;
}

describe("DSH session recency", () => {
  it("scores the real {type,seq,time:number,data} envelope from snapshotEvents", () => {
    // Creation order: oldest first. The real rc.5 shape carries no timestamp
    // alias, and the session has no events property.
    const older = sessionWith("old", [
      { type: "turn/start", seq: 0, time: 100, data: { turn: 1 } },
      { type: "turn/end", seq: 1, time: 150, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const newer = sessionWith("new", [
      { type: "turn/start", seq: 0, time: 200, data: { turn: 1 } },
    ]);
    expect(sessionLastActivity(older)).toBe(150);
    expect(sessionLastActivity(newer)).toBe(200);
    expect(mostRecentSessionId([older, newer])).toBe("new");
  });

  it("prefers finite top-level time over legacy aliases and ignores non-finite time", () => {
    const session = sessionWith("mixed", [
      { type: "x", time: Number.NaN, timestamp: 500 },
      { type: "y", time: Number.POSITIVE_INFINITY, timestamp: 600, at: 700 },
      { type: "z", time: 900, timestamp: 100 },
    ]);
    expect(sessionLastActivity(session)).toBe(900);
  });

  it("keeps legacy alias compatibility only for old fixtures", () => {
    const legacyTimestamp = { id: "t", events: [{ type: "x", timestamp: 10 }] } as unknown as DshSessionLike;
    const legacyAt = { id: "a", events: [{ type: "x", at: 20 }] } as unknown as DshSessionLike;
    const legacyCreated = { id: "c", events: [{ type: "x", time: { created: 30 } }] } as unknown as DshSessionLike;
    expect(sessionLastActivity(legacyTimestamp)).toBe(10);
    expect(sessionLastActivity(legacyAt)).toBe(20);
    expect(sessionLastActivity(legacyCreated)).toBe(30);
    expect(mostRecentSessionId([legacyTimestamp, legacyAt, legacyCreated])).toBe("c");
  });

  it("reads snapshotEvents before a stale legacy events property", () => {
    const session = sessionWith(
      "both",
      [{ type: "turn/start", seq: 0, time: 300, data: { turn: 1 } }],
      { events: [{ type: "turn/start", time: 1 }] },
    );
    expect(sessionLastActivity(session)).toBe(300);
  });
});
