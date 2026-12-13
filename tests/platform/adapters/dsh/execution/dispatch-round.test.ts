/**
 * DSH dispatch adapter round/loop surface, settlement totality, parent
 * resolution, capability contracts and terminating-signal parity.
 *
 * Split from the former monolithic dispatch.test.ts; shared fixture lives in
 * ./dispatch-fixtures.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  join,
} from "node:path";
import {
  DshDispatchAdapter,
  DshParentUnresolvedError,
} from "../../../../../src/platform/adapters/dsh/execution/dispatch.ts";
import type {
  DshContinuableCreateRequest,
  DshSubagentCapabilities,
  DshSubagentProvider,
  DshSubagentStartRequest,
} from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import {
  DshAgentRegistrar,
} from "../../../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import type {
  AgentDefinition,
} from "../../../../../src/platform/types.ts";
import {
  sessionSignalLedger,
} from "../../../../../src/signal/session-signal-ledger.ts";
import {
  setupDispatchFixture,
  teardownDispatchFixture,
  fx,
  fakeParent,
  outputBlock,
  FakeRun,
} from "./dispatch-fixtures.ts";

beforeEach(setupDispatchFixture);
afterEach(teardownDispatchFixture);

describe("dsh dispatch round surface through the subagent seam", () => {
  it("fires an already-terminal task's listener via microtask (immediate-fire guard)", async () => {
    fx.service.seedProvider("fast");
    fx.service.autoComplete.set("fast", {
      stopReason: "completed",
      output: outputBlock("done early"),
    });
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "fast",
      prompt: "round",
    });
    await vi.waitFor(() => expect(fx.dispatch.getTask(workerTaskId)?.status).toBe("completed"));

    // Task already completed — a listener registered now must still fire.
    let fired: string | undefined;
    fx.dispatch.registerTerminatedListener(workerTaskId, (tid, status) => {
      fired = `${tid}:${status}`;
    });
    await vi.waitFor(() => expect(fired).toBe(`${workerTaskId}:completed`));
  });
});

// ── Loop mode through the dsh dispatch path ─────────────────────────────────

describe("loop mode dispatch through the dsh subagent seam", () => {
  it("dispatchRound starts a dsh run and getRoundResult returns its output", async () => {
    fx.service.seedProvider("worker-agent");
    const { workerTaskId, workerSessionId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-123",
      agent: "worker-agent",
      prompt: "do the round",
      description: "round 1",
    });

    expect(workerTaskId).toMatch(/^dsh-run-/);
    expect(workerSessionId).toBe(workerTaskId);
    expect(fx.service.started).toHaveLength(1);
    expect(fx.service.started[0].name).toBe("worker-agent");
    expect(fx.service.started[0].request.prompt).toEqual([
      { type: "text", text: "do the round" },
    ]);

    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("round output text"),
    });
    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(false);
    expect(result.text).toBe("round output text");
  });

  it("getRoundResult reports a sidecar write failure and preserves the in-memory output", async () => {
    // A plain file where the results directory should go makes materialize fail.
    writeFileSync(join(fx.tmpDir, ".rolebox"), "not a directory");
    fx.service.seedProvider("worker-agent");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("round output preserved"),
    });
    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toBeTruthy();
    expect(result.text).toBe("round output preserved");
  });

  it("getRoundResult reports a sidecar read failure and returns the in-memory fallback", async () => {
    fx.service.seedProvider("worker-agent");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    let terminated = false;
    fx.dispatch.registerTerminatedListener(workerTaskId, () => { terminated = true; });
    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("read fallback text"),
    });
    await vi.waitFor(() => expect(terminated).toBe(true));
    const sidecarPath = fx.dispatch.getTask(workerTaskId)?.result?.sidecarPath;
    expect(sidecarPath).toBeTruthy();
    rmSync(sidecarPath!, { force: true });

    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toContain("sidecar read failed");
    expect(result.text).toBe("read fallback text");
  });

  it("getRoundResult reports the error reason for an errored round", async () => {
    fx.service.seedProvider("worker-agent");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    fx.service.completeRun(workerTaskId, {
      stopReason: "error",
      output: outputBlock("round failed hard"),
    });
    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toBe("round failed hard");
  });

  it("registerTerminatedListener fires when the round's run settles", async () => {
    fx.service.seedProvider("worker-agent");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    let fired: string | undefined;
    fx.dispatch.registerTerminatedListener(workerTaskId, (tid, status) => {
      fired = `${tid}:${status}`;
    });
    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("ok"),
    });
    await vi.waitFor(() => expect(fired).toBe(`${workerTaskId}:completed`));
    expect(await fx.dispatch.getTaskStatus(workerTaskId)).toBe("completed");
  });

  it("cancelRound cancels a running round via the dsh abort surface", async () => {
    fx.service.seedProvider("worker-agent");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "worker-agent",
      prompt: "p",
    });
    await fx.dispatch.cancelRound(workerTaskId);
    expect(fx.service.runs.get(workerTaskId)?.disposeCalls).toBeGreaterThanOrEqual(1);
    expect(await fx.dispatch.getTaskStatus(workerTaskId)).toBe("cancelled");
    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
  });

  it("readOriginSummary / getLastMessageId degrade when no session client is wired", async () => {
    expect(await fx.dispatch.readOriginSummary("origin-1")).toBe("");
    expect(await fx.dispatch.getLastMessageId("origin-1")).toBeUndefined();
    await fx.dispatch.injectNote("origin-1", "silent note"); // no-op, must not throw
  });

  it("enforces a per-run timeout via the abort timer (dsh has no native timeout)", async () => {
    vi.useFakeTimers();
    try {
      fx.service.seedProvider("stall");
      const { workerTaskId } = await fx.dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "stall",
        prompt: "p",
        timeoutMs: 20,
      });
      // The run never settles on its own — the adapter's timer must force it.
      await vi.advanceTimersByTimeAsync(60);
      expect(await fx.dispatch.getTaskStatus(workerTaskId)).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the per-run timeout timer when the run settles before its deadline", async () => {
    vi.useFakeTimers();
    try {
      fx.service.seedProvider("worker-agent");
      const { workerTaskId } = await fx.dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "worker-agent",
        prompt: "p",
        timeoutMs: 10_000,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      fx.service.completeRun(workerTaskId, {
        stopReason: "completed",
        output: outputBlock("done"),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await fx.dispatch.getTaskStatus(workerTaskId)).toBe("completed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the per-run timeout timer on cancelTask", async () => {
    vi.useFakeTimers();
    try {
      fx.service.seedProvider("worker-agent");
      const { workerTaskId } = await fx.dispatch.dispatchRound({
        originSessionId: "origin-1",
        agent: "worker-agent",
        prompt: "p",
        timeoutMs: 10_000,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await fx.dispatch.cancelTask(workerTaskId);
      expect(await fx.dispatch.getTaskStatus(workerTaskId)).toBe("cancelled");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Settlement totality and hostile host results ────────────────────────────

describe("dsh dispatch settlement remains total under hostile host results", () => {
  it("finishes terminal settlement even when run.dispose throws synchronously", async () => {
    fx.service.seedProvider("hostile-dispose");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "hostile-dispose",
      prompt: "p",
    });
    let terminated: string | undefined;
    fx.dispatch.registerTerminatedListener(workerTaskId, (_id, status) => { terminated = status; });
    fx.service.runs.get(workerTaskId)!.dispose = () => { throw new Error("dispose exploded"); };
    fx.service.completeRun(workerTaskId, { stopReason: "completed", output: outputBlock("done") });

    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result).toEqual({ text: "done", hadError: false });
    expect(terminated).toBe("completed");
  });

  it("settles cancellation when run.dispose returns a non-Promise value", async () => {
    fx.service.seedProvider("sync-dispose");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "sync-dispose",
      prompt: "p",
    });
    let terminated: string | undefined;
    fx.dispatch.registerTerminatedListener(workerTaskId, (_id, status) => { terminated = status; });
    fx.service.runs.get(workerTaskId)!.dispose = (() => undefined) as never;

    await expect(fx.dispatch.cancelRound(workerTaskId)).resolves.toBeUndefined();
    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(terminated).toBe("cancelled");
  });

  it("settles a hostile result through the error path instead of leaving it running", async () => {
    fx.service.seedProvider("hostile-result");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "hostile-result",
      prompt: "p",
    });
    let terminated: string | undefined;
    fx.dispatch.registerTerminatedListener(workerTaskId, (_id, status) => { terminated = status; });
    const hostile = Object.defineProperty({}, "output", {
      get() { throw new Error("hostile output"); },
    });
    fx.service.runs.get(workerTaskId)!.complete(hostile as never);

    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result.hadError).toBe(true);
    expect(result.errorReason).toContain("hostile output");
    expect(terminated).toBe("error");
  });

  it("tolerates a non-array output payload as empty text", async () => {
    fx.service.seedProvider("non-array-output");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-1",
      agent: "non-array-output",
      prompt: "p",
    });
    fx.service.runs.get(workerTaskId)!.complete({ stopReason: "completed", output: "broken" as never });

    const result = await fx.dispatch.getRoundResult(workerTaskId);
    expect(result).toEqual({ text: "", hadError: false });
  });
});

// ── Provider-level spawn rejection (the delegation path) ────────────────────

describe("provider-level spawn rejection is surfaced, not swallowed", () => {
  it("errors the loop round when the provider\u0027s start rejects", async () => {
    // The registered provider's start() rejects — a provider-level spawn
    // failure such as the registrar delegating to an unwired host provider
    // (DshSpawnNotWiredError). The fake seam delegates to the provider, so the
    // rejection reaches the adapter exactly as it does in production.
    fx.service.seedProvider("rejecter");
    fx.service.autoError.set("rejecter", "host provider rejected the spawn");

    // Loop path: dispatchRound propagates the same rejection to the caller as a
    // round error rather than returning a phantom task id.
    let roundErr: unknown;
    try {
      await fx.dispatch.dispatchRound({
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

// ── Parent resolution ─────────────────────────────────────────────────

describe("dsh dispatch parent resolution", () => {
  it("forwards the resolved live parent Agent byte-identically to the activation", async () => {
    fx.service.seedProvider("worker-agent");
    const parent = { id: "live-parent-agent", inject: () => undefined };
    const seenSessions: string[] = [];
    const adapter = new DshDispatchAdapter({
      subagents: fx.service,
      directory: fx.tmpDir,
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
    expect(fx.service.started).toHaveLength(1);
    expect(fx.service.started[0].request.parent).toBe(parent);
  });

  it("fails loud with DshParentUnresolvedError and never calls start when no parent resolves", async () => {
    fx.service.seedProvider("orphan");
    const adapter = new DshDispatchAdapter({
      subagents: fx.service,
      directory: fx.tmpDir,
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
    expect(fx.service.started).toHaveLength(0);
  });

  it("fails loud when no parentResolver is wired at all", async () => {
    fx.service.seedProvider("orphan");
    const adapter = new DshDispatchAdapter({
      subagents: fx.service,
      directory: fx.tmpDir,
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
    expect(fx.service.started).toHaveLength(0);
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
    const registrar = new DshAgentRegistrar({ subagents: fx.service });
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
      subagents: fx.service,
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
    fx.service.seedProvider("no-continuable");
    let caught: unknown;
    try {
      await fx.service.prepareContinuable("no-continuable", makeRequest());
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string }).code).toBe("UNSUPPORTED_CAPABILITY");
  });

  it("a continuable start against a rolebox provider is NOT rejected", async () => {
    const registrar = new DshAgentRegistrar({ subagents: fx.service });
    const provider = registrar.buildProvider(continuableDef);
    fx.service.registerProvider(provider);

    // Method presence IS the capability (types.ts:374-389), so a rolebox
    // provider must expose `prepareContinuable` and survive the service's
    // resolution without an UNSUPPORTED_CAPABILITY rejection.
    expect(typeof provider.prepareContinuable).toBe("function");

    const spec = await fx.service.prepareContinuable(continuableDef.id, makeRequest());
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
    return new DshAgentRegistrar({ subagents: fx.service }).buildProvider(def);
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
    fx.service.seedProvider("silent-run");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "silent-run",
      prompt: "round",
    });

    // Settle the run explicitly so the assertion never races a timer.
    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("finished clean"),
    });
    await vi.waitFor(() => expect(fx.dispatch.getTask(workerTaskId)?.status).toBe("completed"));

    const task = fx.dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("completed");
    expect(task?.terminatingSignal?.type).toBe("answer");
    expect(task?.terminatingSignal?.payload).toEqual({ __inferred: true });
  });

  it("carries the ledger's terminating signal from the sub-agent session onto the settled task", async () => {
    fx.service.seedProvider("revise-run");
    const { workerTaskId, workerSessionId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "revise-run",
      prompt: "round",
    });

    // The sub-agent's own `signal()` call lands in the ledger keyed by its
    // session — in dsh a `SubagentRun.id` IS a `SessionId`.
    sessionSignalLedger.record(workerSessionId, "revise_needed", {
      reason: "rework the draft",
    });
    fx.service.completeRun(workerTaskId, {
      stopReason: "completed",
      output: outputBlock("done"),
    });
    await vi.waitFor(() => expect(fx.dispatch.getTask(workerTaskId)?.status).toBe("completed"));

    const task = fx.dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("completed");
    expect(task?.terminatingSignal?.type).toBe("revise_needed");
    expect(task?.terminatingSignal?.payload).toEqual({ reason: "rework the draft" });
  });

  it("leaves the error path untouched (it maps independently of the signal)", async () => {
    fx.service.seedProvider("error-run");
    const { workerTaskId } = await fx.dispatch.dispatchRound({
      originSessionId: "origin-signal",
      agent: "error-run",
      prompt: "round",
    });
    fx.service.completeRun(workerTaskId, {
      stopReason: "error",
      output: outputBlock("boom"),
    });
    await vi.waitFor(() => expect(fx.dispatch.getTask(workerTaskId)?.status).toBe("error"));

    const task = fx.dispatch.getTask(workerTaskId);
    expect(task?.status).toBe("error");
    expect(task?.terminatingSignal).toBeUndefined();
  });
});
