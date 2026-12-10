import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutcomeHost } from "../../src/graph/host/outcome-host.ts";
import { HostDispatchCompletionBridge } from "../../src/graph/host/completion-bridge.ts";
import { HostCredentialVault } from "../../src/graph/host/credential-vault.ts";
import { HostExecutionIndex } from "../../src/graph/host/execution-index.ts";
import { HostOutcomeDispatch } from "../../src/graph/host/dispatch-host.ts";
import { dispatchEffectKeyOf } from "../../src/graph/outcome/dispatch-effects.ts";
import { GraphApplication } from "../../src/graph/application/graph-application.ts";
import { subscribeLogRecords } from "../../src/log/index.ts";
import { makeToolContext } from "../asset/helpers.ts";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../src/graph/tools/declare-graph.ts";
import {
  AUTHORIZED,
  EMPTY_VALIDATORS,
  GRAPH_ID,
  PLAIN_GRAPH_ID,
  naturalDeclaration,
  plainDeclaration,
} from "./helpers/host-graph-fixture.ts";

const roots: string[] = [];
const hosts: OutcomeHost[] = [];
const apps: GraphApplication[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.close();
  for (const host of hosts.splice(0)) host.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempRoot(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("host per-attempt resources are released", () => {
  it("forgets the accepted completion's credential, binding and execution-reading caches", async () => {
    const root = tempRoot("host-release-");
    const storeRoot = join(root, "store");
    persistDeclaredGraph(buildDeclaredOutcomeGraph({ declaration: naturalDeclaration(), completionPolicies: AUTHORIZED }), storeRoot);
    const delivered: Array<{ effect: ReturnType<typeof dispatchEffectKeyOf>; credential: string }> = [];
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot,
      durability: "file",
      validators: EMPTY_VALIDATORS,
      completionPolicies: AUTHORIZED,
      deliver: (request, effect) => { delivered.push({ effect, credential: request.credential }); },
    });
    hosts.push(host);
    await host.startDeclaredGraph(GRAPH_ID, { sessionId: "session-1", agent: "agent.orchestrator" });
    const runtimes = (host as unknown as { runtimes: { pinnedCount: number } }).runtimes;
    expect(runtimes.pinnedCount).toBe(0);
    const first = delivered[0]!;
    const identity = { graphId: GRAPH_ID, nodeId: "work", attemptId: "work#1" };
    expect(host.confirmExecution(first.effect, { executionId: "exec-1" })).toBe(true);
    // The claim token stays while the creation can still be re-reported, and
    // is dropped together with the terminal attempt's other resources.
    expect((host as unknown as { executions: HostExecutionIndex }).executions.claimCount).toBe(1);
    expect(host.credentials.resolve(identity)).toBe(first.credential);
    expect(host.credentials.durableRecord(identity)).toBe("not-retained");

    const report = await host.complete(GRAPH_ID, "work#1");
    expect(report.kind).toBe("settled");
    expect(report.kind === "settled" && report.settlement.kind).toBe("accepted");
    expect(runtimes.pinnedCount).toBe(0);
    expect(host.credentials.resolve(identity)).toBeUndefined();
    expect(host.credentials.durableRecord(identity)).toBeUndefined();
    expect(host.dispatch.namedExecutionOf(first.effect)).toBeUndefined();
    // The successor's own claim remains until that attempt is released.
    expect((host as unknown as { executions: HostExecutionIndex }).executions.claimCount).toBe(1);
    const bridges = (host as unknown as {
      bridges: Map<string, { bound: number; cachedBindingFor(attempt: { graphId: string; attemptId: string }): unknown }>;
    }).bridges;
    const bridge = bridges.get(GRAPH_ID)!;
    expect(bridge.cachedBindingFor({ graphId: GRAPH_ID, attemptId: "work#1" })).toBeUndefined();
    // The successor's delivery binding remains live until that attempt settles.
    expect(bridge.bound).toBe(1);
    expect(bridge.cachedBindingFor({ graphId: GRAPH_ID, attemptId: "ship#2" })).toBeDefined();
    host.confirmExecution(delivered[1]!.effect, { executionId: "exec-2" });
    expect((await host.complete(GRAPH_ID, "ship#2")).kind).toBe("settled");
    expect(bridges.has(GRAPH_ID)).toBe(false);
    expect((host as unknown as { executions: HostExecutionIndex }).executions.claimCount).toBe(0);
    // The durable row still names the execution, and a replayed completion is
    // authenticated by that host fact rather than the pruned bearer.
    expect(host.dispatch.lookup(first.effect).kind).toBe("created");
    const replay = await host.complete(GRAPH_ID, "work#1");
    expect(replay.kind).toBe("settled");
    expect(runtimes.pinnedCount).toBe(0);
  });

  it("releases the credential after the submission ingress accepts an outcome", async () => {
    const root = tempRoot("host-submit-release-");
    const storeRoot = join(root, "store");
    const delivered: Array<{ effect: ReturnType<typeof dispatchEffectKeyOf>; credential: string }> = [];
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      deliver: (request, effect) => { delivered.push({ effect, credential: request.credential }); },
    });
    apps.push(app);
    const tools = app.createTools();
    const context = (sessionID: string) => makeToolContext({ sessionID, agent: "agent", directory: root, worktree: root });
    await tools.graph_declare!.execute({ declaration: plainDeclaration() }, context("session-1"));
    const dispatched = delivered[0]!;
    app.host.confirmExecution(dispatched.effect, { executionId: "child-1" });
    const identity = { graphId: PLAIN_GRAPH_ID, nodeId: "work", attemptId: "work#1" };
    expect((app.host as unknown as { vault: { size: number } }).vault.size).toBe(1);
    const answer = JSON.parse(String(await tools.graph_submit_outcome!.execute({
      graph_id: PLAIN_GRAPH_ID,
      node_id: "work",
      outcome_id: "done",
      credential: dispatched.credential,
    }, context("child-1"))));
    expect(answer.decision).toBe("accepted");
    expect((app.host as unknown as { vault: { size: number } }).vault.size).toBe(0);
    expect(app.host.credentials.resolve(identity)).toBeUndefined();
  });

  it("clears the dispatch adapter's process caches and the vault on close", async () => {
    const root = tempRoot("host-dispatch-cache-");
    const executions = HostExecutionIndex.open({ root, durability: "memory" });
    const execution = { executionId: "exec-1" };
    const dispatch = new HostOutcomeDispatch({
      executions,
      deliver: () => {},
      query: { lookup: () => ({ kind: "created", execution }) },
    });
    try {
      const effect = dispatchEffectKeyOf(PLAIN_GRAPH_ID, "work#1");
      expect(dispatch.lookup(effect).kind).toBe("created");
      expect(dispatch.namedExecutionOf(effect)).toEqual(execution);
      dispatch.forget(effect);
      expect(dispatch.namedExecutionOf(effect)).toBeUndefined();
      expect(dispatch.lookup(effect).kind).toBe("created");
      expect(dispatch.namedExecutionOf(effect)).toEqual(execution);
      dispatch.close();
      expect(dispatch.namedExecutionOf(effect)).toBeUndefined();
    } finally {
      executions.close();
    }
    const vault = HostCredentialVault.open({ root, durability: "memory" });
    vault.remember({ graphId: GRAPH_ID, nodeId: "work", attemptId: "work#1" }, "credential-value");
    expect(vault.size).toBe(1);
    vault.close();
    expect(vault.size).toBe(0);
  });


  it("keeps repeated confirmations idempotent and divergent ones conflicting", () => {
    const root = tempRoot("host-index-confirm-");
    const index = HostExecutionIndex.open({ root, durability: "memory" });
    try {
      const effect = dispatchEffectKeyOf(GRAPH_ID, "work#1");
      const claim = index.claim(effect);
      expect(claim.kind).toBe("claimed");
      if (claim.kind !== "claimed") return;
      expect(index.markCreating(effect, claim.ownerId)).toBe(true);
      expect(index.confirmExecution(effect, { executionId: "exec-1" }).kind).toBe("confirmed");
      expect(index.claimCount).toBe(1);
      expect(index.confirmExecution(effect, { executionId: "exec-1" }).kind).toBe("replayed");
      expect(index.confirmExecution(effect, { executionId: "exec-2" }).kind).toBe("conflict");
      expect(index.claimCount).toBe(1);
      index.forget(effect);
      expect(index.claimCount).toBe(0);
    } finally {
      index.close();
    }
  });

  it("releases resources of attempts ended by applied control commands", async () => {
    const root = tempRoot("host-control-release-");
    const storeRoot = join(root, "store");
    const delivered: Array<{ effect: ReturnType<typeof dispatchEffectKeyOf>; credential: string }> = [];
    const app = GraphApplication.open({
      workspaceDir: root,
      storeRoot,
      env: {},
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      deliver: (request, effect) => { delivered.push({ effect, credential: request.credential }); },
    });
    apps.push(app);
    const tools = app.createTools();
    const context = (sessionID: string) => makeToolContext({ sessionID, agent: "agent", directory: root, worktree: root });
    await tools.graph_declare!.execute({ declaration: plainDeclaration() }, context("session-1"));
    app.host.confirmExecution(delivered[0]!.effect, { executionId: "child-1" });
    expect((app.host as unknown as { vault: { size: number } }).vault.size).toBe(1);
    expect((app.host as unknown as { executions: HostExecutionIndex }).executions.claimCount).toBe(1);
    const answer = JSON.parse(String(await tools.graph_control!.execute({
      graph_id: PLAIN_GRAPH_ID, command: "cancel", reason: "operator stop",
    }, context("session-1"))));
    expect(answer.kind).toBe("applied");
    expect((app.host as unknown as { vault: { size: number } }).vault.size).toBe(0);
    expect((app.host as unknown as { executions: HostExecutionIndex }).executions.claimCount).toBe(0);
    expect(app.host.dispatch.namedExecutionOf(delivered[0]!.effect)).toBeUndefined();
  });

  it("bounds completion bindings and keeps the memory-mode replay binding", async () => {
    const root = tempRoot("host-bridge-bound-");
    const storeRoot = join(root, "store");
    persistDeclaredGraph(buildDeclaredOutcomeGraph({ declaration: naturalDeclaration(), completionPolicies: AUTHORIZED }), storeRoot);
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot,
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      completionPolicies: AUTHORIZED,
      deliver: () => {},
    });
    hosts.push(host);
    const identity = { graphId: GRAPH_ID, nodeId: "work", attemptId: "work#1" };
    await host.startDeclaredGraph(GRAPH_ID, { sessionId: "session-1", agent: "agent.orchestrator" });
    expect(host.credentials.resolve(identity)).toBeDefined();
    const bridge = new HostDispatchCompletionBridge({
      runtime: () => { throw new Error("not settled in this case"); },
      credentials: HostCredentialVault.open({ root, durability: "memory" }),
      maxBindings: 2,
    });
    const binding = (attemptId: string) => ({ graphId: GRAPH_ID, nodeId: "work", attemptId });
    bridge.bind(binding("work#1"));
    bridge.bind(binding("work#2"));
    bridge.bind(binding("work#3"));
    expect(bridge.bound).toBe(2);
    expect(bridge.cachedBindingFor({ graphId: GRAPH_ID, attemptId: "work#1" })).toBeUndefined();
    expect(bridge.cachedBindingFor({ graphId: GRAPH_ID, attemptId: "work#3" })).toBeDefined();
  });

  it("logs capability close failures instead of swallowing them", () => {
    const root = tempRoot("host-close-log-");
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot: join(root, "store"),
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      deliver: () => {},
    });
    const records: string[] = [];
    const unsubscribe = subscribeLogRecords(record => records.push(record.message));
    vi.spyOn(HostCredentialVault.prototype, "close").mockImplementation(() => { throw new Error("vault close failed"); });
    vi.spyOn(HostExecutionIndex.prototype, "close").mockImplementation(() => { throw new Error("index close failed"); });
    try {
      expect(() => host.close()).not.toThrow();
      expect(records.some(message => message.includes("failed to close"))).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});
