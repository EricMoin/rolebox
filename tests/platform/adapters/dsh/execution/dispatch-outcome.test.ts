/**
 * DSH outcome delivery dispatch, bounded registries and watch/close lifecycle.
 *
 * Split from the former monolithic dispatch.test.ts; shared fixture lives in
 * ./dispatch-fixtures.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  DshOutcomeDelivery,
  type DshOutcomeSubagentRuntime,
} from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import {
  OutcomeHost,
} from "../../../../../src/graph/host/outcome-host.ts";
import {
  dispatchIdempotencyKeyOf,
  type OutcomeDispatchEffectKey,
  type OutcomeDispatchRequest,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type {
  GraphDeclarationV3,
} from "../../../../../src/graph/compiler/declaration-v3.ts";
import {
  buildDeclaredOutcomeGraph,
  persistDeclaredGraph,
} from "../../../../../src/graph/tools/declare-graph.ts";
import {
  engineStateDir,
} from "../../../../../src/graph/persistence/paths.ts";
import {
  queryGraphs,
} from "../../../../../src/graph/query/graph-query.ts";
import {
  createValidatorRegistry,
} from "../../../../../src/graph/outcome/validators.ts";
import {
  completionPolicyRefOf,
  createCompletionPolicyRegistry,
  type CompletionPolicyBody,
} from "../../../../../src/graph/policy/completion-policy.ts";
import {
  DshDispatchAdapter,
} from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type {
  DshSessionEventLike,
} from "../../../../../src/platform/adapters/dsh/session/session.ts";
import {
  setupDispatchFixture,
  teardownDispatchFixture,
  fx,
  fakeParent,
  outputBlock,
  flushAsyncWork,
} from "./dispatch-fixtures.ts";

beforeEach(setupDispatchFixture);
afterEach(teardownDispatchFixture);

// ── Outcome dispatch through the dsh subagent seam ──────────────────────────
//
// A dispatched graph node travels the OUTCOME run path: the dsh
// delivery starts one subagent run per attempt, observes its terminal result,
// and the host settles the attempt through `settleNatural`. This case drives
// that seam with the real delivery adapter and the real host assembly.

describe("outcome dispatch through the dsh subagent seam", () => {
  const POLICY_ID = "dsh.outcome.policy";
  const POLICY_BODY: CompletionPolicyBody = {
    version: 1,
    default: "ungranted",
    rules: [
      { graphId: "dsh.outcome", nodeId: "work", outcome: "done", decision: "allow" },
      { graphId: "dsh.outcome", nodeId: "ship", outcome: "shipped", decision: "allow" },
    ],
  };
  const AUTHORIZED = createCompletionPolicyRegistry({
    policies: [
      {
        ref: completionPolicyRefOf({ id: POLICY_ID, revision: "1", body: POLICY_BODY }),
        body: POLICY_BODY,
      },
    ],
  });

  async function runTwoNodeOutcomeFlow() {
    // A successor is armed by an acceptance the platform reports LATER, with no
    // declaring call in effect. The dsh delivery is handed the graph's declaring
    // invocation by the host on every window, so the second node's run is
    // composed under the same live parent instead of failing the settlement.
    const declaration: GraphDeclarationV3 = {
      version: 3,
      name: "dsh.outcome",
      nodes: [
        {
          id: "work",
          agent: "worker-agent",
          prompt: "Do the work.",
          outcomes: [{ id: "done" }],
          completion: { mode: "natural", outcome: "done" },
        },
        {
          id: "ship",
          agent: "shipper-agent",
          prompt: "Ship it.",
          outcomes: [{ id: "shipped" }],
          completion: { mode: "natural", outcome: "shipped" },
        },
      ],
      edges: [{ from: "work", to: "ship", outcome: "done" }],
      completion_policy: { id: POLICY_ID, revision: "1" },
    };
    persistDeclaredGraph(
      buildDeclaredOutcomeGraph({ declaration, completionPolicies: AUTHORIZED }),
      engineStateDir(fx.tmpDir),
    );
    fx.service.seedProvider("worker-agent");
    fx.service.seedProvider("shipper-agent");
    fx.service.autoComplete.set("worker-agent", {
      stopReason: "completed",
      output: outputBlock("work done"),
    });
    fx.service.autoComplete.set("shipper-agent", {
      stopReason: "completed",
      output: outputBlock("shipped"),
    });

    let host: OutcomeHost | undefined;
    const completions: Array<Promise<void>> = [];
    const delivery = new DshOutcomeDelivery({
      subagents: fx.service,
      parentResolver: () => fakeParent,
      onStartFailed: () => {},
      onSettled: (settlement) => {
        if (settlement.kind !== "completed" || host === undefined) return;
        const settling = host;
        completions.push(
          settling
            .complete(settlement.request.graphId, settlement.request.attemptId)
            .then(() => undefined),
        );
      },
    });
    host = OutcomeHost.open({
      workspaceDir: fx.tmpDir,
      storeRoot: engineStateDir(fx.tmpDir),
      deliver: delivery.deliver,
      validators: createValidatorRegistry([]),
      completionPolicies: AUTHORIZED,
      durability: "memory",
    });
    try {
      const started = await host.startDeclaredGraph("dsh.outcome", {
        sessionId: "origin-1",
        agent: "emperor",
      });
      if (started.kind === "started") {
        // The dsh runs resolve asynchronously; the host settles on each
        // observation, and the first settlement arms (and dispatches) the second.
        await vi.waitFor(async () => {
          for (const pending of completions.splice(0)) await pending;
          const current = queryGraphs(engineStateDir(fx.tmpDir)).graphs.find(
            (candidate) => candidate.graphId === "dsh.outcome",
          );
          expect(current?.phase).toBe("complete");
        });
        for (const pending of completions.splice(0)) await pending;
      }
      const state = queryGraphs(engineStateDir(fx.tmpDir)).graphs.find(
        (candidate) => candidate.graphId === "dsh.outcome",
      );
      return {
        started,
        startedRequests: [...fx.service.started],
        state,
      };
    } finally {
      host.close();
    }
  }

  it("delivers both attempts of a TWO-NODE graph under the declaring session", async () => {
    const { started, startedRequests } = await runTwoNodeOutcomeFlow();
    expect(started.kind).toBe("started");
    if (started.kind !== "started") return;
    expect(started.dispatched.map((request) => request.attemptId)).toEqual(["work#1"]);
    expect(startedRequests.map((entry) => entry.name)).toEqual([
      "worker-agent",
      "shipper-agent",
    ]);
    // Both runs were composed under the declaring session the host recorded —
    // the successor's window has no declaring call of its own.
    expect(startedRequests.map((entry) => entry.request.sessionId)).toEqual([
      "origin-1",
      "origin-1",
    ]);
  });

  it("settles both nodes of a TWO-NODE graph to complete", async () => {
    const { state } = await runTwoNodeOutcomeFlow();
    expect(state?.phase).toBe("complete");
    expect(state?.nodes.find((node) => node.nodeId === "work")?.status).toBe("settled");
    expect(state?.nodes.find((node) => node.nodeId === "ship")?.status).toBe("settled");
  });
});

describe("dsh dispatch bounded registries and outcome cleanup (M-4)", () => {
  it("evicts oldest terminal task records and dispatch-parent edges past their caps", async () => {
    fx.service.seedProvider("bounded-agent");
    fx.service.autoComplete.set("bounded-agent", {
      stopReason: "completed",
      output: outputBlock("ok"),
    });
    const bounded = new DshDispatchAdapter({
      subagents: fx.service,
      directory: fx.tmpDir,
      parentResolver: () => fakeParent,
      maxRetainedTasks: 1,
      maxChildParentEntries: 1,
    });
    const first = await bounded.dispatchRound({
      originSessionId: "origin-bounded-1",
      agent: "bounded-agent",
      prompt: "one",
    });
    await vi.waitFor(() => expect(bounded.getTask(first.workerTaskId)?.status).toBe("completed"));
    const second = await bounded.dispatchRound({
      originSessionId: "origin-bounded-2",
      agent: "bounded-agent",
      prompt: "two",
    });
    await vi.waitFor(() => expect(bounded.getTask(second.workerTaskId)?.status).toBe("completed"));

    expect(bounded.getTask(first.workerTaskId)).toBeUndefined();
    expect(bounded.getTask(second.workerTaskId)?.status).toBe("completed");
    expect(bounded.resolveSessionChain(first.workerSessionId)).toEqual([first.workerSessionId]);
    expect(bounded.resolveSessionChain(second.workerSessionId)).toEqual([
      second.workerSessionId,
      "origin-bounded-2",
    ]);
  });

  it("clears recorded observations and child listings on close", async () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    const listingService: DshOutcomeSubagentRuntime = {
      registerProvider: fx.service.registerProvider.bind(fx.service),
      getProvider: fx.service.getProvider.bind(fx.service),
      list: () => fx.service.list(),
      startActivation: fx.service.startActivation.bind(fx.service),
      listChildren: async () => [],
    };
    const delivery = new DshOutcomeDelivery({
      subagents: listingService,
      onSettled: () => {},
      onStartFailed: () => {},
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => {};
      },
    });
    const probe = {
      effect: { graphId: "graph.dispatch", attemptId: "work#1", effectId: "dispatch:work#1" },
      invocation: { sessionId: "p1", agent: "emperor" },
    };
    await delivery.executionQuery.prime?.([probe]);
    expect(delivery.executionQuery.lookup(probe)).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("no listed child"),
    });
    const label = dispatchIdempotencyKeyOf({
      graphId: "graph.dispatch",
      attemptId: "work#1",
      effectId: "dispatch:work#1",
    });
    const events: DshSessionEventLike[] = [
      { type: "subagent/descriptor", data: { version: 2, mode: "one-shot", label }, time: 1 },
      { type: "turn/start", data: { turn: 1 }, time: 2 },
      { type: "assistant/message", data: { message: { content: [
        { type: "text", text: '```json\n{"outcome_id":"done"}\n```' },
      ] } }, time: 3 },
      { type: "turn/end", data: { reason: { kind: "completed" } }, time: 4 },
    ];
    expect(delivery.watchCompletion({
      graphId: "graph.dispatch", nodeId: "work", attemptId: "work#1",
      executionId: "run-watch", status: "running", reason: "running",
    }, () => {})).toBe("watching");
    listener?.(events);
    expect(delivery.observeExecution({ executionId: "run-watch" })).toEqual({ kind: "completed" });
    expect(delivery.derivedOutcomeOf({ executionId: "run-watch" })).toMatchObject({
      kind: "declared",
      outcomeId: "done",
    });

    delivery.close();
    delivery.close();
    expect(delivery.observeExecution({ executionId: "run-watch" })).toEqual({
      kind: "unknown",
      reason: "The dsh runtime has no durable outcome read for this execution",
    });
    expect(delivery.derivedOutcomeOf({ executionId: "run-watch" }).kind).toBe("unavailable");
    expect(delivery.executionQuery.lookup(probe)).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining("no child listing has been read"),
    });
  });
});

// ── Outcome delivery close and watch lifecycle ──────────────────────────────

describe("DshOutcomeDelivery close and watch lifecycle", () => {
  const request = (): OutcomeDispatchRequest => ({
    graphId: "graph.dispatch",
    planRevision: "rev-1",
    nodeId: "work",
    attemptId: "work#1",
    agent: "agent.work",
    prompt: "Do the work.",
    outcomes: [],
    credential: "test-credential",
  });
  const effect = (): OutcomeDispatchEffectKey => ({
    graphId: "graph.dispatch",
    effectId: "dispatch:work#1",
    attemptId: "work#1",
  });
  const invocation = { sessionId: "origin-1", agent: "emperor" } as const;
  const watchEntry = (executionId: string) => ({
    graphId: "graph.dispatch",
    nodeId: "work",
    attemptId: "work#1",
    executionId,
    status: "running" as const,
    reason: "running",
  });

  /** Deliver one attempt and wait until its live run is registered and observable. */
  async function deliverLiveRun(delivery: DshOutcomeDelivery): Promise<string> {
    delivery.deliver(request(), effect(), invocation);
    await vi.waitFor(() => {
      expect(fx.service.runs.size).toBe(1);
      const current = [...fx.service.runs.keys()][0]!;
      expect(delivery.observeExecution({ executionId: current }).kind).toBe("running");
    });
    return [...fx.service.runs.keys()][0]!;
  }

  it("detaches live runs on close without aborting them and ignores their late settlement", async () => {
    fx.service.seedProvider("agent.work");
    const settled: unknown[] = [];
    const delivery = new DshOutcomeDelivery({
      subagents: fx.service,
      parentResolver: () => fakeParent,
      onSettled: settlement => { settled.push(settlement); },
      onStartFailed: () => {},
    });
    const runId = await deliverLiveRun(delivery);
    const run = fx.service.runs.get(runId)!;
    const signal = fx.service.started[0]?.request.signal;
    expect(delivery.observeExecution({ executionId: runId })).toEqual({ kind: "running" });

    delivery.close();
    expect(run.disposeCalls).toBe(0);
    expect(signal?.aborted).toBe(false);
    expect(delivery.observeExecution({ executionId: runId }).kind).toBe("unknown");

    run.complete({ stopReason: "completed", output: outputBlock("late") });
    await flushAsyncWork();
    expect(settled).toEqual([]);
    expect(delivery.observeExecution({ executionId: runId }).kind).toBe("unknown");
    expect(() => delivery.deliver(request(), effect(), invocation)).toThrow(/closed/);
    expect(fx.service.started).toHaveLength(1);
  });

  it("keeps a live run intact through close so a reloaded host can observe it", async () => {
    fx.service.seedProvider("agent.work");
    const delivery = new DshOutcomeDelivery({
      subagents: fx.service,
      parentResolver: () => fakeParent,
      onSettled: () => {},
      onStartFailed: () => {},
    });
    const runId = await deliverLiveRun(delivery);
    let disposeCalls = 0;
    fx.service.runs.get(runId)!.dispose = () => {
      disposeCalls += 1;
      throw new Error("dispose failed");
    };
    expect(() => delivery.close()).not.toThrow();
    expect(disposeCalls).toBe(0);
    expect(delivery.observeExecution({ executionId: runId }).kind).toBe("unknown");
  });

  it("contains watch stop and onEnded failures inside the platform callback", () => {
    let listener: ((events: readonly DshSessionEventLike[]) => void) | undefined;
    let stops = 0;
    let ended = 0;
    const delivery = new DshOutcomeDelivery({
      subagents: fx.service,
      onSettled: () => {},
      onStartFailed: () => {},
      subscribeExecutionEvents: (_id, next) => {
        listener = next;
        return () => { stops++; throw new Error("stop failed"); };
      },
    });
    expect(delivery.watchCompletion(watchEntry("run-watch"), () => {
      ended++;
      throw new Error("onEnded failed");
    })).toBe("watching");
    const label = dispatchIdempotencyKeyOf({
      graphId: "graph.dispatch",
      attemptId: "work#1",
      effectId: "dispatch:work#1",
    });
    const events: DshSessionEventLike[] = [
      { type: "subagent/descriptor", data: { version: 2, mode: "one-shot", label }, time: 1 },
      { type: "turn/end", data: { reason: { kind: "completed" } }, time: 2 },
    ];

    expect(() => listener?.(events)).not.toThrow();
    expect(stops).toBe(1);
    expect(ended).toBe(1);
    expect(delivery.observeExecution({ executionId: "run-watch" })).toEqual({ kind: "completed" });
    expect(() => delivery.close()).not.toThrow();
    expect(stops).toBe(1);
  });

  it("stops every watcher even when one watcher stop throws", () => {
    const stopped: string[] = [];
    let seq = 0;
    const delivery = new DshOutcomeDelivery({
      subagents: fx.service,
      onSettled: () => {},
      onStartFailed: () => {},
      subscribeExecutionEvents: () => {
        const id = `w${++seq}`;
        return () => {
          stopped.push(id);
          if (id === "w1") throw new Error("first stop failed");
        };
      },
    });
    expect(delivery.watchCompletion(watchEntry("run-1"), () => {})).toBe("watching");
    expect(delivery.watchCompletion(watchEntry("run-2"), () => {})).toBe("watching");

    expect(() => delivery.close()).not.toThrow();
    expect(stopped).toEqual(["w1", "w2"]);
    expect(delivery.watchCompletion(watchEntry("run-3"), () => {})).toBe("unsupported");
  });
});
