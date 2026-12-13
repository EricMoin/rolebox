import { describe, expect, it } from "vitest";
import {
  epochMsToIso,
  parseCheckpointFile,
  parseDispatchFile,
  parseDispatchTask,
  parseFunctionStateFile,
  parseNotificationState,
  parseProgressFile,
  parseRecoveryMetrics,
} from "../../../src/platform/state/validation.ts";

describe("shared persisted-state validation", () => {
  it("isolates malformed dispatch rows and event-state entries", () => {
    const parsed = parseDispatchFile({
      tasks: [
        null,
        "not a row",
        { id: "", status: "running", agent: "a", startedAt: "now" },
        { id: "bad-status", status: "mystery", agent: "a", startedAt: "now" },
        { id: "missing-agent", status: "running", startedAt: "now" },
        {
          id: "ok",
          status: "awaiting_approval",
          agent: "reviewer",
          startedAt: "2024-01-01T00:00:00Z",
          sessionId: "sess-1",
          result: { sidecarPath: "result.txt", totalChars: 12 },
        },
      ],
      eventState: {
        good: {
          lastMessageCount: 1,
          lastProgressUpdate: 2,
          hasProducedOutput: true,
          messageCountAtStart: 0,
          lastEventAt: 3,
          consecutiveFetchFailures: 0,
        },
        bad: null,
        partial: { lastMessageCount: 1 },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.rejectedTasks).toBe(5);
    expect(parsed!.rejectedEventStates).toBe(2);
    expect(parsed!.tasks).toHaveLength(1);
    expect(parsed!.tasks[0]).toMatchObject({
      id: "ok",
      status: "awaiting_approval",
      sessionId: "sess-1",
      result: { sidecarPath: "result.txt", totalChars: 12 },
    });
    expect(Object.keys(parsed!.eventState)).toEqual(["good"]);
  });

  it("flags a non-record eventState container without dropping valid tasks", () => {
    const task = {
      id: "task-ok",
      status: "running",
      agent: "worker",
      startedAt: "2024-01-01T00:00:00Z",
    };
    for (const eventState of [null, [], "not-a-map", 7]) {
      const parsed = parseDispatchFile({ tasks: [task], eventState });
      expect(parsed).not.toBeNull();
      expect(parsed!.tasks.map((row) => row.id)).toEqual(["task-ok"]);
      expect(parsed!.eventState).toEqual({});
      expect(parsed!.rejectedEventStates).toBe(0);
      expect(parsed!.malformedEventState).toBe(true);
    }
    expect(parseDispatchFile({ tasks: [task] })!.malformedEventState).toBe(false);
    expect(parseDispatchFile({ tasks: [task], eventState: {} })!.malformedEventState).toBe(false);
  });

  it("returns null without a tasks array and never throws on primitives", () => {
    expect(parseDispatchFile(null)).toBeNull();
    expect(parseDispatchFile({ tasks: "no" })).toBeNull();
    expect(parseDispatchTask(null)).toBeNull();
  });

  it("rejects task rows with unparseable or out-of-range dates", () => {
    const base = { id: "task-1", status: "running", agent: "worker" };
    expect(parseDispatchTask({ ...base, startedAt: "not-a-date" })).toBeNull();
    expect(parseDispatchTask({ ...base, startedAt: "" })).toBeNull();
    expect(parseDispatchTask({ ...base, startedAt: "2024-01-01T00:00:00Z", completedAt: "bad" })).toBeNull();
    expect(parseDispatchTask({ ...base, startedAt: "2024-01-01T00:00:00Z", completedAt: "2024-01-01T00:01:00Z" }))
      .toMatchObject({ completedAt: "2024-01-01T00:01:00Z" });
  });

  it("parses progress.toolCalls from a dispatch task row when finite", () => {
    const base = {
      id: "task-1",
      status: "running",
      agent: "worker",
      startedAt: "2024-01-01T00:00:00Z",
    };
    expect(parseDispatchTask({ ...base, progress: { lastUpdate: "2024-01-01T00:00:00Z", toolCalls: 3 } }))
      .toMatchObject({ toolCalls: 3 });
    expect(parseDispatchTask({ ...base, progress: { lastUpdate: "2024-01-01T00:00:00Z", toolCalls: 0 } }))
      .toMatchObject({ toolCalls: 0 });
    expect(parseDispatchTask({ ...base, progress: { toolCalls: "3" } })?.toolCalls).toBeUndefined();
    expect(parseDispatchTask({ ...base, progress: [] })?.toolCalls).toBeUndefined();
    expect(parseDispatchTask(base)?.toolCalls).toBeUndefined();
  });

  it("rejects event-state rows with out-of-range epochs", () => {
    const valid = {
      lastMessageCount: 1,
      lastProgressUpdate: 1_700_000_000_000,
      hasProducedOutput: true,
      messageCountAtStart: 0,
      lastEventAt: 1_700_000_000_000,
      consecutiveFetchFailures: 0,
    };
    const parsed = parseDispatchFile({
      tasks: [],
      eventState: {
        good: valid,
        hugeEvent: { ...valid, lastEventAt: 1e20 },
        hugeProgress: { ...valid, lastProgressUpdate: 1e20 },
        fractional: { ...valid, lastProgressUpdate: 1.5 },
        badPending: { ...valid, pendingConfirm: { messageCount: 1, at: 1e20 } },
        goodPending: { ...valid, pendingConfirm: { messageCount: 1, at: 1_700_000_000_500 } },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.rejectedEventStates).toBe(4);
    expect(Object.keys(parsed!.eventState).sort()).toEqual(["good", "goodPending"]);
    expect(parsed!.eventState.goodPending.pendingConfirm).toEqual({
      messageCount: 1,
      at: 1_700_000_000_500,
    });
  });

  it("validates function state sessions and entries independently", () => {
    const parsed = parseFunctionStateFile({
      sessions: [
        null,
        { sessionId: "", fns: [] },
        { sessionId: "sess-1", fns: "no" },
        {
          sessionId: "sess-1",
          fns: [
            null,
            { name: "", state: { phase: "active" } },
            { name: "bad-phase", state: { phase: "unknown" } },
            {
              name: "valid",
              state: {
                phase: "gated",
                continuationCount: 2,
                gateSatisfied: true,
                toolsObserved: ["hashline_read"],
              },
            },
          ],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.rejectedSessions).toBe(3);
    expect(parsed!.rejectedFunctions).toBe(3);
    expect(parsed!.sessions).toEqual([
      {
        sessionId: "sess-1",
        fns: [{
          name: "valid",
          state: {
            phase: "gated",
            continuationCount: 2,
            gateSatisfied: true,
            toolsObserved: ["hashline_read"],
          },
        }],
      },
    ]);
    expect(parseFunctionStateFile({})).toBeNull();
  });
});

describe("sidecar validation helpers", () => {
  it("parses progress sidecars to the latest valid event and rejects malformed rows", () => {
    expect(parseProgressFile([
      { task_id: "t", stage: "start", message: "begin", percentage: 10, timestamp: "2024-01-01T00:00:00Z" },
      { task_id: "t", stage: "bad", message: "x", percentage: "NaN" },
      { task_id: 4, stage: "bad-id", message: "x" },
      { timestamp: 5, stage: "bad-ts", message: "x" },
      null,
      { stage: "finish", message: "done", percentage: 100 },
    ])).toEqual({
      latest_stage: "finish",
      percentage: 100,
      message: "done",
      event_count: 2,
    });

    expect(parseProgressFile([
      { stage: "start", message: "begin" },
    ])).toEqual({
      latest_stage: "start",
      message: "begin",
      event_count: 1,
    });
    expect(parseProgressFile([null, "garbage"])).toBeNull();
    expect(parseProgressFile({ stage: "x", message: "y" })).toBeNull();
  });

  it("parses checkpoint sidecars to the latest valid timestamp", () => {
    expect(parseCheckpointFile([
      {
        checkpoint_id: "early",
        phase: "research",
        completed_items: ["a"],
        remaining_items: ["b", "c"],
        created_at: "2024-01-01T00:00:00Z",
      },
      {
        checkpoint_id: "broken",
        phase: "p",
        completed_items: null,
        remaining_items: [],
        created_at: "2024-02-01T00:00:00Z",
      },
      {
        checkpoint_id: "bad-date",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: "not-a-date",
      },
      {
        checkpoint_id: "late",
        phase: "implementation",
        completed_items: ["a", "b"],
        remaining_items: [],
        created_at: "2024-01-01T01:00:00Z",
      },
    ])).toEqual({
      checkpoint_id: "late",
      phase: "implementation",
      completed_count: 2,
      remaining_count: 0,
      created_at: "2024-01-01T01:00:00Z",
    });
    expect(parseCheckpointFile([])).toBeNull();
    expect(parseCheckpointFile({})).toBeNull();
  });

  it("parses notification sidecar payloads without fabricating unvalidated fields", () => {
    expect(parseNotificationState([1])).toBeNull();
    expect(parseNotificationState({
      enabled: "yes",
      quietHours: { enabled: true },
      throttle: { windowMs: 5000, maxPerWindow: 5 },
      recentEvents: [
        { ts: "2024-01-01T00:00:00Z", type: "ok" },
        null,
        ["x"],
        { ts: "2024-01-01T00:00:01Z" },
      ],
    })).toEqual({
      enabled: true,
      quietHoursActive: true,
      recentEvents: [{ ts: "2024-01-01T00:00:00Z", type: "ok" }],
      throttleStats: { recentCount: 5, windowMs: 5000 },
    });
    expect(parseNotificationState({
      enabled: false,
      quietHours: [],
      throttle: { windowMs: "5000", maxPerWindow: 5 },
      recentEvents: "none",
    })).toEqual({
      enabled: false,
      quietHoursActive: false,
      recentEvents: [],
      throttleStats: undefined,
    });
  });

  it("validates recovery metrics and reports per-row warnings in map order", () => {
    const counters = {
      totalAttempts: 4,
      successfulRecoveries: 3,
      abortedChains: 1,
      exhaustedChains: 1,
    };
    const parsed = parseRecoveryMetrics({
      ...counters,
      byCategory: {
        good: { attempts: 1, successes: 1 },
        nullRow: null,
        partial: { attempts: 1 },
        badSuccesses: { attempts: 1, successes: "1" },
      },
      byStrategy: { retry: { attempts: 1, successes: 0 }, broken: "nope" },
      errorTypeFrequency: { JSONParseError: 2, bad: "many" },
    }, "metrics-a.json");
    expect(parsed.metrics).toEqual({
      ...counters,
      byCategory: { good: { attempts: 1, successes: 1 } },
      byStrategy: { retry: { attempts: 1, successes: 0 } },
      errorTypeFrequency: { JSONParseError: 2 },
    });
    expect(parsed.warnings).toEqual([
      "metrics-a.json: skipped recovery.byCategory.nullRow (not an object)",
      "metrics-a.json: skipped recovery.byCategory.partial (missing finite counts)",
      "metrics-a.json: skipped recovery.byCategory.badSuccesses (missing finite counts)",
      "metrics-a.json: skipped recovery.byStrategy.broken (not an object)",
      "metrics-a.json: skipped recovery.errorTypeFrequency.bad (not finite)",
    ]);

    const incomplete = parseRecoveryMetrics({
      ...counters,
      byCategory: { broken: "nope" },
      byStrategy: [],
      errorTypeFrequency: {},
    }, "metrics-b.json");
    expect(incomplete.metrics).toBeNull();
    expect(incomplete.warnings).toEqual([
      "metrics-b.json: skipped recovery.byCategory.broken (not an object)",
    ]);

    expect(parseRecoveryMetrics({ ...counters, totalAttempts: "4", byCategory: {}, byStrategy: {}, errorTypeFrequency: {} }, "x"))
      .toEqual({ metrics: null, warnings: [] });
    expect(parseRecoveryMetrics("not-a-record", "x")).toEqual({ metrics: null, warnings: [] });
  });

  it("formats safe epoch timestamps and rejects out-of-range values", () => {
    expect(epochMsToIso(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(epochMsToIso(1_700_000_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(epochMsToIso(Number.NaN)).toBeUndefined();
    expect(epochMsToIso(1e20)).toBeUndefined();
  });
});
