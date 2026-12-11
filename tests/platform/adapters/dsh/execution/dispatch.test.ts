
/**
 * dsh dispatch path tests — the {@link DshDispatchAdapter} (`src/platform/
 * adapters/dsh/dispatch.ts`) driving the graph engine and loop mode through a
 * MOCKED dsh subagent service (no real dsh packages, no opencode SDK).
 *
 * Verifies (subtask 8 of the dsh adaptation strategy):
 *   - the OUTCOME run path through the dsh seam: `DshOutcomeDelivery` starts one
 *     dsh run per attempt and the host settles its observed completion
 *   - a throwing `start()` fails the round loud (provider-level rejection)
 *   - the immediate-fire termination guard (listen-after-terminate)
 *   - the loop adapter surface (dispatchRound/getRoundResult/cancelRound/
 *     registerTerminatedListener/getTaskStatus) driven through dsh
 *   - the new dsh dispatch code stays free of @opencode-ai imports
 *
 * The legacy graph-engine dispatch cases (executeNode, engine node escalation,
 * nested-graph settlement) were deleted with the runtime they drove; the
 * surviving graph coverage drives the outcome path instead.
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DshOutcomeDelivery } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import { OutcomeHost } from "../../../../../src/graph/host/outcome-host.ts";
import { HostExecutionIndex } from "../../../../../src/graph/host/execution-index.ts";
import { removeTempTree } from "../../../../graph/helpers/temp-dirs.ts";
import {
  dispatchEffectKeyOf,
  type OutcomeDispatchEffectKey,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import { createSubLogger, getRootLogger } from "../../../../../src/logger.ts";
import type { GraphDeclarationV3 } from "../../../../../src/graph/compiler/declaration-v3.ts";
import {
  buildDeclaredOutcomeGraph,
  persistDeclaredGraph,
} from "../../../../../src/graph/tools/declare-graph.ts";
import { engineStateDir } from "../../../../../src/graph/persistence/paths.ts";
import { queryGraphs } from "../../../../../src/graph/query/graph-query.ts";
import { createValidatorRegistry } from "../../../../../src/graph/outcome/validators.ts";
import {
  completionPolicyRefOf,
  createCompletionPolicyRegistry,
  type CompletionPolicyBody,
} from "../../../../../src/graph/policy/completion-policy.ts";
import { DshDispatchAdapter, DshParentUnresolvedError } from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type { DshSubagentDispatchRuntime } from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type { DshSubagentResult } from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type {
  DshContinuableCreateRequest,
  DshContinuableCreateSpec,
  DshSubagentActivation,
  DshSubagentActivationSpec,
  DshSubagentCapabilities,
  DshSubagentProvider,
  DshSubagentRun,
  DshSubagentStartRequest,
  DshResolvedSubagentStartRequest,
} from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import { DshAgentRegistrar } from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";
import { sessionSignalLedger } from "../../../../../src/signal/session-signal-ledger.ts";

// ── Mocked dsh subagent service ─────────────────────────────────────────────

/** A controllable dsh run: the `result` promise settles via complete()/fail(). */
class FakeRun implements DshSubagentRun {
  readonly id: string;
  disposeCalls = 0;
  result: Promise<DshSubagentResult>;
  private resolveResult!: (value: DshSubagentResult) => void;
  private rejectResult!: (err: unknown) => void;

  constructor(id: string) {
    this.id = id;
    this.result = new Promise<DshSubagentResult>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
  }

  /** Settle the run like a real dsh provider finishing (never rejects). */
  complete(result: DshSubagentResult): void {
    this.resolveResult(result);
  }

  /** Reject the run's result promise (defensive path in the adapter). */
  fail(err: unknown): void {
    this.rejectResult(err);
  }

  async dispose(): Promise<void> {
    this.disposeCalls++;
  }
}

/**
 * Fake `SubagentRuntime` (`ctx.subagents`) mirroring the dsh 0.2.x seam's
 * provider delegation. `startActivation(spec)` resolves the provider registered
 * under `spec.provider` and ROUTES on `prepareContinuable`, exactly as the real
 * runtime does (`packages/subagent/subagent/src/index.ts:269-284`):
 *
 *   - a provider that DECLARES it takes dsh's LOCAL path
 *     (`manager.startLocal`): the runtime composes the child itself and never
 *     calls the provider's `start()`. Every rolebox agent provider declares it in
 *     production, so a caller that needs role materialization must compose the
 *     request at the CALL SITE (`DshAgentRegistrar.composeSpawnRequest`) first;
 *   - a provider without it takes the EXTERNAL path: `start()` is called with
 *     the resolved request (descriptor stamped) and its run is projected onto
 *     the activation. That is the path {@link seedProvider} providers take, so a
 *     provider-level spawn rejection still surfaces through the seam instead of
 *     being swallowed.
 *
 * Records every activation's request.
 *
 * Each provider seeded via {@link seedProvider} yields a controllable run.
 * Per-agent behavior:
 *   - `autoComplete.get(agent)` — the run completes on a macrotask with the
 *     given result (normal graph flow).
 *   - `autoError.get(agent)` — starting the agent REJECTS with the message
 *     (provider-level spawn failure → engine escalate / loop round error).
 *   - otherwise — the run stays pending until the test calls
 *     `completeRun(runId, result)`.
 */
class FakeSubagentService implements DshSubagentDispatchRuntime {
  readonly providers = new Map<string, DshSubagentProvider>();
  readonly started: Array<{ name: string; request: DshSubagentStartRequest }> = [];
  readonly runs = new Map<string, FakeRun>();
  readonly autoComplete = new Map<string, DshSubagentResult>();
  readonly autoError = new Map<string, string>();
  private seq = 0;

  registerProvider(provider: DshSubagentProvider): () => void {
    this.providers.set(provider.name, provider);
    return () => {
      this.providers.delete(provider.name);
    };
  }

  getProvider(name: string): DshSubagentProvider | undefined {
    return this.providers.get(name);
  }

  list(): string[] {
    return [...this.providers.keys()];
  }

  /**
   * Mirror dsh's service-side continuable gate
   * (`packages/subagent/subagent/src/index.ts:271-273`, dsh 0.2.x): resolving a
   * provider's detached continuable-creation contribution throws a typed
   * `UNSUPPORTED_CAPABILITY` error when the provider does not implement
   * `prepareContinuable`, and otherwise delegates to it. Method PRESENCE IS the
   * capability, so this is exactly the surface a continuity-capable rolebox
   * provider must survive without rejection.
   */
  async prepareContinuable(
    name: string,
    request: DshContinuableCreateRequest,
  ): Promise<DshContinuableCreateSpec> {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new Error(`dsh subagent provider "${name}" is not registered`);
    }
    if (provider.prepareContinuable === undefined) {
      const err = new Error(
        `subagent provider "${provider.name}" does not support continuable children ` +
          "(no prepareContinuable capability)",
      );
      (err as { code?: string }).code = "UNSUPPORTED_CAPABILITY";
      throw err;
    }
    return provider.prepareContinuable(request);
  }

  /**
   * dsh 0.2.x `SubagentRuntime.startActivation` — the only entry that
   * establishes a child on this line. See the class docstring for the routing.
   */
  async startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation> {
    this.started.push({
      name: spec.provider,
      request: { ...spec.request, label: spec.label, signal: spec.signal },
    });
    const provider = this.providers.get(spec.provider);
    if (!provider) {
      throw new Error(`dsh subagent provider "${spec.provider}" is not registered`);
    }
    const prepareContinuable = provider.prepareContinuable;
    if (prepareContinuable !== undefined) {
      // LOCAL path: the runtime owns identity, composition and prompt delivery,
      // so the provider's own start() is deliberately not called. The fake still
      // has to hand the engine a controllable run.
      const requestedChildId = spec.childId ?? `dsh-child-${++this.seq}`;
      await prepareContinuable({
        sessionId: requestedChildId,
        parent: spec.request.parent,
        signal: spec.signal,
      });
      const run = this.mintRun(spec.provider);
      return {
        childId: run.id,
        messageId: `dsh-message-${run.id}`,
        result: run.result,
        dispose: () => run.dispose(),
      };
    }
    const start = provider.start;
    if (start === undefined) {
      throw new Error(
        `dsh subagent provider "${spec.provider}" declares neither prepareContinuable nor start`,
      );
    }
    // EXTERNAL path: the service stamps the detached one-shot descriptor before
    // dispatching to the provider (SUBAGENT_DESCRIPTOR_VERSION === 2).
    const run = await start({
      ...spec.request,
      label: spec.label,
      signal: spec.signal,
      descriptor: { version: 2, mode: "one-shot", provider: spec.provider },
    });
    return { childId: run.id, result: run.result, dispose: () => run.dispose() };
  }

  /** Manually settle a specific run (for controllable tests). */
  completeRun(runId: string, result: DshSubagentResult): void {
    this.runs.get(runId)?.complete(result);
  }

  /** Mint the controllable run a start yields (or reject when autoError names it). */
  private mintRun(name: string): FakeRun {
    const rejectMsg = this.autoError.get(name);
    if (rejectMsg) throw new Error(rejectMsg);
    const id = `dsh-run-${++this.seq}`;
    const run = new FakeRun(id);
    this.runs.set(id, run);
    const auto = this.autoComplete.get(name);
    if (auto) {
      setTimeout(() => run.complete(auto), 0);
    }
    return run;
  }

  /**
   * Register a provider for an agent so the adapter's mapping guard passes.
   * The seeded provider is EXTERNAL (no `prepareContinuable`), so the runtime
   * routes to its `start()`, which yields the controllable run (or rejects when
   * `autoError` names it).
   */
  seedProvider(name: string): void {
    this.providers.set(name, {
      name,
      capabilities: {
        agentOptions: true,
        agentPreset: false,
        outputSchema: false,
        depthLimit: false,
      },
      inheritsParentContext: false,
      start: async () => this.mintRun(name),
    });
  }
}

/** Settle the engine's microtask/timer-driven advancement. */
const settle = () => new Promise((r) => setTimeout(r, 30));

const outputBlock = (text: string) => [{ type: "text", text }];

// ── Shared setup ────────────────────────────────────────────────────────────

let tmpDir: string;
let service: FakeSubagentService;
let dispatch: DshDispatchAdapter;

/**
 * Sentinel live parent `Agent` resolved for every spawn by the shared
 * fixture's resolver. The adapter forwards the SAME reference onto the start
 * request (dsh requires `parent: Agent`).
 */
const fakeParent = { id: "fake-parent-agent", inject: () => undefined };

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-dsh-dispatch-"));
  service = new FakeSubagentService();
  dispatch = new DshDispatchAdapter({
    subagents: service,
    directory: tmpDir,
    parentResolver: () => fakeParent,
  });
});

afterEach(() => {
  // Release the fixture's stores, then remove the tree ONCE — a removal that
  // throws must not leave the directory queued for the next sweep.
  removeTempTree(tmpDir);
});


describe("dsh dispatch round surface through the subagent seam", () => {
  it("fires an already-terminal task's listener via microtask (immediate-fire guard)", async () => {
    service.seedProvider("fast");
    service.autoComplete.set("fast", {
      stopReason: "completed",
      output: outputBlock("done early"),
    });
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "fast",
      prompt: "round",
    });
    await settle();

    // Task already completed — a listener registered now must still fire.
    let fired: string | undefined;
    dispatch.registerTerminatedListener(workerTaskId, (tid, status) => {
      fired = `${tid}:${status}`;
    });
    await settle();
    expect(fired).toBe(`${workerTaskId}:completed`);
  });
});
// ── Loop mode through the dsh dispatch path ─────────────────────────────────

describe("loop mode dispatch through the dsh subagent seam", () => {
  it("dispatchRound starts a dsh run and getRoundResult returns its output", async () => {
    service.seedProvider("worker-agent");
    const { workerTaskId, workerSessionId } = await dispatch.dispatchRound({
      originSessionId: "origin-123",
      agent: "worker-agent",
      prompt: "do the round",
      description: "round 1",
    });

    expect(workerTaskId).toMatch(/^dsh-run-/);
    expect(workerSessionId).toBe(workerTaskId);
    expect(service.started).toHaveLength(1);
    expect(service.started[0].name).toBe("worker-agent");
    expect(service.started[0].request.prompt).toEqual([
      { type: "text", text: "do the round" },
    ]);

    service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("round output text"),
    });
    const result = await dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(false);
    expect(result.text).toBe("round output text");
  });

  it("getRoundResult reports the error reason for an errored round", async () => {
    service.seedProvider("worker-agent");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    service.completeRun(workerTaskId, {
      stopReason: "error",
      output: outputBlock("round failed hard"),
    });
    const result = await dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toBe("round failed hard");
  });

  it("registerTerminatedListener fires when the round's run settles", async () => {
    service.seedProvider("worker-agent");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    let fired: string | undefined;
    dispatch.registerTerminatedListener(workerTaskId, (tid, status) => {
      fired = `${tid}:${status}`;
    });
    service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("ok"),
    });
    await settle();
    expect(fired).toBe(`${workerTaskId}:completed`);
    expect(await dispatch.getTaskStatus(workerTaskId)).toBe("completed");
  });

  it("cancelRound cancels a running round via the dsh abort surface", async () => {
    service.seedProvider("worker-agent");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    await dispatch.cancelRound(workerTaskId);
    expect(service.runs.get(workerTaskId)?.disposeCalls).toBeGreaterThanOrEqual(1);
    expect(await dispatch.getTaskStatus(workerTaskId)).toBe("cancelled");
    const result = await dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
  });

  it("readOriginSummary / getLastMessageId degrade when no session client is wired", async () => {
    expect(await dispatch.readOriginSummary("origin-1")).toBe("");
    expect(await dispatch.getLastMessageId("origin-1")).toBeUndefined();
    await dispatch.injectNote("origin-1", "silent note"); // no-op, must not throw
  });

  it("enforces a per-run timeout via the abort timer (dsh has no native timeout)", async () => {
    service.seedProvider("stall");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "stall",
      prompt: "p",
      timeoutMs: 20,
    });
    // The run never settles on its own — the adapter's timer must force it.
    await new Promise((r) => setTimeout(r, 60));
    expect(await dispatch.getTaskStatus(workerTaskId)).toBe("timeout");
  });

  it("clears the per-run timeout timer when the run settles before its deadline", async () => {
    vi.useFakeTimers();
    try {
      service.seedProvider("worker-agent");
      const { workerTaskId } = await dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "worker-agent",
        prompt: "p",
        timeoutMs: 10_000,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      service.completeRun(workerTaskId, {
        stopReason: "completed",
        output: outputBlock("done"),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await dispatch.getTaskStatus(workerTaskId)).toBe("completed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the per-run timeout timer on cancelTask", async () => {
    vi.useFakeTimers();
    try {
      service.seedProvider("worker-agent");
      const { workerTaskId } = await dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "worker-agent",
        prompt: "p",
        timeoutMs: 10_000,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await dispatch.cancelTask(workerTaskId);
      expect(await dispatch.getTaskStatus(workerTaskId)).toBe("cancelled");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Provider-level spawn rejection (the delegation path) ────────────────────

describe("provider-level spawn rejection is surfaced, not swallowed", () => {
  it("errors the loop round when the provider\u0027s start rejects", async () => {
    // The registered provider's start() rejects — a provider-level spawn
    // failure such as the registrar delegating to an unwired host provider
    // (DshSpawnNotWiredError). The fake seam delegates to the provider, so the
    // rejection reaches the adapter exactly as it does in production.
    service.seedProvider("rejecter");
    service.autoError.set("rejecter", "host provider rejected the spawn");

    // Loop path: dispatchRound propagates the same rejection to the caller as a
    // round error rather than returning a phantom task id.
    let roundErr: unknown;
    try {
      await dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "rejecter",
        prompt: "round",
      });
    } catch (e) {
      roundErr = e;
    }
    expect(roundErr).toBeInstanceOf(Error);
    expect((roundErr as Error).message).toContain("host provider rejected the spawn");
  });
});

// ── Outcome dispatch through the dsh subagent seam ──────────────────────────
//
// The legacy graph-engine dispatch cases were deleted with the runtime they
// drove. A dispatched graph node now travels the OUTCOME run path: the dsh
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

  it("delivers both attempts of a TWO-NODE graph and settles it to complete", async () => {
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
      engineStateDir(tmpDir),
    );
    service.seedProvider("worker-agent");
    service.seedProvider("shipper-agent");
    service.autoComplete.set("worker-agent", {
      stopReason: "completed",
      output: outputBlock("work done"),
    });
    service.autoComplete.set("shipper-agent", {
      stopReason: "completed",
      output: outputBlock("shipped"),
    });

    let host: OutcomeHost | undefined;
    const completions: Array<Promise<void>> = [];
    const delivery = new DshOutcomeDelivery({
      subagents: service,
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
      workspaceDir: tmpDir,
      storeRoot: engineStateDir(tmpDir),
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
      expect(started.kind).toBe("started");
      if (started.kind !== "started") return;
      expect(started.dispatched.map((request) => request.attemptId)).toEqual(["work#1"]);
      // The dsh runs resolve asynchronously; the host settles on each
      // observation, and the first settlement arms (and dispatches) the second.
      await settle();
      await Promise.all(completions.splice(0));
      await settle();
      await Promise.all(completions.splice(0));

      expect(service.started.map((entry) => entry.name)).toEqual([
        "worker-agent",
        "shipper-agent",
      ]);
      // Both runs were composed under the declaring session the host recorded —
      // the successor's window has no declaring call of its own.
      expect(service.started.map((entry) => entry.request.sessionId)).toEqual([
        "origin-1",
        "origin-1",
      ]);

      const state = queryGraphs(engineStateDir(tmpDir)).graphs.find(
        (candidate) => candidate.graphId === "dsh.outcome",
      );
      expect(state?.phase).toBe("complete");
      expect(state?.nodes.find((node) => node.nodeId === "work")?.status).toBe("settled");
      expect(state?.nodes.find((node) => node.nodeId === "ship")?.status).toBe("settled");
    } finally {
      host.close();
    }
  });
});

// ── The real host execution-id flow over the production delivery ────────────
//
// DshOutcomeDelivery is PRODUCTION code (src/platform/adapters/dsh/), not a
// test double; the dsh subagent service is the controllable platform boundary
// (the existing FakeSubagentService). The id asserted below is READ FROM THE
// PLATFORM — the run the fake provider created — never a literal this test
// chose. The host runs DURABLE (durability: "file", the shipped default), so
// a second host over the same store root is the restart half of the same fact:
// the platform's execution id is durable, not a local invention.
//
// THE CREDENTIAL SURFACE IS ASSERTED BY SEARCHING THE VALUE, and the value is
// never written into a test name or an assertion message: it reaches the
// delivered start request (the ONE channel that addresses a single worker) and
// appears in no durable artifact, no host report and no log line.

describe("the real host execution-id flow over the production dsh delivery", () => {
  const ID_GRAPH = "dsh.outcome.id-flow";
  const ID_POLICY_ID = "dsh.outcome.id-flow.policy";
  const ID_POLICY_REVISION = "1";
  const ID_POLICY_BODY: CompletionPolicyBody = {
    version: 1,
    default: "ungranted",
    rules: [{ graphId: ID_GRAPH, nodeId: "work", outcome: "done", decision: "allow" }],
  };
  const ID_AUTHORIZED = createCompletionPolicyRegistry({
    policies: [
      {
        ref: completionPolicyRefOf({
          id: ID_POLICY_ID,
          revision: ID_POLICY_REVISION,
          body: ID_POLICY_BODY,
        }),
        body: ID_POLICY_BODY,
      },
    ],
  });
  const ID_DECLARATION: GraphDeclarationV3 = {
    version: 3,
    name: ID_GRAPH,
    nodes: [
      {
        id: "work",
        agent: "worker-agent",
        prompt: "Do the work.",
        outcomes: [{ id: "done" }],
        completion: { mode: "natural", outcome: "done" },
      },
    ],
    edges: [],
    completion_policy: { id: ID_POLICY_ID, revision: ID_POLICY_REVISION },
  };

  /** Every regular file under one root, for a byte-level redaction scan. */
  function filesUnder(root: string): string[] {
    const found: string[] = [];
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) found.push(path);
      }
    };
    walk(root);
    return found;
  }

  /**
   * Throw — never expect — when a surface carries the credential, so a
   * failure names the SURFACE and never prints the value or a machine path.
   */
  function expectNoCredential(label: string, text: string, credential: string): void {
    if (text.includes(credential)) {
      throw new Error(label + " carried the attempt credential value");
    }
  }

  function expectNoCredentialBytes(label: string, root: string, credential: string): void {
    const needle = Buffer.from(credential, "utf8");
    for (const file of filesUnder(root)) {
      if (readFileSync(file).includes(needle)) {
        throw new Error(label + " carried the attempt credential value");
      }
    }
  }

  interface IdFlow {
    readonly host: OutcomeHost;
    readonly storeRoot: string;
    readonly effect: OutcomeDispatchEffectKey;
    readonly platformRunId: string;
    readonly credential: string;
    readonly startRequestText: string;
  }

  /** Start ONE attempt through the real delivery and read what the platform minted. */
  async function startOneAttempt(): Promise<IdFlow> {
    const storeRoot = join(tmpDir, "host-store");
    persistDeclaredGraph(
      buildDeclaredOutcomeGraph({
        declaration: ID_DECLARATION,
        completionPolicies: ID_AUTHORIZED,
      }),
      storeRoot,
    );
    service.seedProvider("worker-agent");
    let host: OutcomeHost | undefined;
    const delivery = new DshOutcomeDelivery({
      subagents: service,
      parentResolver: () => fakeParent,
      onStartFailed: () => {},
      // THE PRODUCTION WIRING (src/entries/dsh.ts): the platform's own id is
      // what turns the execution registry's 'creating' row into 'created'.
      onStarted: (_request, effect, execution) => {
        host?.confirmExecution(effect, execution);
      },
      onSettled: () => {},
    });
    host = OutcomeHost.open({
      workspaceDir: tmpDir,
      storeRoot,
      deliver: delivery.deliver,
      validators: createValidatorRegistry([]),
      completionPolicies: ID_AUTHORIZED,
      // The shipped decision (see src/entries/dsh.ts): no identity capability.
      declareInvocationIdentity: false,
    });
    const started = await host.startDeclaredGraph(ID_GRAPH, {
      sessionId: "origin-1",
      agent: "emperor",
    });
    if (started.kind !== "started") {
      throw new Error("fixture: the graph did not start (" + started.kind + ")");
    }
    const effect = dispatchEffectKeyOf(ID_GRAPH, "work#1");
    await settle();
    // THE PLATFORM'S OWN ID: the run the fake provider created, read from the
    // platform side rather than chosen by this test.
    const runIds = [...service.runs.keys()];
    if (runIds.length !== 1) {
      throw new Error(
        "fixture: expected exactly one platform run, observed " + runIds.length,
      );
    }
    const platformRunId = runIds[0];
    const credential = host.credentials.resolve({
      graphId: ID_GRAPH,
      nodeId: "work",
      attemptId: "work#1",
    });
    if (credential === undefined) {
      throw new Error("fixture: the host vault holds no credential for work#1");
    }
    const startRequestText = JSON.stringify(service.started[0]?.request ?? null);
    return { host, storeRoot, effect, platformRunId, credential, startRequestText };
  }

  it("records the platform-minted dsh run id as the durable execution id of the effect", async () => {
    // LOG CAPTURE FIRST, on the root the delivery's sub-logger inherits from.
    const logLines: string[] = [];
    getRootLogger().attachTransport((entry) => {
      try {
        logLines.push(JSON.stringify(entry));
      } catch {
        // A log object this test cannot serialize is not the credential channel.
      }
    });
    const logMark = logLines.length;
    const flow = await startOneAttempt();
    const scenarioLogLines = logLines.slice(logMark);
    try {
      // THE DURABLE REGISTRY ANSWERS THE PLATFORM'S ID, in the 'created' state —
      // not 'pending', not 'creating', and not an id this test invented.
      const index = HostExecutionIndex.open({ root: flow.storeRoot });
      try {
        const row = index.read(flow.effect);
        expect(row?.state).toBe("created");
        expect(row?.execution?.executionId).toBe(flow.platformRunId);
      } finally {
        // The registry's connection is NOT the host's: an index read inline and
        // dropped would keep the store file open inside the temp tree.
        index.close();
      }
      expect(flow.host.dispatch.lookup(flow.effect).kind).toBe("created");

      // THE CREDENTIAL REACHES THE DISPATCH REQUEST — the one channel that
      // addresses a single worker — and no surface below does.
      if (!flow.startRequestText.includes(flow.credential)) {
        throw new Error(
          "the delivered dsh start request did not carry the attempt credential",
        );
      }
      expectNoCredentialBytes("the host store root", flow.storeRoot, flow.credential);
      expectNoCredentialBytes(
        "the persisted workspace state",
        engineStateDir(tmpDir),
        flow.credential,
      );

      // A LOG-CAPTURE SELF-CHECK: a probe through the same sub-logger channel
      // the delivery uses is captured, so the check below is about the CHANNEL
      // rather than about a transport that was never attached. This success
      // path emits no log line at all, which the count pins.
      createSubLogger("test:p0-log-probe").info("p0-log-probe-marker");
      expect(
        logLines.slice(logMark).some((line) => line.includes("p0-log-probe-marker")),
      ).toBe(true);
      expect(scenarioLogLines.length).toBe(0);
      for (const line of scenarioLogLines) {
        expectNoCredential("a log line", line, flow.credential);
      }

      // THE COMPLETION REPORT: the platform's run finishes, the host settles the
      // attempt through the real complete entry, and the report it returns
      // carries no credential.
      service.completeRun(flow.platformRunId, {
        stopReason: "completed",
        output: outputBlock("done"),
      });
      await settle();
      const report = await flow.host.complete(ID_GRAPH, "work#1");
      expect(report.kind).toBe("settled");
      if (report.kind === "settled") {
        expect(report.settlement.kind).toBe("accepted");
      }
      expectNoCredential("the host completion report", JSON.stringify(report), flow.credential);
      expectNoCredentialBytes("the host store root", flow.storeRoot, flow.credential);
      expectNoCredentialBytes(
        "the persisted workspace state",
        engineStateDir(tmpDir),
        flow.credential,
      );
    } finally {
      flow.host.close();
    }
  });

  it("a second host instance over the same store root answers the SAME platform execution id", async () => {
    const flow = await startOneAttempt();
    const platformRunId = flow.platformRunId;
    flow.host.close();
    // A NEW host over the SAME durable root — the restart half of the fact.
    const second = OutcomeHost.open({
      workspaceDir: tmpDir,
      storeRoot: flow.storeRoot,
      deliver: () => {
        throw new Error("a restarted host must not dispatch during this check");
      },
      validators: createValidatorRegistry([]),
      completionPolicies: ID_AUTHORIZED,
      declareInvocationIdentity: false,
    });
    try {
      expect(second.dispatch.lookup(flow.effect).kind).toBe("created");
      const index = HostExecutionIndex.open({ root: flow.storeRoot });
      try {
        const row = index.read(flow.effect);
        expect(row?.state).toBe("created");
        expect(row?.execution?.executionId).toBe(platformRunId);
      } finally {
        // The registry's connection is NOT the host's: an index read inline and
        // dropped would keep the store file open inside the temp tree.
        index.close();
      }
    } finally {
      second.close();
    }
  });
});
// ── Parent resolution ─────────────────────────────────────────────────

describe("dsh dispatch parent resolution", () => {
  it("forwards the resolved live parent Agent byte-identically to the activation", async () => {
    service.seedProvider("worker-agent");
    const parent = { id: "live-parent-agent", inject: () => undefined };
    const seenSessions: string[] = [];
    const adapter = new DshDispatchAdapter({
      subagents: service,
      directory: tmpDir,
      parentResolver: (sid) => {
        seenSessions.push(sid);
        return sid === "origin-1" ? parent : undefined;
      },
    });

    await adapter.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });

    // The resolver received the parent/origin session id and its result was
    // forwarded as the SAME reference (not cloned, not undefined).
    expect(seenSessions).toEqual(["origin-1"]);
    expect(service.started).toHaveLength(1);
    expect(service.started[0].request.parent).toBe(parent);
  });

  it("fails loud with DshParentUnresolvedError and never calls start when no parent resolves", async () => {
    service.seedProvider("orphan");
    const adapter = new DshDispatchAdapter({
      subagents: service,
      directory: tmpDir,
      parentResolver: () => undefined,
    });

    let err: unknown;
    try {
      await adapter.dispatchRound({
        originSessionId: "missing-session",
        agent: "orphan",
        prompt: "p",
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(DshParentUnresolvedError);
    expect((err as DshParentUnresolvedError).sessionId).toBe("missing-session");
    expect(String((err as Error).message)).toContain("missing-session");
    // The spawn never reached the seam — no `parent: undefined` was shipped.
    expect(service.started).toHaveLength(0);
  });

  it("fails loud when no parentResolver is wired at all", async () => {
    service.seedProvider("orphan");
    const adapter = new DshDispatchAdapter({
      subagents: service,
      directory: tmpDir,
    });

    let err: unknown;
    try {
      await adapter.dispatchRound({
        originSessionId: "session-x",
        agent: "orphan",
        prompt: "p",
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(DshParentUnresolvedError);
    expect((err as DshParentUnresolvedError).sessionId).toBe("session-x");
    expect(service.started).toHaveLength(0);
  });

});

// ── dsh 0.2.x SubagentCapabilities contract ─────────────────────────────────

describe("dsh 0.2.x subagent capability contract", () => {
  const capabilityDef: AgentDefinition = {
    id: "cap-probe",
    name: "Capability Probe",
    description: "test definition for capability assertions",
    systemPrompt: "",
  };

  it("declares exactly the four required booleans, with agentOptions true", () => {
    const registrar = new DshAgentRegistrar({ subagents: service });
    const capabilities: DshSubagentCapabilities =
      registrar.buildProvider(capabilityDef).capabilities;

    // dsh 0.2.x declares FOUR SubagentCapabilities booleans
    // (packages/subagent/subagent/src/types.ts:123-129): `agentPreset` replaced
    // the removed `toolFilter`/`persona` pair. A missing/extra key or a
    // non-boolean value fails here.
    expect(Object.keys(capabilities).sort()).toEqual([
      "agentOptions",
      "agentPreset",
      "depthLimit",
      "outputSchema",
    ]);
    for (const value of Object.values(capabilities)) {
      expect(typeof value).toBe("boolean");
    }

    // rolebox emits its definition's model override as request.agentOptions, so
    // dsh's assertCapabilities
    // (packages/subagent/subagent/src/index.ts:631-651) accepts a start
    // carrying it instead of rejecting with UNSUPPORTED_CAPABILITY.
    expect(capabilities.agentOptions).toBe(true);
    // rolebox requests no independent preset: its roles ride in the prompt.
    expect(capabilities.agentPreset).toBe(false);
  });

  it("forwards a start request carrying agentOptions into start()", async () => {
    const captured: DshSubagentStartRequest[] = [];
    const registrar = new DshAgentRegistrar({
      subagents: service,
      onSpawn: async (_definition, request) => {
        captured.push(request);
        return new FakeRun("cap-probe-run");
      },
    });
    const provider = registrar.buildProvider(capabilityDef);
    const start = provider.start;
    if (start === undefined) {
      throw new Error("a rolebox provider must expose an external start()");
    }

    const options = { provider: "openai", model: "deepseek-chat" };
    await start({
      prompt: outputBlock("do the work"),
      parent: fakeParent,
      signal: new AbortController().signal,
      agentOptions: options,
      // The dsh service stamps the resolved child descriptor before start().
      descriptor: {},
    });

    // capabilityDef has no model override to merge, so the agentOptions carried
    // by the start request reach the delegated start unchanged.
    expect(captured).toHaveLength(1);
    expect(captured[0].agentOptions).toEqual(options);
  });
});

// ── dsh 0.2.x continuable-creation capability (prepareContinuable) ──────────

describe("dsh 0.2.x continuable-creation contract (prepareContinuable)", () => {
  const continuableDef: AgentDefinition = {
    id: "continuable-probe",
    name: "Continuable Probe",
    description: "test definition for continuable assertions",
    systemPrompt: "",
  };

  const makeRequest = (): DshContinuableCreateRequest => ({
    sessionId: "child-session-1",
    parent: fakeParent,
    signal: new AbortController().signal,
  });

  it("the service gate rejects a provider without prepareContinuable (control)", async () => {
    // Negative control proving the gate is real: the fake mirrors dsh's
    // `UNSUPPORTED_CAPABILITY` rejection for a provider lacking the method
    // (packages/subagent/subagent/src/index.ts:598-603).
    service.seedProvider("no-continuable");
    let caught: unknown;
    try {
      await service.prepareContinuable("no-continuable", makeRequest());
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string }).code).toBe("UNSUPPORTED_CAPABILITY");
  });

  it("a continuable start against a rolebox provider is NOT rejected", async () => {
    const registrar = new DshAgentRegistrar({ subagents: service });
    const provider = registrar.buildProvider(continuableDef);
    service.registerProvider(provider);

    // Method presence IS the capability (types.ts:374-389), so a rolebox
    // provider must expose `prepareContinuable` and survive the service's
    // resolution without an UNSUPPORTED_CAPABILITY rejection.
    expect(typeof provider.prepareContinuable).toBe("function");

    const spec = await service.prepareContinuable(continuableDef.id, makeRequest());
    expect(spec).toBeDefined();
  });

  it("declares the fresh-start choice by omitting the spec's seed field", async () => {
    const provider = registrarFor(continuableDef);
    const spec = await provider.prepareContinuable!(makeRequest());

    // dsh's ContinuableCreateSpec has exactly ONE field, `seed`
    // (packages/subagent/subagent/src/types.ts:237-244): a present array seeds
    // the child from the parent's completed-turn log, while ABSENCE is exactly
    // the fresh-start declaration the continuation manager reads at
    // continuation.ts:144-145. rolebox chose FRESH-START (Q1), so the spec must
    // carry no `seed` key at all.
    expect(Object.keys(spec)).toEqual([]);
    expect(spec.seed).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(spec, "seed")).toBe(false);
  });

  function registrarFor(def: AgentDefinition): DshSubagentProvider {
    return new DshAgentRegistrar({ subagents: service }).buildProvider(def);
  }
});

// ── Terminating-signal parity on the dsh settlement path ────────────────────
//
// The completion evaluator records the sub-agent's terminating signal on the
// task (`task.terminatingSignal`, completion-evaluator.ts). The dsh adapter
// settles its own tasks, so it must make the same assignment or it would
// diverge from the in-process / opencode / pi paths. The field's only reader
// was the deleted legacy engine's `mapDispatchStatusToSignal`; the parity is
// kept (and pinned here) with no surviving consumer.

describe("terminating-signal parity on dsh completion settlement", () => {
  // `sessionSignalLedger` is a process-wide singleton; reset it around every
  // case so one case's recorded signal cannot leak into another.
  beforeEach(() => {
    sessionSignalLedger.resetAll();
  });

  afterEach(() => {
    sessionSignalLedger.resetAll();
  });

  it("settles a completed run with the synthetic answer signal when no signal was recorded", async () => {
    service.seedProvider("silent-run");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "silent-run",
      prompt: "round",
    });

    // Settle the run explicitly so the assertion never races a timer.
    service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("finished clean"),
    });
    await settle();

    const task = dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("completed");
    expect(task?.terminatingSignal?.type).toBe("answer");
    expect(task?.terminatingSignal?.payload).toEqual({ __inferred: true });
  });

  it("carries the ledger's terminating signal from the sub-agent session onto the settled task", async () => {
    service.seedProvider("revise-run");
    const { workerTaskId, workerSessionId } = await dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "revise-run",
      prompt: "round",
    });

    // The sub-agent's own `signal()` call lands in the ledger keyed by its
    // session — in dsh a `SubagentRun.id` IS a `SessionId`.
    sessionSignalLedger.record(workerSessionId, "revise_needed", {
      reason: "rework the draft",
    });
    service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("done"),
    });
    await settle();

    const task = dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("completed");
    expect(task?.terminatingSignal?.type).toBe("revise_needed");
    expect(task?.terminatingSignal?.payload).toEqual({ reason: "rework the draft" });
  });

  it("leaves the error path untouched (it maps independently of the signal)", async () => {
    service.seedProvider("error-run");
    const { workerTaskId } = await dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "error-run",
      prompt: "round",
    });
    service.completeRun(workerTaskId, {
      stopReason: "error",
      output: outputBlock("boom"),
    });
    await settle();

    const task = dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("error");
    expect(task?.terminatingSignal).toBeUndefined();
  });
});

describe("dsh dispatch bounded registries and outcome cleanup (M-4)", () => {
  it("evicts oldest terminal task records and dispatch-parent edges past their caps", async () => {
    service.seedProvider("bounded-agent");
    service.autoComplete.set("bounded-agent", {
      stopReason: "completed",
      output: outputBlock("ok"),
    });
    const bounded = new DshDispatchAdapter({
      subagents: service,
      directory: tmpDir,
      parentResolver: () => fakeParent,
      maxRetainedTasks: 1,
      maxChildParentEntries: 1,
    });
    const first = await bounded.dispatchRound({
      originSessionId: "origin-bounded-1",
      agent: "bounded-agent",
      prompt: "one",
    });
    await settle();
    const second = await bounded.dispatchRound({
      originSessionId: "origin-bounded-2",
      agent: "bounded-agent",
      prompt: "two",
    });
    await settle();

    expect(bounded.getTask(first.workerTaskId)).toBeUndefined();
    expect(bounded.getTask(second.workerTaskId)?.status).toBe("completed");
    expect(bounded.resolveSessionChain(first.workerSessionId)).toEqual([first.workerSessionId]);
    expect(bounded.resolveSessionChain(second.workerSessionId)).toEqual([
      second.workerSessionId,
      "origin-bounded-2",
    ]);
  });

  it("clears terminal, live, derived and child-listing maps on close", () => {
    const delivery = new DshOutcomeDelivery({
      subagents: service,
      onSettled: () => {},
      onStartFailed: () => {},
    });
    (delivery as any).terminalRuns.set("e1", { stopReason: "completed" });
    (delivery as any).derivedOutcomes.set("e1", { kind: "unavailable", reason: "x" });
    (delivery as any).childListings.set("p1", []);
    (delivery as any).liveRuns.set("e2", {});
    delivery.close();
    expect((delivery as any).terminalRuns.size).toBe(0);
    expect((delivery as any).derivedOutcomes.size).toBe(0);
    expect((delivery as any).childListings.size).toBe(0);
    expect((delivery as any).liveRuns.size).toBe(0);
    delivery.close();
  });
});

// ── Import hygiene ──────────────────────────────────────────────────────────

describe("dsh dispatch code import hygiene", () => {
  it("contains no @opencode-ai or @deepseek-ai imports", () => {
    const source = readFileSync(
      join(import.meta.dirname, "../../../../../src/platform/adapters/dsh/execution/dispatch.ts"),
      "utf-8",
    );
    expect(source.includes("@opencode-ai")).toBe(false);
    expect(source.includes("@deepseek-ai/")).toBe(false);
  });
});
