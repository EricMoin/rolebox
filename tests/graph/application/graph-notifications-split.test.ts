/**
 * Phase 3B2 graph notifications split — equivalence coverage for the facade
 * export surface, pure notice derivation and notification rendering moved to
 * focused sibling modules.
 */
import { describe, expect, it } from "vitest";

import * as facade from "../../../src/graph/application/graph-notifications.ts";
import {
  graphNotificationText,
  graphRunNotices,
  type GraphNotification,
} from "../../../src/graph/application/graph-notifications.ts";
import type { TerminalExecutionObservation } from "../../../src/graph/store/graph-store.ts";

type Run = Parameters<typeof graphRunNotices>[0];
type Recorded<T> = { -readonly [K in keyof T]: T[K] };

function runOf(overrides: Partial<Recorded<Run>>): Run {
  return {
    control: undefined,
    stop: undefined,
    nodes: [],
    approvals: [],
    attempts: [],
    decisions: [],
    ...overrides,
  } as unknown as Run;
}

const never = (_executionId: string): TerminalExecutionObservation | undefined => undefined;

describe("P3B2 graph notifications split equivalence", () => {
  it("keeps the same runtime exports on the graph-notifications facade", () => {
    expect(Object.keys(facade).sort()).toEqual([
      "GraphNotifications",
      "graphNotificationText",
      "graphRunNotices",
    ]);
  });

  it("derives terminal control and stop notices before any attention notices", () => {
    const controlled = runOf({
      control: { command: "cancel", reason: "Stop requested" } as never,
      nodes: [{ nodeId: "a", status: "dispatched", attemptId: "a#1" } as never],
    });
    expect(graphRunNotices(controlled, "executing", never)).toEqual([
      { key: "terminal", kind: "stopped", reason: "cancel: Stop requested" },
    ]);

    const retried = runOf({ control: { command: "retry", reason: "Repeat" } as never });
    expect(graphRunNotices(retried, "executing", never)).toEqual([]);

    const stopped = runOf({
      stop: { reason: "loop-exhausted", attemptId: "a#1" } as never,
    });
    expect(graphRunNotices(stopped, "stopped", never)).toEqual([
      { key: "terminal", kind: "stopped", reason: "loop-exhausted" },
    ]);

    const unreachable = runOf({
      stop: { reason: "unreachable-pending-node", blockedNodes: {} } as never,
      nodes: [
        { nodeId: "a", status: "pending" } as never,
        { nodeId: "b", status: "pending" } as never,
      ],
    });
    const [notice] = graphRunNotices(unreachable, "stopped", never);
    expect(notice?.key).toBe("terminal");
    expect(notice?.reason).toContain("unreachable-pending-node:");
    expect(notice?.reason).toContain("pending and unreachable: a, b");

    // A control-stopped state record (no control fact beside it) still yields a
    // legible terminal notice naming the command that stopped the run.
    const controlStopped = runOf({
      stop: { reason: "control-stopped", command: "cancel", stoppedAt: 1 } as never,
      nodes: [{ nodeId: "a", status: "cancelled", attemptId: "a#1" } as never],
    });
    expect(graphRunNotices(controlStopped, "stopped", never)).toEqual([
      {
        key: "terminal",
        kind: "stopped",
        reason: 'control-stopped: the run was stopped by the trusted control command "cancel"',
      },
    ]);
    // When the run control fact is present, the control notice wins (and the
    // state's own control-stopped projection is not repeated).
    const both = runOf({
      control: { command: "budget-stop", reason: "Budget spent" } as never,
      stop: { reason: "control-stopped", command: "budget-stop", stoppedAt: 1 } as never,
      nodes: [{ nodeId: "a", status: "cancelled", attemptId: "a#1" } as never],
    });
    expect(graphRunNotices(both, "stopped", never)).toEqual([
      { key: "terminal", kind: "stopped", reason: "budget-stop: Budget spent" },
    ]);
  });

  it("distinguishes genuine completion from a complete body over pending nodes", () => {
    const complete = runOf({});
    expect(graphRunNotices(complete, "complete", never)).toEqual([
      { key: "terminal", kind: "complete", reason: "All activated graph work completed." },
    ]);

    const stranded = runOf({
      nodes: [
        { nodeId: "ship", status: "pending" } as never,
        { nodeId: "verify", status: "pending" } as never,
      ],
    });
    const notices = graphRunNotices(stranded, "complete", never);
    expect(notices).toEqual([{
      key: "pending:ship,verify",
      kind: "stopped",
      reason:
        "This run is recorded as complete, but 2 node(s) are still pending: ship, verify — " +
        "the run did not finish that work.",
    }]);
  });

  it("emits attention notices in approval, input, dispatch, stop, completion order", () => {
    const run = runOf({
      nodes: [
        {
          nodeId: "a",
          status: "dispatched",
          attemptId: "a#1",
          inputRefusals: [{ reason: "missing" }],
        } as never,
        { nodeId: "b", status: "dispatched", attemptId: "b#1" } as never,
        { nodeId: "d", status: "dispatched", attemptId: "d#1" } as never,
      ],
      approvals: [
        {
          nodeId: "a",
          attemptId: "a#1",
          status: "pending",
          reason: "fallback",
          decisionReason: "why",
        } as never,
        { nodeId: "a", attemptId: "a#1", status: "approved", reason: "ok" } as never,
      ],
      attempts: [
        {
          nodeId: "a",
          attemptId: "a#1",
          execution: { state: "creating", generation: 1, refused: { kind: "unproven-failure" } },
        } as never,
        {
          nodeId: "b",
          attemptId: "b#1",
          execution: { state: "completed", execution: { executionId: "exec-b" } },
        } as never,
        {
          nodeId: "d",
          attemptId: "d#1",
          execution: { state: "completed", execution: { executionId: "exec-d" } },
        } as never,
        {
          nodeId: "c",
          attemptId: "c#1",
          accepted: {},
          execution: { state: "creating", generation: 1, refused: { kind: "unproven-failure" } },
        } as never,
      ],
      decisions: [
        { nodeId: "d", attemptId: "d#1", command: "timeout", reason: "Stop requested" } as never,
      ],
    });
    const observed = new Map<string, TerminalExecutionObservation>([
      ["exec-b", { kind: "completed", reason: "Finished", observedAt: 1 } as TerminalExecutionObservation],
      ["exec-d", { kind: "completed", reason: "Finished", observedAt: 1 } as TerminalExecutionObservation],
    ]);
    const notices = graphRunNotices(run, "executing", (id) => observed.get(id));
    const inputJson = JSON.stringify([{ reason: "missing" }]);
    expect(notices).toEqual([
      {
        key: "approval:a#1:pending",
        kind: "attention",
        nodeId: "a",
        attemptId: "a#1",
        approvalStatus: "pending",
        reason: "Approval pending: why",
      },
      {
        key: expect.stringMatching(/^inputs:a:[0-9a-f]{64}$/),
        kind: "attention",
        nodeId: "a",
        reason: `Required inputs are unavailable: ${inputJson}`,
      },
      {
        key: "dispatch:a#1:1",
        kind: "attention",
        nodeId: "a",
        attemptId: "a#1",
        reason: "Worker launch failed without proof that no execution exists; recovery needs attention.",
      },
      {
        key: "stopped:d#1:timeout",
        kind: "attention",
        nodeId: "d",
        attemptId: "d#1",
        reason:
          "The trusted command timeout stopped attempt d#1 of node d (Stop requested). " +
          "The run continues and this node's dependents stay unreleased — retry the node to " +
          "mint a successor attempt, or cancel the run.",
      },
      {
        key: "unsettled-completion:b#1",
        kind: "attention",
        nodeId: "b",
        attemptId: "b#1",
        reason:
          "The worker execution ended and reported completion, but no outcome was settled " +
          "(no submission arrived and the host derived none) — the attempt stays open.",
      },
    ]);
  });

  it("reports a released dispatch as a pending-launch attention notice", () => {
    const run = runOf({
      nodes: [{ nodeId: "a", status: "dispatched", attemptId: "a#1" } as never],
      attempts: [{
        nodeId: "a",
        attemptId: "a#1",
        execution: { state: "pending", generation: 2, releasedAt: 5 },
      } as never],
    });
    expect(graphRunNotices(run, "executing", never)).toEqual([{
      key: "dispatch:a#1:2",
      kind: "attention",
      nodeId: "a",
      attemptId: "a#1",
      reason: "Worker launch was refused; the dispatch remains pending.",
    }]);
  });

  it("renders the same system reminder with truncated reason", () => {
    const notification: GraphNotification = {
      id: "notify:1",
      graphId: "flow",
      runId: "run-1",
      sessionId: "session-1",
      kind: "complete",
      reason: "x".repeat(1500),
    };
    const complete = graphNotificationText(notification);
    expect(complete.startsWith("<system-reminder>\n[GRAPH COMPLETE]\n")).toBe(true);
    expect(complete).toContain('"notification_id":"notify:1"');
    expect(complete).toContain('"status":"complete"');
    expect(complete).toContain("x".repeat(1200));
    expect(complete).not.toContain("x".repeat(1201));
    expect(complete).toContain(
      'Read graph_status({"graph_id":"flow","run_id":"run-1","format":"json"})',
    );
    expect(complete.endsWith("</system-reminder>")).toBe(true);

    const blocked = graphNotificationText({ ...notification, kind: "attention" });
    expect(blocked.startsWith("<system-reminder>\n[GRAPH BLOCKED]\n")).toBe(true);
  });
});
