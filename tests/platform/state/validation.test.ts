import { describe, expect, it } from "vitest";
import {
  parseDispatchFile,
  parseDispatchTask,
  parseFunctionStateFile,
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

  it("returns null without a tasks array and never throws on primitives", () => {
    expect(parseDispatchFile(null)).toBeNull();
    expect(parseDispatchFile({ tasks: "no" })).toBeNull();
    expect(parseDispatchTask(null)).toBeNull();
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
