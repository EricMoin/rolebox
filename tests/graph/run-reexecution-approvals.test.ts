/**
 * Terminal-graph re-execution — superseded run approvals (split from run-reexecution.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  cleanupReexecTempDirs,
  control,
  openReexecFixture,
  settleWork,
  withStore,
} from "./run-reexecution-fixture.ts";

afterEach(() => {
  cleanupReexecTempDirs();
});

// ── A closed run carries no live approval pause ────────────────────────────

describe("terminal-graph re-execution — superseded run approvals (TC-P2-5)", () => {
  it("expires a pending approval of the closed run in the same order and reports it", async () => {
    const fixture = await openReexecFixture();
    try {
      const raised = await control(fixture, {
        graph_id: fixture.graphId,
        command: "approval-request",
        node_id: "work",
        reason: "hold work#1 for sign-off",
        approver_session_id: "session.approver",
        expires_at: Date.now() + 3_600_000,
      });
      expect(raised.kind).toBe("applied");
      // A node-scoped retry supersedes the paused attempt; the pause on the
      // superseded attempt remains until the run itself closes.
      const retried = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        node_id: "work",
        reason: "replace the paused attempt",
      });
      expect(retried.kind).toBe("applied");
      expect(
        withStore(
          fixture,
          (store) => store.approvals.readApprovalRequest(fixture.graphId, "work#1")?.status,
        ),
      ).toBe("pending");
      expect(await settleWork(fixture, "work#2")).toBe("accepted");
      const firstRunId = withStore(
        fixture,
        (store) => store.runs.readRun(fixture.graphId)?.runId,
      );
      if (firstRunId === undefined) throw new Error("fixture: the run was not minted");

      const ordered = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "re-run the whole graph",
      });
      expect(ordered.kind).toBe("applied");
      expect(
        ordered.expiredApprovals?.map((entry) => [entry.attemptId, entry.status]),
      ).toEqual([["work#1", "expired"]]);
      expect(ordered.expiredApprovals?.[0]?.decisionReason).toContain("retry");
      withStore(fixture, (store) => {
        const request = store.approvals.readApprovalRequest(fixture.graphId, "work#1");
        expect(request).toMatchObject({
          status: "expired",
          runId: firstRunId,
        });
        expect(request?.decisionReason).toContain("retry");
        expect(typeof request?.decidedAt).toBe("number");
        expect(request?.decidedBy).toBeUndefined();
      });
    } finally {
      fixture.host.close();
    }
  });

  it("leaves an approval the closed run already decided standing", async () => {
    const fixture = await openReexecFixture();
    try {
      const raised = await control(fixture, {
        graph_id: fixture.graphId,
        command: "approval-request",
        node_id: "work",
        reason: "hold work#1 for sign-off",
        approver_session_id: "session.approver",
        expires_at: Date.now() + 3_600_000,
      });
      expect(raised.kind).toBe("applied");
      const approved = await control(
        fixture,
        { graph_id: fixture.graphId, command: "approve", node_id: "work", reason: "signed off" },
        "session.approver",
        "agent.approver",
      );
      expect(approved.kind).toBe("applied");
      const retried = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        node_id: "work",
        reason: "replace the signed-off attempt",
      });
      expect(retried.kind).toBe("applied");
      expect(await settleWork(fixture, "work#2")).toBe("accepted");

      const ordered = await control(fixture, {
        graph_id: fixture.graphId,
        command: "retry",
        reason: "re-run the whole graph",
      });
      expect(ordered.kind).toBe("applied");
      expect(ordered.expiredApprovals).toEqual([]);
      expect(
        withStore(
          fixture,
          (store) => store.approvals.readApprovalRequest(fixture.graphId, "work#1")?.status,
        ),
      ).toBe("approved");
    } finally {
      fixture.host.close();
    }
  });
});
