import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutcomeHost } from "../../src/graph/host/outcome-host.ts";
import { HostDispatchCompletionBridge } from "../../src/graph/host/completion-bridge.ts";
import { HostCredentialVault } from "../../src/graph/host/credential-vault.ts";
import { HostExecutionIndex } from "../../src/graph/host/execution-index.ts";
import { HostInvocationOrigins } from "../../src/graph/host/invocation-origins.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { HostOutcomeDispatch } from "../../src/graph/host/dispatch-host.ts";
import { HostGraphRuntimes } from "../../src/graph/host/graph-runtimes.ts";
import { dispatchEffectKeyOf } from "../../src/graph/outcome/dispatch-effects.ts";
import { GraphApplication } from "../../src/graph/application/graph-application.ts";
import { subscribeLogRecords } from "../../src/log/index.ts";
import { makeToolContext } from "../helpers/tool-context.ts";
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
  it("forgets the accepted completion's credential, dispatch binding and replay still authenticates", async () => {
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
    const first = delivered[0]!;
    const identity = { graphId: GRAPH_ID, nodeId: "work", attemptId: "work#1" };
    expect(host.confirmExecution(first.effect, { executionId: "exec-1" })).toBe(true);
    expect(host.dispatch.lookup(first.effect)).toEqual({
      kind: "created",
      execution: { executionId: "exec-1" },
    });
    expect(host.dispatch.namedExecutionOf(first.effect)).toEqual({ executionId: "exec-1" });
    expect(host.credentials.resolve(identity)).toBe(first.credential);
    expect(host.credentials.durableRecord(identity)).toBe("not-retained");

    const report = await host.complete(GRAPH_ID, "work#1");
    expect(report.kind).toBe("settled");
    expect(report.kind === "settled" && report.settlement.kind).toBe("accepted");
    expect(host.credentials.resolve(identity)).toBeUndefined();
    expect(host.credentials.durableRecord(identity)).toBeUndefined();
    expect(host.dispatch.namedExecutionOf(first.effect)).toBeUndefined();
    // The successor's delivery remains live until that attempt settles.
    expect(delivered).toHaveLength(2);
    host.confirmExecution(delivered[1]!.effect, { executionId: "exec-2" });
    expect((await host.complete(GRAPH_ID, "ship#2")).kind).toBe("settled");
    // The durable row still names the execution, and a replayed completion is
    // authenticated by that host fact rather than the pruned bearer.
    expect(host.dispatch.lookup(first.effect).kind).toBe("created");
    const replay = await host.complete(GRAPH_ID, "work#1");
    expect(replay.kind).toBe("settled");
    expect(replay.kind === "settled" && replay.settlement.kind).toBe("accepted");
    expect(host.credentials.resolve(identity)).toBeUndefined();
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
    expect(app.host.credentials.resolve(identity)).toBe(dispatched.credential);
    const answer = JSON.parse(String(await tools.graph_submit_outcome!.execute({
      graph_id: PLAIN_GRAPH_ID,
      node_id: "work",
      outcome_id: "done",
      credential: dispatched.credential,
    }, context("child-1"))));
    expect(answer.decision).toBe("accepted");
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
    const dispatched = delivered[0]!;
    const identity = { graphId: PLAIN_GRAPH_ID, nodeId: "work", attemptId: "work#1" };
    app.host.confirmExecution(dispatched.effect, { executionId: "child-1" });
    expect(app.host.credentials.resolve(identity)).toBe(dispatched.credential);
    expect(app.host.dispatch.lookup(dispatched.effect)).toEqual({
      kind: "created",
      execution: { executionId: "child-1" },
    });
    expect(app.host.dispatch.namedExecutionOf(dispatched.effect)).toEqual({
      executionId: "child-1",
    });
    const answer = JSON.parse(String(await tools.graph_control!.execute({
      graph_id: PLAIN_GRAPH_ID, command: "cancel", reason: "operator stop",
    }, context("session-1"))));
    expect(answer.kind).toBe("applied");
    expect(app.host.credentials.resolve(identity)).toBeUndefined();
    expect(app.host.dispatch.namedExecutionOf(dispatched.effect)).toBeUndefined();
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

  it("logs a runtime close failure instead of aborting host close", () => {
    const root = tempRoot("host-close-runtimes-");
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot: join(root, "store"),
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      deliver: () => {},
    });
    const failures: string[] = [];
    const unsubscribe = subscribeLogRecords((record) => {
      failures.push(JSON.stringify(record.fields ?? {}));
    });
    vi.spyOn(HostGraphRuntimes.prototype, "close").mockImplementation(() => {
      throw new Error("runtimes close failed");
    });
    try {
      expect(() => host.close()).not.toThrow();
      expect(
        failures.some(
          (fields) => fields.includes("runtimes") && fields.includes("runtimes close failed"),
        ),
      ).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("keeps a borrowed shared store open when a capability closes", () => {
    const root = tempRoot("host-shared-store-");
    const shared = GraphStore.openMemory();
    try {
      const vault = HostCredentialVault.open({ root, durability: "memory", store: shared });
      const index = HostExecutionIndex.open({ root, durability: "memory", store: shared });
      const origins = HostInvocationOrigins.open({ root, durability: "memory", store: shared });
      const identity = { graphId: "g", nodeId: "n", attemptId: "a" };
      const effect = dispatchEffectKeyOf("g", "a");
      vault.remember(identity, "credential-value");
      origins.record("g", { sessionId: "s1" });
      expect(index.claim(effect).kind).toBe("claimed");

      vault.close();
      expect(vault.size).toBe(0);
      expect(origins.get("g")).toEqual({ sessionId: "s1" });
      expect(index.read(effect)?.state).toBe("pending");

      origins.close();
      expect(index.read(effect)?.state).toBe("pending");
      expect(index.claim(effect).kind).toBe("claimed");

      index.close();
      expect(index.claimCount).toBe(0);
      const late = HostInvocationOrigins.open({ root, durability: "memory", store: shared });
      expect(late.get("g")).toEqual({ sessionId: "s1" });
      late.close();
    } finally {
      shared.close();
    }
  });

  it("closes an owned store connection on capability close", () => {
    const root = tempRoot("host-owned-store-");
    const identity = { graphId: "g", nodeId: "n", attemptId: "a" };
    const vault = HostCredentialVault.open({ root, durability: "memory" });
    vault.remember(identity, "credential-value");
    vault.close();
    expect(() => vault.durableRecord(identity)).toThrow();
  });

  it("closes an owned store when retained credentials cannot be loaded", () => {
    const root = tempRoot("host-vault-load-failure-");
    const identity = { graphId: "g", nodeId: "n", attemptId: "a" };
    const seeded = GraphStore.openFile(root);
    try {
      seeded.rememberCredential(identity, "retained", "sha256:" + "0".repeat(64), 1);
    } finally {
      seeded.close();
    }
    const closeSpy = vi.spyOn(GraphStore.prototype, "close");
    expect(() =>
      HostCredentialVault.open({
        root,
        durableCredentialStore: "platform-isolated",
      }),
    ).toThrow(/retained entry/);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a borrowed store open when retained credentials cannot be loaded", () => {
    const root = tempRoot("host-vault-borrowed-failure-");
    const identity = { graphId: "g", nodeId: "n", attemptId: "a" };
    const shared = GraphStore.openFile(root);
    try {
      shared.rememberCredential(identity, "retained", "sha256:" + "0".repeat(64), 1);
      expect(() =>
        HostCredentialVault.open({
          root,
          durableCredentialStore: "platform-isolated",
          store: shared,
        }),
      ).toThrow(/retained entry/);
      expect(shared.readCredentialRetention(identity)).toBe("retained");
    } finally {
      shared.close();
    }
  });

  it("closes the memory host's shared store once on host close", () => {
    const root = tempRoot("host-shared-close-");
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot: join(root, "store"),
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      deliver: () => {},
    });
    const closeSpy = vi.spyOn(GraphStore.prototype, "close");
    try {
      host.close();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
  });
});
