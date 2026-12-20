import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphApplication } from "../../../src/graph/application/graph-application.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import {
  buildDeclaredOutcomeGraph,
  persistDeclaredGraph,
} from "../../../src/graph/tools/declare-graph.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext } from "../../../src/platform/types.ts";
import { EMPTY_VALIDATORS } from "../helpers/host-graph-fixture.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const roots: string[] = [];
const hosts: OutcomeHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) {
    try {
      host.close();
    } catch {
      // Closed already.
    }
  }
  removeTempTrees(roots);
});

function declaration(name: string) {
  return {
    version: 3 as const,
    name,
    nodes: [
      {
        id: "work",
        agent: "worker",
        prompt: "Work",
        outcomes: [{ id: "done" as const }],
      },
    ],
    edges: [],
  };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "outcome-host-recovery-filter-"));
  roots.push(root);
  const storeRoot = join(root, "store");
  const declarations: Array<[string, string]> = [
    ["graph.pi-owned", "pi-session"],
    ["graph.dsh-owned", "dsh-session"],
  ];
  for (const [graphId, sessionId] of declarations) {
    persistDeclaredGraph(
      buildDeclaredOutcomeGraph({ declaration: declaration(graphId) }),
      storeRoot,
    );
    const store = GraphStore.openFile(storeRoot);
    try {
      store.recordInvocationOrigin(
        graphId,
        { sessionId, agent: "orchestrator" },
        Date.now(),
      );
    } finally {
      store.close();
    }
  }
  const deliveries: OutcomeDispatchRequest[] = [];
  const host = OutcomeHost.open({
    workspaceDir: root,
    storeRoot,
    validators: EMPTY_VALIDATORS,
    declareInvocationIdentity: false,
    deliver: (request) => {
      deliveries.push(request);
    },
  });
  hosts.push(host);
  return { host, deliveries };
}

describe("OutcomeHost.recoverDeclaredGraphs session filter", () => {
  it("recovers only graphs whose recorded origin session is in sessionIds", async () => {
    const { host, deliveries } = setup();
    const report = await host.recoverDeclaredGraphs({
      sessionIds: new Set(["pi-session"]),
    });
    expect(report.started).toHaveLength(1);
    expect(report.started[0]).toContain("graph.pi-owned");
    expect(deliveries.map((request) => request.graphId)).toEqual(["graph.pi-owned"]);
  });

  it("keeps the unfiltered sweep when sessionIds is omitted", async () => {
    const { host, deliveries } = setup();
    const report = await host.recoverDeclaredGraphs();
    expect(report.started).toHaveLength(2);
    expect(deliveries.map((request) => request.graphId).sort()).toEqual([
      "graph.dsh-owned",
      "graph.pi-owned",
    ]);
  });

  it("does not expire or report foreign overdue approvals when sessionIds is supplied", async () => {
    const root = mkdtempSync(join(tmpdir(), "outcome-host-recovery-approval-filter-"));
    roots.push(root);
    const storeRoot = join(root, "store");
    let now = Date.now();
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {
        ROLEBOX_GRAPH_APPROVAL_POLICY: JSON.stringify({
          id: "review-policy",
          revision: "1",
          rules: [
            { graphId: "graph.pi-approval", nodeId: "work", approverSessions: ["reviewer"] },
            { graphId: "graph.dsh-approval", nodeId: "work", approverSessions: ["reviewer"] },
          ],
        }),
      },
      clock: () => now,
      declareInvocationIdentity: false,
      deliver: () => {},
    });
    try {
      const tools = app.createTools();
      const context = (sessionID: string): CanonicalToolContext => ({
        sessionID,
        messageID: "message",
        agent: "orchestrator",
        directory: root,
        worktree: root,
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
      });
      const call = async (
        name: "graph_declare" | "graph_control",
        args: Record<string, unknown>,
        sessionID: string,
      ) => JSON.parse(String(await tools[name]!.execute(args, context(sessionID))));
      for (const [graphId, sessionId] of [
        ["graph.pi-approval", "pi-session"],
        ["graph.dsh-approval", "dsh-session"],
      ] as const) {
        await call(
          "graph_declare",
          { declaration: declaration(graphId) },
          sessionId,
        );
        const raised = await call(
          "graph_control",
          {
            graph_id: graphId,
            command: "approval-request",
            node_id: "work",
            reason: "Review required",
            approver_session_id: "reviewer",
            expires_at: now + 1_000,
          },
          sessionId,
        );
        expect(raised.kind).toBe("applied");
      }
      now += 5_000;
      const report = await app.host.recoverDeclaredGraphs({
        sessionIds: new Set(["pi-session"]),
      });
      expect(report.expiredApprovals).toEqual([
        "graph.pi-approval:work:work#1",
      ]);
      const store = GraphStore.openFile(storeRoot);
      try {
        expect(
          store.readApprovalRequest("graph.pi-approval", "work#1")?.status,
        ).toBe("expired");
        expect(
          store.readApprovalRequest("graph.dsh-approval", "work#1")?.status,
        ).toBe("pending");
      } finally {
        store.close();
      }
      // The standalone unfiltered sweep still expires the remaining foreign request.
      expect(
        app.host.sweepApprovalDeadlines(now).map((entry) => entry.graphId),
      ).toEqual(["graph.dsh-approval"]);
    } finally {
      app.close();
    }
  });
});
