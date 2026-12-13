/**
 * Phase 2A / HOST-P2-01 — per-call invocation and worker-session attribution
 * must survive concurrent tool calls and settlements. These tests pin the
 * async-local scoping that replaced the shared mutable holder.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import {
  createHostInvocationHolder,
  createHostWorkerSessionHolder,
  hostInvocationIdentity,
} from "../../../src/graph/host/identity.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { bindOutcomeToolInvocation } from "../../../src/graph/host/tool-binding.ts";
import {
  completionPolicyRefOf,
  createCompletionPolicyRegistry,
  type CompletionPolicyBody,
} from "../../../src/graph/policy/completion-policy.ts";
import {
  buildDeclaredOutcomeGraph,
  persistDeclaredGraph,
} from "../../../src/graph/tools/declare-graph.ts";
import type { CanonicalToolContext, CanonicalToolDef } from "../../../src/platform/types.ts";
import { EMPTY_VALIDATORS } from "../helpers/host-graph-fixture.ts";
import { removeTempTrees } from "../helpers/temp-dirs.ts";

const tmpDirs: string[] = [];
const openHosts: OutcomeHost[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const host of openHosts.splice(0)) {
    try {
      host.close();
    } catch {
      // Already closed.
    }
  }
  removeTempTrees(tmpDirs);
});

function context(sessionID: string, agent: string): CanonicalToolContext {
  return {
    sessionID,
    agent,
    messageID: "m1",
    directory: "/tmp",
    worktree: "/tmp",
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("HOST-P2-01 — scoped invocation/session holders", () => {
  it("keeps concurrent run() scopes isolated across awaits and restores the outer value", async () => {
    const holder = createHostInvocationHolder();
    const sessions = createHostWorkerSessionHolder();
    const outer = hostInvocationIdentity("outer-session", "outer-agent");
    holder.set(outer);
    sessions.set("outer-session");

    const between = deferred();
    const first = holder.run(hostInvocationIdentity("session-a", "agent-a"), () =>
      sessions.run("session-a", async () => {
        await between.promise;
        return { identity: holder.current(), session: sessions.currentSession() };
      }),
    );
    const second = holder.run(hostInvocationIdentity("session-b", "agent-b"), () =>
      sessions.run("session-b", async () => {
        await between.promise;
        return { identity: holder.current(), session: sessions.currentSession() };
      }),
    );

    between.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        identity: { sessionId: "session-a", agentId: "agent-a" },
        session: "session-a",
      },
      {
        identity: { sessionId: "session-b", agentId: "agent-b" },
        session: "session-b",
      },
    ]);
    expect(holder.current()).toEqual(outer);
    expect(sessions.currentSession()).toBe("outer-session");
  });

  it("does not let one bound tool call's completion clear a concurrent call's attribution", async () => {
    const holder = createHostInvocationHolder();
    const sessions = createHostWorkerSessionHolder();
    const gates = new Map([
      ["session-a", deferred()],
      ["session-b", deferred()],
    ]);
    const seen: string[] = [];
    const bound = bindOutcomeToolInvocation(
      {
        graph_probe: {
          description: "probe the ambient attribution",
          args: {},
          async execute(_args, toolContext) {
            const gate = gates.get(toolContext.sessionID);
            if (gate === undefined) throw new Error("unexpected session");
            seen.push(toolContext.sessionID);
            await gate.promise;
            return JSON.stringify({
              identity: holder.current(),
              session: sessions.currentSession(),
            });
          },
        },
      } satisfies Record<string, CanonicalToolDef>,
      { holder, workerSession: sessions },
    );

    const callA = bound.graph_probe.execute({}, context("session-a", "agent-a"));
    const callB = bound.graph_probe.execute({}, context("session-b", "agent-b"));
    expect(seen.sort()).toEqual(["session-a", "session-b"]);

    gates.get("session-a")!.resolve();
    const answerA = JSON.parse(String(await callA)) as Record<string, unknown>;
    expect(answerA).toEqual({
      identity: { sessionId: "session-a", agentId: "agent-a" },
      session: "session-a",
    });

    gates.get("session-b")!.resolve();
    const answerB = JSON.parse(String(await callB)) as Record<string, unknown>;
    expect(answerB).toEqual({
      identity: { sessionId: "session-b", agentId: "agent-b" },
      session: "session-b",
    });
    expect(holder.current()).toBeUndefined();
    expect(sessions.currentSession()).toBeUndefined();
  });
});

describe("HOST-P2-01 — concurrent OutcomeHost completions keep their own attribution", () => {
  it("settles two graphs under distinct dispatch identities without clobbering each other", async () => {
    const graphA = "graph.p2a.concurrent-a";
    const graphB = "graph.p2a.concurrent-b";
    const policyId = "test.p2a.concurrent";
    const policyRevision = "1";
    const declarationOf = (name: string): GraphDeclarationV3 => ({
      version: 3,
      name,
      nodes: [
        {
          id: "work",
          agent: "agent.work",
          prompt: "Do the work.",
          outcomes: [{ id: "done" }],
          completion: { mode: "natural", outcome: "done" },
        },
        {
          id: "ship",
          agent: "agent.ship",
          prompt: "Ship it.",
          outcomes: [{ id: "shipped" }],
          completion: { mode: "natural", outcome: "shipped" },
        },
      ],
      edges: [{ from: "work", to: "ship", outcome: "done" }],
      completion_policy: { id: policyId, revision: policyRevision },
    });
    const policyBody: CompletionPolicyBody = {
      version: 1,
      default: "ungranted",
      rules: [graphA, graphB].flatMap((graphId) => [
        { graphId, nodeId: "work", outcome: "done", decision: "allow" as const },
        { graphId, nodeId: "ship", outcome: "shipped", decision: "allow" as const },
      ]),
    };
    const completionPolicies = createCompletionPolicyRegistry({
      policies: [
        {
          ref: completionPolicyRefOf({
            id: policyId,
            revision: policyRevision,
            body: policyBody,
          }),
          body: policyBody,
        },
      ],
    });
    const dir = makeDir("p2a-concurrent-complete-");
    const storeRoot = join(dir, "host-store");
    for (const graphId of [graphA, graphB]) {
      persistDeclaredGraph(
        buildDeclaredOutcomeGraph({
          declaration: declarationOf(graphId),
          completionPolicies,
        }),
        storeRoot,
      );
    }
    let host: OutcomeHost | undefined;
    host = OutcomeHost.open({
      workspaceDir: dir,
      storeRoot,
      durability: "memory",
      validators: EMPTY_VALIDATORS,
      completionPolicies,
      deliver: (_request, effect) => {
        host?.confirmExecution(effect, { executionId: "exec:" + effect.graphId });
      },
    });
    openHosts.push(host);
    const startedA = await host.startDeclaredGraph(graphA, {
      sessionId: "session-a",
      agent: "agent-a",
    });
    const startedB = await host.startDeclaredGraph(graphB, {
      sessionId: "session-b",
      agent: "agent-b",
    });
    expect(startedA.kind).toBe("started");
    expect(startedB.kind).toBe("started");

    const [reportA, reportB] = await Promise.all([
      host.complete(graphA, "work#1"),
      host.complete(graphB, "work#1"),
    ]);
    expect(reportA.kind).toBe("settled");
    expect(reportB.kind).toBe("settled");
    if (reportA.kind !== "settled" || reportB.kind !== "settled") return;
    expect(reportA.settlement.kind).toBe("accepted");
    expect(reportB.settlement.kind).toBe("accepted");
    if (reportA.settlement.kind !== "accepted" || reportB.settlement.kind !== "accepted") {
      return;
    }
    const shipA = reportA.settlement.state.nodes.find((node) => node.nodeId === "ship");
    const shipB = reportB.settlement.state.nodes.find((node) => node.nodeId === "ship");
    expect(shipA?.dispatchIdentity).toEqual({ sessionId: "session-a", agentId: "agent-a" });
    expect(shipB?.dispatchIdentity).toEqual({ sessionId: "session-b", agentId: "agent-b" });
    expect(host.hostIdentity.current()).toBeUndefined();
  });
});
