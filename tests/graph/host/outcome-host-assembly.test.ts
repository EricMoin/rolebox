/**
 * Pure assembly tests for the OutcomeHost constructor's extracted factories.
 *
 * These lock the frozen capability objects, conditional option fields, held
 * claim wording, credential scoping and dispatch/runtime option wiring without
 * opening any store.
 */
import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import {
  createCompletionAuthority,
  createCredentialReading,
  createDispatchOptions,
  createInputDeliveryLocation,
  createReissueFence,
  createRuntimeOptions,
} from "../../../src/graph/host/outcome-host-assembly.ts";
import { INPUT_DELIVERY_DIR } from "../../../src/graph/host/input-view.ts";
import { hostExecutionNotCreated } from "../../../src/graph/host/execution-index.ts";
import type { OutcomeHostOptions } from "../../../src/graph/host/outcome-host-types.ts";
import type { HostExecutionIndex, HostExecutionIdentity } from "../../../src/graph/host/execution-index.ts";
import type { HostCredentialVault } from "../../../src/graph/host/credential-vault.ts";
import type { HostInvocationHolder } from "../../../src/graph/host/identity.ts";
import type { HostDispatchCompletionBridge } from "../../../src/graph/host/completion-bridge.ts";
import type { InputDeliveryLocation } from "../../../src/graph/host/input-view.ts";
import type { OutcomeDispatchRequest, OutcomeDispatchEffectKey } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { OutcomeGraphRuntimeOptions } from "../../../src/graph/outcome/runtime-contract.ts";
import type { HostOutcomeDispatch, HostOutcomeDispatchOptions } from "../../../src/graph/host/dispatch-host.ts";
import type { ValidatorRegistry } from "../../../src/graph/outcome/validators.ts";
import type { CompletionPolicyRegistry } from "../../../src/graph/policy/completion-policy.ts";
import type { CredentialIsolationCapability } from "../../../src/graph/outcome/credential-isolation.ts";
import type { HostIdentityCapability } from "../../../src/graph/outcome/host-identity.ts";
import type { WorkerToolPresentation } from "../../../src/graph/domain/worker-tools.ts";

const EFFECT: OutcomeDispatchEffectKey = Object.freeze({
  graphId: "graph-1",
  effectId: "dispatch:work#1",
  attemptId: "work#1",
});

function hostOptions(overrides: Record<string, unknown> = {}): OutcomeHostOptions {
  return {
    workspaceDir: "/workspace",
    storeRoot: "/host/store",
    deliver: vi.fn(),
    ...overrides,
  } as unknown as OutcomeHostOptions;
}

describe("createInputDeliveryLocation", () => {
  it("defaults the delivery root under the store root and freezes the value", () => {
    const location = createInputDeliveryLocation(hostOptions());
    expect(location).toEqual({
      contentStoreRoot: "/host/store",
      deliveryRoot: join("/host/store", INPUT_DELIVERY_DIR),
    });
    expect(Object.keys(location)).toEqual(["contentStoreRoot", "deliveryRoot"]);
    expect(Object.isFrozen(location)).toBe(true);
  });

  it("honors an explicit inputDeliveryRoot verbatim", () => {
    const location = createInputDeliveryLocation(hostOptions({ inputDeliveryRoot: "/custom/deliveries" }));
    expect(location.deliveryRoot).toBe("/custom/deliveries");
    expect(location.contentStoreRoot).toBe("/host/store");
    expect(Object.isFrozen(location)).toBe(true);
  });
});

describe("createReissueFence", () => {
  function indexWith(claim: unknown): {
    index: HostExecutionIndex;
    claim: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  } {
    const claimFn = vi.fn((..._args: unknown[]) => claim);
    const releaseFn = vi.fn((..._args: unknown[]) => {});
    return {
      index: { claim: claimFn, release: releaseFn } as unknown as HostExecutionIndex,
      claim: claimFn,
      release: releaseFn,
    };
  }

  it("passes a claimed outcome through without the generation", () => {
    const executions = indexWith({ kind: "claimed", ownerId: "owner-1", generation: 9 });
    const fence = createReissueFence(executions.index);
    expect(Object.isFrozen(fence)).toBe(true);
    expect(fence.claim(EFFECT)).toEqual({ kind: "claimed", ownerId: "owner-1" });
    expect(Object.keys(fence.claim(EFFECT))).toEqual(["kind", "ownerId"]);
    expect(executions.claim).toHaveBeenCalledTimes(2);
    expect(executions.claim).toHaveBeenCalledWith(EFFECT);
  });

  it.each([
    ["created", "a host execution for this effect already exists"],
    ["creating", "the create request was already handed to the platform and its result is unknown"],
    ["pending", "another claim owns the create right for this effect"],
  ])("words a held %s claim with its generation", (state, prefix) => {
    const executions = indexWith({ kind: "held", state, ownerId: "other", generation: 4 });
    const fence = createReissueFence(executions.index);
    expect(fence.claim(EFFECT)).toEqual({
      kind: "held",
      reason: prefix + " (claim 4)",
    });
    expect(fence.claim(EFFECT) && Object.keys(fence.claim(EFFECT)!)).toEqual(["kind", "reason"]);
  });

  it("abandons with a not-created proof built from the reason", () => {
    const executions = indexWith({ kind: "claimed", ownerId: "owner", generation: 1 });
    const fence = createReissueFence(executions.index);
    fence.abandon(EFFECT, "owner-2", "no create was attempted");
    expect(executions.release).toHaveBeenCalledTimes(1);
    const args = executions.release.mock.calls[0]!;
    expect(args[0]).toBe(EFFECT);
    expect(args[1]).toBe("owner-2");
    expect(args[2]).toEqual(hostExecutionNotCreated("no create was attempted"));
    expect(Object.isFrozen(args[2])).toBe(true);
  });
});

describe("createCredentialReading", () => {
  const identity = { graphId: "g", nodeId: "n", attemptId: "a" };

  function vault(): {
    value: HostCredentialVault;
    resolve: ReturnType<typeof vi.fn>;
    has: ReturnType<typeof vi.fn>;
    durableRecord: ReturnType<typeof vi.fn>;
  } {
    const resolve = vi.fn((_identity: unknown) => "secret-credential");
    const has = vi.fn((_identity: unknown) => true);
    const durableRecord = vi.fn((_identity: unknown) => "retained" as const);
    return {
      value: { resolve, has, durableRecord } as unknown as HostCredentialVault,
      resolve,
      has,
      durableRecord,
    };
  }

  it("delegates every read for an allowed caller and stays frozen", () => {
    const fake = vault();
    const predicate = vi.fn((_identity: unknown) => true);
    const reading = createCredentialReading(fake.value, predicate);
    expect(Object.isFrozen(reading)).toBe(true);
    expect(Object.keys(reading)).toEqual(["resolve", "has", "durableRecord"]);
    expect(reading.resolve(identity)).toBe("secret-credential");
    expect(reading.has(identity)).toBe(true);
    expect(reading.durableRecord(identity)).toBe("retained");
    expect(predicate).toHaveBeenCalledTimes(3);
    expect(predicate.mock.calls.every(([argument]) => argument === identity)).toBe(true);
    expect(fake.resolve).toHaveBeenCalledWith(identity);
    expect(fake.has).toHaveBeenCalledWith(identity);
    expect(fake.durableRecord).toHaveBeenCalledWith(identity);
  });

  it("returns undefined/false and never touches the vault for a denied caller", () => {
    const fake = vault();
    const predicate = vi.fn((_identity: unknown) => false);
    const reading = createCredentialReading(fake.value, predicate);
    expect(reading.resolve(identity)).toBeUndefined();
    expect(reading.has(identity)).toBe(false);
    expect(reading.durableRecord(identity)).toBeUndefined();
    expect(predicate).toHaveBeenCalledTimes(3);
    expect(fake.resolve).not.toHaveBeenCalled();
    expect(fake.has).not.toHaveBeenCalled();
    expect(fake.durableRecord).not.toHaveBeenCalled();
  });
});

describe("createCompletionAuthority", () => {
  it("passes the attempt reference through and freezes the authority", () => {
    const execution: HostExecutionIdentity = { executionId: "exec-1", taskId: "task-1" };
    const binding = vi.fn((_attempt: unknown) => execution);
    const authority = createCompletionAuthority(binding);
    expect(Object.isFrozen(authority)).toBe(true);
    expect(Object.keys(authority)).toEqual(["executionFor"]);
    const attempt = { graphId: "g", attemptId: "a" };
    expect(authority.executionFor(attempt)).toBe(execution);
    expect(binding).toHaveBeenCalledTimes(1);
    expect(binding.mock.calls[0]![0]).toBe(attempt);
  });
});

describe("createDispatchOptions", () => {
  function request(): OutcomeDispatchRequest {
    return {
      graphId: "graph-1",
      planRevision: "rev",
      nodeId: "work",
      attemptId: "work#1",
      agent: "agent-x",
      prompt: "do it",
      outcomes: [],
      inputs: [],
      credential: "credential-x",
      toolPresentation: { mode: "discover" },
    } as unknown as OutcomeDispatchRequest;
  }

  function setup(options: Record<string, unknown> = {}) {
    const holder: HostInvocationHolder = {
      current: () => ({ sessionId: "session-1", agentId: "agent-1" }),
    } as unknown as HostInvocationHolder;
    const origins = new Map<string, unknown>([
      ["graph-1", { sessionId: "origin-session", agent: "origin-agent" }],
    ]);
    const bind = vi.fn();
    const bridge = { bind } as unknown as HostDispatchCompletionBridge;
    const bridgeFor = vi.fn(() => bridge);
    const hostWorkerTools = vi.fn((
      _invocation: unknown,
      _agent: string,
      _presentation?: WorkerToolPresentation,
    ) => ({
      inheritedTools: ["docs_read"],
      delegationTools: ["graph_declare" as const],
      toolPresentation: { mode: "native" as const },
    }));
    const deliver = vi.fn((..._args: unknown[]) => "ignored");
    const inputDelivery: InputDeliveryLocation = { contentStoreRoot: "/store", deliveryRoot: "/deliver" };
    const dispatchOptions = createDispatchOptions({
      options: hostOptions({ deliver, ...options }),
      executions: { marker: "executions" } as unknown as HostExecutionIndex,
      inputDelivery,
      holder,
      hostWorkerTools,
      originOf: (graphId) => origins.get(graphId) as never,
      bridgeFor,
    });
    return { dispatchOptions, holder, hostWorkerTools, deliver, bridgeFor, bind, inputDelivery };
  }

  it("wires references, query condition and completion binding", () => {
    const fixture = setup();
    const options = fixture.dispatchOptions;
    expect(Object.keys(options)).toEqual([
      "executions", "deliver", "invocation", "dispatchInvocation", "inputDelivery", "completions",
    ]);
    expect(options.executions).toEqual({ marker: "executions" });
    expect(options.inputDelivery).toBe(fixture.inputDelivery);
    expect(options.invocation!()).toEqual({ sessionId: "session-1", agentId: "agent-1" });
    expect(options.dispatchInvocation!("graph-1")).toEqual({
      sessionId: "origin-session",
      agent: "origin-agent",
    });
    expect(options.dispatchInvocation!("unknown")).toBeUndefined();

    const binding = { graphId: "graph-7", attemptId: "a" } as never;
    expect(fixture.bridgeFor).not.toHaveBeenCalled();
    options.completions!.bind(binding);
    expect(fixture.bridgeFor).toHaveBeenCalledWith("graph-7");
    expect(fixture.bind).toHaveBeenCalledWith(binding);

    const withQuery = setup({ query: { marker: "query" } });
    expect(Object.keys(withQuery.dispatchOptions)).toEqual([
      "executions", "deliver", "invocation", "dispatchInvocation", "inputDelivery", "query", "completions",
    ]);
    expect(withQuery.dispatchOptions.query).toEqual({ marker: "query" });
  });

  it("merges the resolved worker tools after the request and calls the delivery seam", () => {
    const fixture = setup();
    const requestValue = request();
    const effect = EFFECT;
    const invocation = { sessionId: "inv-session", agent: "inv-agent" };
    const inputView = { marker: "view" };
    const returned = fixture.dispatchOptions.deliver(
      requestValue,
      effect,
      invocation,
      inputView as never,
    );
    expect(returned).toBeUndefined();
    expect(fixture.hostWorkerTools).toHaveBeenCalledTimes(1);
    expect(fixture.hostWorkerTools.mock.calls[0]).toEqual([
      invocation,
      "agent-x",
      { mode: "discover" },
    ]);
    expect(fixture.deliver).toHaveBeenCalledTimes(1);
    const delivered = fixture.deliver.mock.calls[0]!;
    expect(delivered[0]).toEqual({
      ...requestValue,
      inheritedTools: ["docs_read"],
      delegationTools: ["graph_declare"],
      toolPresentation: { mode: "native" },
    });
    expect(delivered[0]).not.toBe(requestValue);
    expect(delivered[1]).toBe(effect);
    expect(delivered[2]).toBe(invocation);
    expect(delivered[3]).toBe(inputView);
    expect(requestValue.toolPresentation).toEqual({ mode: "discover" });
    expect(requestValue.inheritedTools).toBeUndefined();
  });
});

describe("createRuntimeOptions", () => {
  function fixture(overrides: Record<string, unknown> = {}, hostIdentity?: HostIdentityCapability) {
    const dispatch = { marker: "dispatch" } as unknown as HostOutcomeDispatch;
    const reissueFence = { marker: "fence" } as unknown as NonNullable<OutcomeGraphRuntimeOptions["reissueFence"]>;
    const clock = () => 123;
    const credentialIsolation = { marker: "isolation" } as unknown as CredentialIsolationCapability;
    const completionAuthority = { executionFor: () => undefined } as unknown as NonNullable<OutcomeGraphRuntimeOptions["hostCompletions"]>;
    const runtime = createRuntimeOptions({
      options: hostOptions(overrides),
      dispatch,
      reissueFence,
      clock,
      credentialIsolation,
      hostIdentity,
      completionAuthority,
    });
    return { runtime, dispatch, reissueFence, clock, credentialIsolation, completionAuthority };
  }

  it("uses defaults for validators/artifactRoot and omits absent conditional fields", () => {
    const fixtureValue = fixture();
    const runtime = fixtureValue.runtime;
    expect(Object.keys(runtime)).toEqual([
      "dispatch", "reissueFence", "validators", "artifactRoot", "clock",
      "credentialIsolation", "hostCompletions",
    ]);
    expect(runtime.dispatch).toBe(fixtureValue.dispatch);
    expect(runtime.reissueFence).toBe(fixtureValue.reissueFence);
    expect(runtime.clock).toBe(fixtureValue.clock);
    expect(runtime.credentialIsolation).toBe(fixtureValue.credentialIsolation);
    expect(runtime.hostCompletions).toBe(fixtureValue.completionAuthority);
    expect(runtime.artifactRoot).toBe("/workspace");
    expect(runtime.validators).toBeTypeOf("object");
    expect(runtime).not.toHaveProperty("hostIdentity");
    expect(runtime).not.toHaveProperty("completionPolicies");
    const second = fixture().runtime;
    expect(second.validators).not.toBe(runtime.validators);
  });

  it("passes provided options through and spreads conditional fields in order", () => {
    const validators = { marker: "validators" } as unknown as ValidatorRegistry;
    const completionPolicies = { marker: "policies" } as unknown as CompletionPolicyRegistry;
    const hostIdentity = { version: 1, id: "host", current: () => undefined } as unknown as HostIdentityCapability;
    const fixtureValue = fixture({
      validators,
      artifactRoot: "/artifacts",
      completionPolicies,
    }, hostIdentity);
    const runtime = fixtureValue.runtime;
    expect(runtime.validators).toBe(validators);
    expect(runtime.artifactRoot).toBe("/artifacts");
    expect(runtime.completionPolicies).toBe(completionPolicies);
    expect(runtime.hostIdentity).toBe(hostIdentity);
    expect(Object.keys(runtime)).toEqual([
      "dispatch", "reissueFence", "validators", "artifactRoot", "clock",
      "credentialIsolation", "hostIdentity", "completionPolicies", "hostCompletions",
    ]);
    expect(runtime.hostCompletions).toBe(fixtureValue.completionAuthority);
    expect(runtime.dispatch).toBe(fixtureValue.dispatch);
  });
});
