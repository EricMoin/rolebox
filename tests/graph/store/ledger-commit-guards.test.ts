import { afterEach, describe, expect, it, vi } from "vitest";

import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import type { GraphAcceptanceBatch } from "../../../src/graph/store/records.ts";
import type { ApprovalRequestRecord } from "../../../src/graph/ledger/types.ts";
import { approvalGrantFor } from "../helpers/approval-policy.ts";
import {
  functionDeclarationCount,
  hasCall,
  literalOccurrences,
  methodDeclarations,
  readSource,
  variableDeclarations,
} from "../../helpers/ast-inspect.ts";

const NOW = 1_700_000_000_000;
const GRAPH = "guards.commit";
const RUN = "guards.commit@run-1";
const NODE = "work";
const ATTEMPT = "work#1";
const PLAN = "plan.commit-guards";
const SUBMISSION = "submission:work#1";

const stores: GraphStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function storeWithRun(): GraphStore {
  const store = GraphStore.openMemory();
  stores.push(store);
  store.runs.mintRun({
    graphId: GRAPH,
    runId: RUN,
    planRevision: PLAN,
    startedAt: NOW,
  });
  return store;
}

function rejectedBatch(proposalDigest = "digest-v1"): GraphAcceptanceBatch {
  return {
    receipt: {
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
      planRevision: PLAN,
      proposalDigest,
      decision: "rejected",
      committedAt: NOW,
    },
  };
}

function acceptedBatch(proposalDigest = "digest-v1"): GraphAcceptanceBatch {
  return {
    receipt: {
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
      planRevision: PLAN,
      proposalDigest,
      decision: "accepted",
      committedAt: NOW + 10,
    },
    acceptedEvent: {
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
      planRevision: PLAN,
      outcomeId: "done",
      acceptedAt: NOW + 10,
    },
    acceptedResult: {
      graphId: GRAPH,
      attemptId: ATTEMPT,
      planRevision: PLAN,
      payload: Object.freeze({ kind: "value" as const, value: { ok: true } }),
      acceptedAt: NOW + 10,
    },
    effects: [
      {
        graphId: GRAPH,
        runId: RUN,
        effectId: "notify:work#1",
        attemptId: ATTEMPT,
        kind: "notify",
        payload: { node: "work" },
        createdAt: NOW + 11,
        status: "pending",
      },
    ],
  };
}

function pendingRequest(): ApprovalRequestRecord {
  return {
    graphId: GRAPH,
    runId: RUN,
    nodeId: NODE,
    attemptId: ATTEMPT,
    status: "pending",
    reason: "hold for review",
    requestedAt: NOW + 1,
    requestedBy: Object.freeze({ sessionId: "session.requester", agentId: "agent.requester" }),
    approverSessionId: "session.approver",
    authority: approvalGrantFor(GRAPH, "session.approver"),
    expiresAt: NOW + 60_000,
  };
}

describe("ledger commit — shared guarded writes keep batch semantics", () => {
  it("supersedes a rejected receipt through the guarded update and replays idempotently", () => {
    const store = storeWithRun();
    expect(store.commitAccepted(rejectedBatch()).kind).toBe("committed");
    expect(store.lookupReceipt({ graphId: GRAPH, attemptId: ATTEMPT, submissionId: SUBMISSION })?.decision)
      .toBe("rejected");

    // Replaying a rejection still answers replayed without writing.
    const replay = store.commitAccepted(rejectedBatch());
    expect(replay.kind).toBe("replayed");
    if (replay.kind !== "replayed") throw new Error("expected replayed");
    expect(replay.receipt.decision).toBe("rejected");

    // An accepted decision supersedes the rejection in place.
    const accepted = store.commitAccepted(acceptedBatch());
    expect(accepted.kind).toBe("committed");
    const receipt = store.lookupReceipt({
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
    });
    expect(receipt?.decision).toBe("accepted");
    expect(receipt?.committedAt).toBe(NOW + 10);
    expect(store.acceptedEvents(GRAPH)).toHaveLength(1);
    expect(store.readAcceptedResult(GRAPH, ATTEMPT)?.payload).toEqual({
      kind: "value",
      value: { ok: true },
    });
    expect(store.pendingEffects(GRAPH, RUN).map((effect) => effect.effectId)).toEqual([
      "notify:work#1",
    ]);

    // The accepted receipt is now final: replay and conflict behave as before.
    expect(store.commitAccepted(acceptedBatch()).kind).toBe("replayed");
    const conflict = store.commitAccepted(acceptedBatch("digest-v2"));
    expect(conflict.kind).toBe("conflict");
    if (conflict.kind === "conflict") {
      expect(conflict.reason).toContain("already committed with proposal digest digest-v1");
      expect(conflict.reason).toContain("this batch carries digest-v2");
    }
    expect(store.acceptedEvents(GRAPH)).toHaveLength(1);
    expect(store.pendingEffects(GRAPH, RUN)).toHaveLength(1);
  });

  it("classifies trust gates before the write and lets an approved request clear the gate", () => {
    const store = storeWithRun();
    expect(store.commitAccepted(rejectedBatch()).kind).toBe("committed");
    expect(store.approvals.raiseApprovalRequest(pendingRequest()).kind).toBe("raised");

    const blocked = store.commitAccepted(acceptedBatch());
    expect(blocked.kind).toBe("approval-blocked");
    expect(store.lookupReceipt({
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
    })?.decision).toBe("rejected");
    expect(store.acceptedEvents(GRAPH)).toEqual([]);

    const decided = store.approvals.decideApprovalRequest({
      graphId: GRAPH,
      runId: RUN,
      nodeId: NODE,
      attemptId: ATTEMPT,
      command: "approve",
      reason: "reviewed",
      decidedAt: NOW + 2,
      decidedBy: { sessionId: "session.approver", agentId: "agent.approver" },
    });
    expect(decided.kind).toBe("decided");

    // The replacement UPDATE's own approval guard (`status <> 'approved'`) lets
    // the approved row through and the batch lands.
    const accepted = store.commitAccepted(acceptedBatch());
    expect(accepted.kind).toBe("committed");
    expect(store.lookupReceipt({
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
    })?.decision).toBe("accepted");
  });

  it("classifies a guarded write refused by a fact committed after the fast path", () => {
    const store = storeWithRun();
    const original = store.blockingApproval.bind(store);
    let calls = 0;
    const spy = vi.spyOn(store, "blockingApproval").mockImplementation((graphId, attemptId) => {
      calls += 1;
      const standing = original(graphId, attemptId);
      if (calls === 1) {
        // Open the window AFTER the fast path observed no request but BEFORE
        // the guarded INSERT runs, so the SQL approval guard is what refuses.
        expect(store.approvals.raiseApprovalRequest(pendingRequest()).kind).toBe("raised");
      }
      return standing;
    });
    try {
      const verdict = store.commitAccepted(acceptedBatch());
      expect(verdict.kind).toBe("approval-blocked");
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(store.lookupReceipt({
      graphId: GRAPH,
      attemptId: ATTEMPT,
      submissionId: SUBMISSION,
    })).toBeUndefined();
    expect(store.acceptedEvents(GRAPH)).toEqual([]);
    expect(store.pendingEffects(GRAPH, RUN)).toEqual([]);
  });

  it("preserves transaction observation and afterCommit delivery around a batch commit", () => {
    const store = GraphStore.openMemory();
    stores.push(store);
    store.runs.mintRun({
      graphId: GRAPH,
      runId: RUN,
      planRevision: PLAN,
      startedAt: NOW,
    });
    const observed: { readonly graphIds: readonly string[]; readonly after: number }[] = [];
    let afterCommits = 0;
    store.observeTransactions({
      beforeCommit: (graphIds) => {
        observed.push({ graphIds, after: afterCommits });
      },
      afterCommit: () => {
        afterCommits += 1;
      },
    });

    expect(store.transaction(() => {
      expect(store.commitAccepted(acceptedBatch()).kind).toBe("committed");
      // The caller's transaction is still open: afterCommit has not run yet.
      expect(afterCommits).toBe(0);
      return "committed";
    })).toBe("committed");
    expect(afterCommits).toBe(1);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.graphIds).toEqual([GRAPH]);

    // A replayed receipt opens no write transaction and delivers no second commit.
    expect(store.commitAccepted(acceptedBatch()).kind).toBe("replayed");
    expect(afterCommits).toBe(1);
    expect(observed).toHaveLength(1);
  });
});

describe("ledger commit — one guarded-write SQL construction", () => {
  const source = readSource("src/graph/store/ledger-tables.ts");

  it("builds both receipt writes from one shared guard list and paired bindings", () => {
    for (const name of [
      "batchWriteGuards",
      "batchGuardClause",
      "boundStatement",
      "receiptWriteStatement",
    ]) {
      expect(functionDeclarationCount(source, name), name).toBeGreaterThan(0);
    }
    expect(variableDeclarations(source, { name: "statement" }).some(variable =>
      variable.initializerText === "receiptWriteStatement(receipt, replacingRejected)"
    )).toBe(true);
    expect(hasCall(source, {
      callee: "receiptWriteStatement",
      args: ["receipt", "replacingRejected"],
      argCount: 2,
    })).toBe(true);
    expect(variableDeclarations(source, { name: "CURRENT_RUN_ID_SQL" })).not.toEqual([]);
    expect(functionDeclarationCount(source, "receiptVerdict")).toBe(1);
    const trustVerdict = methodDeclarations(source, {
      name: "batchTrustVerdict",
      modifier: "private",
    });
    expect(trustVerdict).toHaveLength(1);
    expect(trustVerdict[0]?.parameters.map(parameter => [parameter.name, parameter.typeText]))
      .toEqual([
        ["graphId", "string"],
        ["attemptId", "string"],
      ]);
    // Each guard predicate is spelled once, in the shared builder.
    for (const fragment of [
      "WHERE graph_id = ? AND attempt_id = ? AND command = 'retry'",
      "WHERE graph_id = ? AND attempt_id = ? AND status <> 'approved'",
      "AND command IN (${STOPPING_CONTROL_COMMAND_SQL})",
      "WHERE graph_id = ? AND control_command IS NOT NULL",
    ]) {
      expect(literalOccurrences(source, fragment), fragment).toBe(1);
    }
    const readReceiptStatementCount = functionDeclarationCount(source, "readReceiptStatement");
    const receiptInsertOccurrences = literalOccurrences(
      source,
      "INSERT INTO ${GRAPH_STORE_TABLES.receipts}",
    );
    expect(readReceiptStatementCount + receiptInsertOccurrences).toBe(1);
  });
});
