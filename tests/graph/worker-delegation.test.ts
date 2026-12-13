import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTempTrees } from "./helpers/temp-dirs.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import {
  OutcomeHost,
  WORKER_TOOL_FORBIDDEN_CODE,
  withCancelDelivery,
} from "../../src/graph/host/outcome-host.ts";
import { GraphWait } from "../../src/graph/application/graph-wait.ts";
import { createGraphToolSet } from "../../src/graph/tools/graph-tools.ts";
import { createOutcomeGraphTools } from "../../src/graph/tools/index.ts";
import { createGraphWaitTool } from "../../src/graph/tools/wait.ts";
import type { OutcomeDispatchRequest } from "../../src/graph/outcome/dispatch-effects.ts";
import { createValidatorRegistry } from "../../src/graph/outcome/validators.ts";
import { bindRoleVisibility } from "../../src/platform/role-visibility.ts";
import { workerDelegationToolsForRole } from "../../src/graph/policy/worker-delegation.ts";
import { GraphApplication } from "../../src/graph/application/graph-application.ts";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../src/graph/tools/declare-graph.ts";
import { applyGraphControl } from "../../src/graph/control/application.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../../src/graph/store/schema.ts";
import { queryGraphs } from "../../src/graph/query/graph-query.ts";
import type { OutcomeDispatchEffectKey } from "../../src/graph/outcome/dispatch-effects.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../src/platform/types.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../src/types.ts";

const EMPTY_VALIDATORS = createValidatorRegistry([]);
const tmpDirs: string[] = [];

afterEach(() => {
  removeTempTrees(tmpDirs);
});

function makeRoles(): ResolvedRole[] {
  const base = (id: string, subagents: ResolvedSubAgent[] = []): ResolvedRole => ({
    id,
    config: { name: id, description: id, prompt: id },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents,
  });
  const child = (id: string, subagents: ResolvedSubAgent[] = []): ResolvedSubAgent => ({
    ...base(id, subagents),
    parentId: id.split("--").slice(0, -1).join("--"),
    inheritedFrom: {},
  });
  return [
    base("emperor"),
    base("engineer", [
      child("engineer--lead", [
        child("engineer--lead--leaf"),
      ]),
    ]),
  ];
}

function makeContext(sessionID: string, agent: string, directory: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m1",
    agent,
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

function createMultiLevelFixture(opts: { cancelAnswer?: "confirmed" | "requested" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "worker-delegation-"));
  tmpDirs.push(dir);
  const storeRoot = join(dir, "host-store");
  mkdirSync(storeRoot, { recursive: true });

  const roles = makeRoles();
  const dispatched: Array<{ request: OutcomeDispatchRequest; sessionId: string }> = [];
  const cancelledSessions: string[] = [];
  let cancelMode: "confirmed" | "requested" = opts.cancelAnswer ?? "confirmed";
  const sessionRoles = new Map<string, string>([
    ["session-root", "emperor"],
    ["session-root-2", "emperor"],
  ]);

  let host: OutcomeHost | undefined;
  const opened = OutcomeHost.open({
    workspaceDir: dir,
    storeRoot,
    deliver: (request, effect) => {
      const workerSessionId = `worker:${request.graphId}:${request.attemptId}`;
      sessionRoles.set(workerSessionId, request.agent);
      dispatched.push({ request, sessionId: workerSessionId });
      host?.confirmExecution(effect, { executionId: workerSessionId });
    },
    cancelExecution: {
      cancel: async probe => {
        if (probe.execution?.executionId) {
          cancelledSessions.push(probe.execution.executionId);
          return { kind: cancelMode, reason: "cancelled in test" };
        }
        return { kind: "unsupported", reason: "no execution" };
      },
    },
    validators: EMPTY_VALIDATORS,
    declareInvocationIdentity: false,
    workerSessionOf: execution => execution.executionId,
    workerDelegationToolsOf: (_invocation, workerAgent) => workerDelegationToolsForRole(roles, workerAgent),
  });
  host = opened;

  const waiter = new GraphWait(storeRoot);
  const toolset = createGraphToolSet({
    stateDir: dir,
    credentialIsolation: opened.credentialIsolation,
    hostIdentity: opened.workerIdentity,
    outcomeDispatch: opened.dispatch,
    outcomeValidators: EMPTY_VALIDATORS,
    outcomeArtifactRoot: dir,
    onGraphDeclared: (graphId, sessionId, agent) =>
      opened.startDeclaredGraph(graphId, { sessionId, agent }),
  });

  const roleOf = (sessionId?: string) => (sessionId ? sessionRoles.get(sessionId) : undefined);
  const agentOf = (sessionId?: string) => roleOf(sessionId) ?? "";
  const rawTools: Record<string, CanonicalToolDef> = {
    ...withCancelDelivery(createOutcomeGraphTools(toolset, { getEffectiveAgent: agentOf }), opened),
    graph_wait: createGraphWaitTool(waiter),
  };
  const bound = opened.bindTools(rawTools, agentOf);
  const tools = bindRoleVisibility(
    bound,
    roles,
    roleOf,
    sessionId => Boolean(sessionId && opened.workerPrincipalOf(sessionId)),
  );

  return {
    dir,
    storeRoot,
    roles,
    host: opened,
    waiter,
    tools,
    dispatched,
    cancelledSessions,
    setCancelMode: (mode: "confirmed" | "requested") => { cancelMode = mode; },
    contextOf: (sessionId: string) => makeContext(sessionId, "", dir),
    close: () => {
      waiter.close();
      opened.close();
    },
  };
}

function singleNodeGraph(name: string, nodeId: string, agent: string): GraphDeclarationV3 {
  return {
    version: 3,
    name,
    nodes: [{ id: nodeId, agent, prompt: `Run ${nodeId}`, outcomes: [{ id: "done" }] }],
    edges: [],
  };
}

describe("multi-level worker graph delegation", () => {
  it("runs root -> top-level worker -> nested worker -> leaf end-to-end while preserving session isolation and downward-only visibility", async () => {
    const f = createMultiLevelFixture();
    try {
      // 1. Root session (emperor) dispatches top-level role `engineer`.
      const rootDecl = JSON.parse(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      )));
      expect(rootDecl.start.kind).toBe("started");
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      expect(engDispatch.request.agent).toBe("engineer");

      // 2. Top-level worker `engineer` is bound as a worker:
      //    - cannot target top-level roles (`emperor` or `engineer`)
      //    - cannot inspect or cancel parent graph `g-root`
      //    - cannot hijack `g-root` by re-declaring the same name
      //    - cannot call `graph_audit`
      const engCtx = f.contextOf(engDispatch.sessionId);
      expect(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-bad-lateral", "back", "emperor") },
        engCtx,
      ))).toContain("graph_declare refused");
      expect(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-bad-self", "self", "engineer") },
        engCtx,
      ))).toContain("graph_declare refused");
      expect(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer--lead") },
        engCtx,
      ))).toContain("already declared by another session");

      const engStatusOnParent = String(await f.tools.graph_status.execute(
        { graph_id: "g-root", format: "json" },
        engCtx,
      ));
      expect(engStatusOnParent).not.toContain(engDispatch.request.credential);
      expect(engStatusOnParent).not.toContain('"graphId": "g-root"');

      const engControlOnParent = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "unauthorized" },
        engCtx,
      )));
      expect(engControlOnParent.kind).toBe("refused");
      expect(engControlOnParent.refusals[0].code).toBe("control-not-authorized");

      const engAudit = JSON.parse(String(await f.tools.graph_audit.execute({}, engCtx)));
      expect(engAudit.refused).toBe(true);
      expect(engAudit.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);

      // 3. `engineer` declares child graph `g-eng` targeting its direct child `engineer--lead`, and waits via graph_wait.
      const engDecl = JSON.parse(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-eng", "lead", "engineer--lead") },
        engCtx,
      )));
      expect(engDecl.start.kind).toBe("started");
      const leadDispatch = f.dispatched.find(d => d.request.graphId === "g-eng")!;
      const engWaitPromise = f.tools.graph_wait.execute({ graph_id: "g-eng", timeout_ms: 5_000 }, engCtx);

      // 4. `engineer--lead` declares child graph `g-lead` targeting its direct child `engineer--lead--leaf`, and waits.
      const leadCtx = f.contextOf(leadDispatch.sessionId);
      const leadDecl = JSON.parse(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-lead", "leaf", "engineer--lead--leaf") },
        leadCtx,
      )));
      expect(leadDecl.start.kind).toBe("started");
      const leafDispatch = f.dispatched.find(d => d.request.graphId === "g-lead")!;
      const leadWaitPromise = f.tools.graph_wait.execute({ graph_id: "g-lead", timeout_ms: 5_000 }, leadCtx);

      // 5. Leaf worker `engineer--lead--leaf` has NO subagents: refused on graph_declare/graph_wait/graph_status/graph_control.
      const leafCtx = f.contextOf(leafDispatch.sessionId);
      const leafDeclare = String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-leaf", "x", "emperor") },
        leafCtx,
      ));
      expect(leafDeclare).toContain("graph_declare refused");
      for (const toolName of ["graph_wait", "graph_status", "graph_control"] as const) {
        const res = JSON.parse(String(await f.tools[toolName].execute(
          toolName === "graph_wait" ? { graph_id: "g-lead" }
            : toolName === "graph_control" ? { graph_id: "g-lead", command: "cancel", reason: "nope" }
              : {},
          leafCtx,
        )));
        expect(res.refused).toBe(true);
        expect(res.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);
      }

      // 6. Bottom-up settlement: leaf -> lead -> engineer -> root!
      const leafSubmit = JSON.parse(String(await f.tools.graph_submit_outcome.execute({
        graph_id: "g-lead",
        node_id: "leaf",
        outcome_id: "done",
        credential: leafDispatch.request.credential,
        data: { from: "leaf" },
      }, leafCtx)));
      expect(leafSubmit.decision).toBe("accepted");

      const leadWait = JSON.parse(String(await leadWaitPromise));
      expect(leadWait.status).toBe("complete");
      expect(JSON.stringify(leadWait.graph)).toContain('"from":"leaf"');

      const leadSubmit = JSON.parse(String(await f.tools.graph_submit_outcome.execute({
        graph_id: "g-eng",
        node_id: "lead",
        outcome_id: "done",
        credential: leadDispatch.request.credential,
        data: { from: "lead", child: "leaf" },
      }, leadCtx)));
      expect(leadSubmit.decision).toBe("accepted");

      const engWait = JSON.parse(String(await engWaitPromise));
      expect(engWait.status).toBe("complete");
      expect(JSON.stringify(engWait.graph)).toContain('"from":"lead"');

      const engSubmit = JSON.parse(String(await f.tools.graph_submit_outcome.execute({
        graph_id: "g-root",
        node_id: "eng",
        outcome_id: "done",
        credential: engDispatch.request.credential,
        data: { summary: "all-levels-done" },
      }, engCtx)));
      expect(engSubmit.decision).toBe("accepted");

      const rootStatus = String(await f.tools.graph_status.execute(
        { graph_id: "g-root", format: "json", include_output: true },
        f.contextOf("session-root"),
      ));
      expect(rootStatus).toContain('"phase": "complete"');
      expect(rootStatus).toContain("all-levels-done");
    } finally {
      f.close();
    }
  });

  it("cascades cancellation from parent graph down through nested child graphs", async () => {
    const f = createMultiLevelFixture();
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-eng", "lead", "engineer--lead") },
        f.contextOf(engDispatch.sessionId),
      );
      const leadDispatch = f.dispatched.find(d => d.request.graphId === "g-eng")!;
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-lead", "leaf", "engineer--lead--leaf") },
        f.contextOf(leadDispatch.sessionId),
      );
      const leafDispatch = f.dispatched.find(d => d.request.graphId === "g-lead")!;
      const attempts = [engDispatch, leadDispatch, leafDispatch].map((dispatch) => ({
        graphId: dispatch.request.graphId,
        nodeId: dispatch.request.nodeId,
        attemptId: dispatch.request.attemptId,
      }));
      expect(attempts).toHaveLength(3);
      for (const attempt of attempts) {
        expect(f.host.credentials.has(attempt)).toBe(true);
      }

      const cancelled = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "operator aborted" },
        f.contextOf("session-root"),
      )));
      expect(cancelled.kind).toBe("applied");

      // Every descendant execution should have been cancelled in order
      expect(f.cancelledSessions).toContain(engDispatch.sessionId);
      expect(f.cancelledSessions).toContain(leadDispatch.sessionId);
      expect(f.cancelledSessions).toContain(leafDispatch.sessionId);

      // Child graphs are durably stopped (note: worker's own graph_status is now revoked
      // because its parent attempt is stopped; read via GraphStore/host directly).
      const engChildStatus = await f.tools.graph_status.execute(
        { graph_id: "g-eng", format: "json" },
        f.contextOf(engDispatch.sessionId),
      );
      expect(JSON.parse(String(engChildStatus)).code).toBe(WORKER_TOOL_FORBIDDEN_CODE);
      const { queryGraphs } = await import("../../src/graph/query/graph-query.ts");
      const all = queryGraphs(f.storeRoot).graphs;
      expect(all.find(g => g.graphId === "g-eng")?.phase).toBe("stopped");
      expect(all.find(g => g.graphId === "g-lead")?.phase).toBe("stopped");
      // Each cancelled attempt's delivered credential is forgotten by the host.
      for (const attempt of attempts) {
        expect(f.host.credentials.has(attempt)).toBe(false);
        expect(f.host.credentials.durableRecord(attempt)).toBeUndefined();
      }
    } finally {
      f.close();
    }
  });

  it("atomically binds owner on concurrent identical graph_declare calls and forbids ownership overwrite", async () => {
    const f = createMultiLevelFixture();
    try {
      const decl = singleNodeGraph("shared-name", "eng", "engineer");
      const [firstRaw, secondRaw] = await Promise.all([
        f.tools.graph_declare.execute({ declaration: decl }, f.contextOf("session-root")),
        f.tools.graph_declare.execute({ declaration: decl }, f.contextOf("session-root-2")),
      ]);
      const results = [String(firstRaw), String(secondRaw)];
      const succeeded = results.filter(r => !r.includes("graph_declare failed:") && !r.includes("already declared by another session"));
      const refused = results.filter(r => r.includes("already declared by another session"));
      expect(succeeded).toHaveLength(1);
      expect(refused).toHaveLength(1);

      // Direct startDeclaredGraph from the non-owning session is also refused and never overwrites ownership.
      const winnerSession = results[0] === succeeded[0] ? "session-root" : "session-root-2";
      const loserSession = winnerSession === "session-root" ? "session-root-2" : "session-root";
      const hijackStart = await f.host.startDeclaredGraph("shared-name", { sessionId: loserSession, agent: "emperor" });
      expect(hijackStart.kind).toBe("refused");

      // Winner still controls and inspects its own graph.
      const winnerStatus = String(await f.tools.graph_status.execute(
        { graph_id: "shared-name", format: "json" },
        f.contextOf(winnerSession),
      ));
      expect(winnerStatus).toContain('"graphId": "shared-name"');
      const loserStatus = String(await f.tools.graph_status.execute(
        { graph_id: "shared-name", format: "json" },
        f.contextOf(loserSession),
      ));
      expect(loserStatus).not.toContain('"graphId": "shared-name"');
    } finally {
      f.close();
    }
  });

  it("blocks a still-running worker from declaring or starting new child graphs after its parent attempt is cancelled", async () => {
    const f = createMultiLevelFixture({ cancelAnswer: "requested" });
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;

      // Parent cancels g-root; platform only answered `requested` (worker still alive).
      const cancelled = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "abort parent" },
        f.contextOf("session-root"),
      )));
      expect(cancelled.kind).toBe("applied");

      // Worker tries to declare a new child graph after parent stop -> refused at tool boundary.
      const lateDeclare = JSON.parse(String(await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-orphan", "lead", "engineer--lead") },
        f.contextOf(engDispatch.sessionId),
      )));
      expect(lateDeclare.refused).toBe(true);
      expect(lateDeclare.code).toBe(WORKER_TOOL_FORBIDDEN_CODE);

      // Even if a declaration already existed, startDeclaredGraph refuses to start under a stopped parent attempt.
      const lateStart = await f.host.startDeclaredGraph("g-orphan", {
        sessionId: engDispatch.sessionId,
        agent: "engineer",
      });
      expect(lateStart.kind).toBe("refused");
      if (lateStart.kind === "refused") {
        expect(lateStart.refusals[0]?.code).toBe("graph-stopped");
      }
    } finally {
      f.close();
    }
  });

  it("cascades cancellation to active child graphs on manual graph_control(command: 'failure')", async () => {
    const f = createMultiLevelFixture();
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-eng", "lead", "engineer--lead") },
        f.contextOf(engDispatch.sessionId),
      );
      const leadDispatch = f.dispatched.find(d => d.request.graphId === "g-eng")!;

      // Manually mark parent node `eng` failed via graph_control(command: "failure").
      const failed = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "failure", node_id: "eng", reason: "manual node failure" },
        f.contextOf("session-root"),
      )));
      expect(failed.kind).toBe("applied");

      // Active child graph `g-eng` must be cancelled and its worker `lead` cancelled.
      expect(f.cancelledSessions).toContain(leadDispatch.sessionId);
      const { queryGraphs } = await import("../../src/graph/query/graph-query.ts");
      expect(queryGraphs(f.storeRoot).graphs.find(g => g.graphId === "g-eng")?.phase).toBe("stopped");
    } finally {
      f.close();
    }
  });

  it("preserves already-completed child graphs when cancelling the parent graph", async () => {
    const f = createMultiLevelFixture();
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      const engCtx = f.contextOf(engDispatch.sessionId);

      // Child graph 1 completes normally.
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-done", "lead", "engineer--lead") },
        engCtx,
      );
      const doneLead = f.dispatched.find(d => d.request.graphId === "g-done")!;
      const submit = JSON.parse(String(await f.tools.graph_submit_outcome.execute({
        graph_id: "g-done",
        node_id: "lead",
        outcome_id: "done",
        credential: doneLead.request.credential,
        data: { result: "preserved" },
      }, f.contextOf(doneLead.sessionId))));
      expect(submit.decision).toBe("accepted");

      // Child graph 2 is still running.
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-running", "lead", "engineer--lead") },
        engCtx,
      );
      const runningLead = f.dispatched.find(d => d.request.graphId === "g-running")!;

      // Now cancel parent graph `g-root`.
      const cancelled = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "parent aborted" },
        f.contextOf("session-root"),
      )));
      expect(cancelled.kind).toBe("applied");

      const all = queryGraphs(f.storeRoot).graphs;
      expect(all.find(g => g.graphId === "g-done")?.phase).toBe("complete");
      expect(all.find(g => g.graphId === "g-running")?.phase).toBe("stopped");
      expect(f.cancelledSessions).toContain(runningLead.sessionId);
      expect(f.cancelledSessions).not.toContain(doneLead.sessionId);
    } finally {
      f.close();
    }
  });

  it("refuses starting an unstarted child graph when parent cancellation races startDeclaredGraph", async () => {
    const f = createMultiLevelFixture();
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      // Persist an unstarted child graph owned by the active worker.
      const childBuilt = buildDeclaredOutcomeGraph({
        declaration: singleNodeGraph("g-race", "lead", "engineer--lead"),
      });
      expect(persistDeclaredGraph(childBuilt, f.storeRoot, {
        sessionId: engDispatch.sessionId,
        agent: "engineer",
      })).toBe(true);

      // Start child without awaiting, then immediately cancel parent and deliver cancels concurrently.
      const startPromise = f.host.startDeclaredGraph("g-race", {
        sessionId: engDispatch.sessionId,
        agent: "engineer",
      });
      const store = GraphStore.openFile(f.storeRoot);
      try {
        const applied = applyGraphControl(store, {
          graphId: "g-root",
          command: "cancel",
          principal: { sessionId: "session-root" },
          reason: "concurrent cancel",
          at: Date.now(),
        });
        expect(applied.kind).toBe("applied");
      } finally {
        store.close();
      }
      const [childStart] = await Promise.all([
        startPromise,
        f.host.deliverCancelIntents("g-root"),
      ]);

      expect(childStart.kind).toBe("refused");
      if (childStart.kind === "refused") {
        expect(childStart.refusals[0]?.code).toBe("graph-stopped");
      }
      expect(f.dispatched.some(d => d.request.graphId === "g-race")).toBe(false);
      const graphs = queryGraphs(f.storeRoot).graphs;
      expect(graphs.find(g => g.graphId === "g-root")?.phase).toBe("stopped");
      expect(graphs.find(g => g.graphId === "g-race")?.current).toBeUndefined();
    } finally {
      f.close();
    }
  });

  it("replays unconfirmed cancellation on already-stopped child graphs and recovers them across restart", async () => {
    const f = createMultiLevelFixture({ cancelAnswer: "requested" });
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const engDispatch = f.dispatched.find(d => d.request.graphId === "g-root")!;
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-child", "lead", "engineer--lead") },
        f.contextOf(engDispatch.sessionId),
      );
      const leadDispatch = f.dispatched.find(d => d.request.graphId === "g-child")!;

      // First cancel returns `requested` for both parent and child; child is now `stopped` with unconfirmed cancel effect.
      const cancelled = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "stop all" },
        f.contextOf("session-root"),
      )));
      expect(cancelled.kind).toBe("applied");
      expect(f.cancelledSessions).toEqual([engDispatch.sessionId, leadDispatch.sessionId]);
      expect(queryGraphs(f.storeRoot).graphs.find(g => g.graphId === "g-child")?.phase).toBe("stopped");

      // Replaying parent cancel delivery after platform can confirm must re-deliver to the stopped child too.
      f.setCancelMode("confirmed");
      await f.host.deliverCancelIntents("g-root");
      expect(f.cancelledSessions.filter(s => s === leadDispatch.sessionId)).toHaveLength(2);

      // Test restart recovery with a fresh unconfirmed stopped child graph named alphabetically before its parent.
      const f2 = createMultiLevelFixture({ cancelAnswer: "requested" });
      try {
        await f2.tools.graph_declare.execute(
          { declaration: singleNodeGraph("g-root", "eng", "engineer") },
          f2.contextOf("session-root"),
        );
        const eng2 = f2.dispatched.find(d => d.request.graphId === "g-root")!;
        await f2.tools.graph_declare.execute(
          { declaration: singleNodeGraph("a-child", "lead", "engineer--lead") },
          f2.contextOf(eng2.sessionId),
        );
        const lead2 = f2.dispatched.find(d => d.request.graphId === "a-child")!;
        await f2.tools.graph_control.execute(
          { graph_id: "g-root", command: "cancel", reason: "crash before confirm" },
          f2.contextOf("session-root"),
        );
        f2.close();

        const recoveredCancels: string[] = [];
        const reopened = OutcomeHost.open({
          workspaceDir: f2.dir,
          storeRoot: f2.storeRoot,
          deliver: () => {},
          declareInvocationIdentity: false,
          workerSessionOf: execution => execution.executionId,
          workerDelegationToolsOf: (_inv, id) => workerDelegationToolsForRole(f2.roles, id),
          cancelExecution: {
            cancel: async probe => {
              if (probe.execution?.executionId) recoveredCancels.push(probe.execution.executionId);
              return { kind: "confirmed" as const, reason: "confirmed on recovery" };
            },
          },
        });
        try {
          const report = await reopened.recoverDeclaredGraphs();
          expect(report.refused).toEqual([]);
          expect(recoveredCancels).toContain(lead2.sessionId);
          expect(recoveredCancels).toContain(eng2.sessionId);
          const verifyStore = GraphStore.openFile(f2.storeRoot);
          try {
            const childCancel = verifyStore.all(
              `SELECT status FROM ${GRAPH_STORE_TABLES.pendingEffects} WHERE graph_id = 'a-child' AND kind = 'cancel'`,
            );
            expect(childCancel).toEqual([{ status: "done" }]);
          } finally {
            verifyStore.close();
          }
        } finally {
          reopened.close();
        }
      } finally {
        f2.close();
      }
    } finally {
      f.close();
    }
  });

  it("reclaims active child graphs of a superseded attempt when the parent node is retried", async () => {
    const f = createMultiLevelFixture({ cancelAnswer: "requested" });
    try {
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        f.contextOf("session-root"),
      );
      const eng1 = f.dispatched.find(d => d.request.graphId === "g-root")!;
      await f.tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-child-1", "lead", "engineer--lead") },
        f.contextOf(eng1.sessionId),
      );
      const lead1 = f.dispatched.find(d => d.request.graphId === "g-child-1")!;

      // Directly retry parent node `eng` without prior failure/timeout.
      const retried = JSON.parse(String(await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "retry", node_id: "eng", reason: "retry parent attempt" },
        f.contextOf("session-root"),
      )));
      expect(retried.kind).toBe("applied");

      // Old attempt's child graph was stopped and its worker received a cancel request; new attempt was dispatched.
      expect(f.cancelledSessions).toContain(lead1.sessionId);
      expect(queryGraphs(f.storeRoot).graphs.find(g => g.graphId === "g-child-1")?.phase).toBe("stopped");
      const eng2 = f.dispatched.find(d => d.request.graphId === "g-root" && d.request.attemptId !== eng1.request.attemptId)!;
      expect(eng2).toBeDefined();

      // Subsequent parent cancel also replays unconfirmed cancellation for the superseded attempt's child graph.
      f.setCancelMode("confirmed");
      await f.tools.graph_control.execute(
        { graph_id: "g-root", command: "cancel", reason: "stop root" },
        f.contextOf("session-root"),
      );
      expect(f.cancelledSessions.filter(s => s === lead1.sessionId)).toHaveLength(2);
      expect(f.cancelledSessions).toContain(eng2.sessionId);
    } finally {
      f.close();
    }
  });

  it("forbids a delegating worker from calling graph_control approve/reject on parent graphs even if listed as approver", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-worker-approval-scope-"));
    tmpDirs.push(root);
    const storeRoot = join(root, "store");
    const roles = makeRoles();
    const sessionRoles = new Map<string, string>([
      ["session-root", "emperor"],
      ["session-reviewer", "emperor"],
    ]);
    const dispatched: Array<{ request: OutcomeDispatchRequest; effect: OutcomeDispatchEffectKey; sessionId: string }> = [];
    const approvalPolicy = JSON.stringify({
      id: "strict-worker-scope",
      revision: "1",
      rules: [
        {
          graphId: "g-root",
          nodeId: "eng",
          approverSessions: ["worker-session-1", "session-reviewer"],
        },
        {
          graphId: "g-root-review",
          nodeId: "eng",
          approverSessions: ["session-reviewer"],
        },
      ],
    });
    let app!: GraphApplication;
    app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      declareInvocationIdentity: false,
      env: { ROLEBOX_GRAPH_APPROVAL_POLICY: approvalPolicy },
      workerSessionOf: execution => execution.executionId,
      workerDelegationToolsOf: (_inv, workerRoleId) => workerDelegationToolsForRole(roles, workerRoleId),
      deliver: (request, effect) => {
        const sid = `worker-session-${dispatched.length + 1}`;
        sessionRoles.set(sid, request.agent);
        dispatched.push({ request, effect, sessionId: sid });
        app.host.confirmExecution(effect, { executionId: sid });
      },
    });
    try {
      const tools = app.createTools(sid => (sid ? sessionRoles.get(sid) ?? "" : ""));
      const ctxOf = (sid: string): CanonicalToolContext => makeContext(sid, sessionRoles.get(sid) ?? "", root);

      await tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root", "eng", "engineer") },
        ctxOf("session-root"),
      );
      const eng = dispatched[0]!;
      expect(eng.sessionId).toBe("worker-session-1");

      // Even before any approval request exists, worker cannot probe parent graph via approve.
      const probeBefore = JSON.parse(String(await tools.graph_control.execute(
        { graph_id: "g-root", command: "approve", node_id: "eng", reason: "probe" },
        ctxOf(eng.sessionId),
      )));
      expect(probeBefore.kind).toBe("refused");
      expect(probeBefore.refusals[0].code).toBe("control-not-authorized");
      expect(JSON.stringify(probeBefore)).not.toContain("eng#1");

      // Parent requests approval.
      const requested = JSON.parse(String(await tools.graph_control.execute(
        {
          graph_id: "g-root",
          command: "approval-request",
          node_id: "eng",
          reason: "needs review",
          approver_session_id: "worker-session-1",
          expires_at: Date.now() + 60_000,
        },
        ctxOf("session-root"),
      )));
      expect(requested.kind).toBe("applied");

      // Worker is STILL refused on approve and reject despite policy listing its session.
      for (const command of ["approve", "reject"] as const) {
        const attempt = JSON.parse(String(await tools.graph_control.execute(
          { graph_id: "g-root", command, node_id: "eng", reason: "self-approve" },
          ctxOf(eng.sessionId),
        )));
        expect(attempt.kind).toBe("refused");
        expect(attempt.refusals[0].code).toBe("control-not-authorized");
      }

      // Non-worker approver session still works normally on an approval request addressed to it.
      const reviewedGraph = await tools.graph_declare.execute(
        { declaration: singleNodeGraph("g-root-review", "eng", "engineer") },
        ctxOf("session-root"),
      );
      expect(JSON.parse(String(reviewedGraph)).start.kind).toBe("started");
      const req2 = JSON.parse(String(await tools.graph_control.execute(
        {
          graph_id: "g-root-review",
          command: "approval-request",
          node_id: "eng",
          reason: "needs external review",
          approver_session_id: "session-reviewer",
          expires_at: Date.now() + 60_000,
        },
        ctxOf("session-root"),
      )));
      expect(req2.kind).toBe("applied");
      const reviewed = JSON.parse(String(await tools.graph_control.execute(
        { graph_id: "g-root-review", command: "approve", node_id: "eng", reason: "independent review" },
        ctxOf("session-reviewer"),
      )));
      expect(reviewed.kind).toBe("applied");
    } finally {
      app.close();
    }
  });

  it("refuses claiming an unowned legacy graph when persisting its origin fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rolebox-unowned-claim-"));
    tmpDirs.push(dir);
    const declaration = singleNodeGraph("legacy-graph", "work", "engineer");
    const built = buildDeclaredOutcomeGraph({ declaration });
    const storeRoot = join(dir, ".rolebox", "state");
    mkdirSync(storeRoot, { recursive: true });
    // Persist definition WITHOUT an invocation origin (legacy/unattributed record).
    expect(persistDeclaredGraph(built, storeRoot)).toBe(true);

    let startCalls = 0;
    const toolset = createGraphToolSet({
      stateDir: dir,
      onGraphDeclared: () => { startCalls += 1; },
    });

    // Add a TEMP trigger on the shared connection that aborts origin writes.
    const store = GraphStore.openFile(storeRoot);
    try {
      store.run(
        `CREATE TEMP TRIGGER fail_origin_insert BEFORE INSERT ON ${GRAPH_STORE_TABLES.origins}
         BEGIN SELECT RAISE(ABORT, 'simulated origin write failure'); END`,
      );
      const res = await toolset.graph_declare_and_start(
        { declaration },
        "session-a",
        "emperor",
      );
      expect(res.persisted).toBe(false);
      expect(res.start).toEqual({ kind: "blocked", reason: "Declaration was not persisted" });
      expect(startCalls).toBe(0);
      expect(store.readInvocationOrigin("legacy-graph")).toBeUndefined();

      // Drop the failing trigger: session-a can now claim cleanly, and session-b is refused.
      store.run("DROP TRIGGER temp.fail_origin_insert");
      const claimed = await toolset.graph_declare_and_start(
        { declaration },
        "session-a",
        "emperor",
      );
      expect(claimed.persisted).toBe(true);
      expect(startCalls).toBe(1);
      expect(store.readInvocationOrigin("legacy-graph")?.sessionId).toBe("session-a");

      await expect(
        toolset.graph_declare_and_start({ declaration }, "session-b", "emperor"),
      ).rejects.toThrow("already declared by another session");
    } finally {
      store.close();
    }
  });
});
