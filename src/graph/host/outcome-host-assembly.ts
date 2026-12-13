import { join } from "node:path";

import type { GraphToolName, OutcomeWorkerPrincipal } from "./tool-binding.ts";
import type { WorkerToolPresentation } from "../domain/worker-tools.ts";
import type { HostCredentialVault } from "./credential-vault.ts";
import { hostExecutionNotCreated, type HostExecutionIndex, type HostExecutionIdentity } from "./execution-index.ts";
import type { HostInvocationHolder } from "./identity.ts";
import type { HostDispatchCompletionBridge } from "./completion-bridge.ts";
import type { HostOutcomeDispatch, HostOutcomeDispatchOptions, HostDispatchInvocation } from "./dispatch-host.ts";
import type { OutcomeHostOptions, HostCredentialReading } from "./outcome-host-types.ts";
import type { InputDeliveryLocation } from "./input-view.ts";
import type { OutcomeDispatchEffectKey } from "../outcome/dispatch-effects.ts";
import { INPUT_DELIVERY_DIR } from "./input-view.ts";
import { createValidatorRegistry } from "../outcome/validators.ts";
import type {
  AttemptCredentialReissueFence,
  HostCompletionAttemptRef,
  HostCompletionAuthority,
  OutcomeGraphRuntimeOptions,
} from "../outcome/runtime-contract.ts";
import type { CredentialIsolationCapability, CredentialStoreIdentity } from "../outcome/credential-isolation.ts";
import type { HostIdentityCapability } from "../outcome/host-identity.ts";

export function createInputDeliveryLocation(options: OutcomeHostOptions): InputDeliveryLocation {
  return Object.freeze({
    contentStoreRoot: options.storeRoot,
    deliveryRoot: options.inputDeliveryRoot ?? join(options.storeRoot, INPUT_DELIVERY_DIR),
  });
}

export function createReissueFence(
  executions: HostExecutionIndex,
): AttemptCredentialReissueFence {
  return Object.freeze({
    claim: (effect: OutcomeDispatchEffectKey) => {
      const claim = executions.claim(effect);
      if (claim.kind === "claimed") {
        return { kind: "claimed" as const, ownerId: claim.ownerId };
      }
      const reason =
        claim.state === "created"
          ? "a host execution for this effect already exists"
          : claim.state === "creating"
            ? "the create request was already handed to the platform and its result is unknown"
            : "another claim owns the create right for this effect";
      return {
        kind: "held" as const,
        reason: reason + " (claim " + String(claim.generation) + ")",
      };
    },
    abandon: (effect: OutcomeDispatchEffectKey, ownerId: string, reason: string) => {
      executions.release(effect, ownerId, hostExecutionNotCreated(reason));
    },
  });
}

export function createCredentialReading(
  vault: HostCredentialVault,
  isCallersToRead: (identity: CredentialStoreIdentity) => boolean,
): HostCredentialReading {
  return Object.freeze({
    resolve: (identity: CredentialStoreIdentity): string | undefined =>
      isCallersToRead(identity) ? vault.resolve(identity) : undefined,
    has: (identity: CredentialStoreIdentity): boolean =>
      isCallersToRead(identity) && vault.has(identity),
    durableRecord: (identity: CredentialStoreIdentity) =>
      isCallersToRead(identity)
        ? vault.durableRecord(identity)
        : undefined,
  });
}

export function createCompletionAuthority(
  executionBindingOf: (attempt: HostCompletionAttemptRef) => HostExecutionIdentity | undefined,
): HostCompletionAuthority {
  return Object.freeze({
    executionFor: (attempt: HostCompletionAttemptRef) =>
      executionBindingOf(attempt),
  });
}

export function createDispatchOptions(input: {
  options: OutcomeHostOptions;
  executions: HostExecutionIndex;
  inputDelivery: InputDeliveryLocation;
  holder: HostInvocationHolder;
  hostWorkerTools: (
    invocation: HostDispatchInvocation | undefined,
    agent: string,
    presentation?: WorkerToolPresentation,
    principal?: OutcomeWorkerPrincipal,
  ) => {
    readonly inheritedTools?: readonly string[];
    readonly delegationTools?: readonly GraphToolName[];
    readonly toolPresentation?: WorkerToolPresentation;
  };
  originOf: (graphId: string) => HostDispatchInvocation | undefined;
  bridgeFor: (graphId: string) => HostDispatchCompletionBridge;
  onExecutionBound?: (
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ) => void;
}): HostOutcomeDispatchOptions {
  return {
    executions: input.executions,
    deliver: (request, effect, invocation, inputView) => {
      const tools = input.hostWorkerTools(invocation, request.agent, request.toolPresentation);
      input.options.deliver({ ...request, ...tools }, effect, invocation, inputView);
    },
    invocation: () => input.holder.current(),
    // The graph's own declaring invocation, not the ambient one: this is what
    // lets a successor armed out of band (and a boot sweep) name the same
    // parent as the entry attempt. The SAME value is what the platform query
    // port is asked with, so the child it correlates is the one this graph
    // dispatched under this parent.
    dispatchInvocation: (graphId) => input.originOf(graphId),
    // THE INPUT VIEW'S TWO ROOTS: the content store the acceptance gate
    // deposited into (this host's own store root), and the tree each consumer's
    // isolated directory is published under.
    inputDelivery: input.inputDelivery,
    ...(input.options.query === undefined ? {} : { query: input.options.query }),
    ...(input.onExecutionBound === undefined ? {} : { onExecutionBound: input.onExecutionBound }),
    completions: {
      bind: (binding) => {
        input.bridgeFor(binding.graphId).bind(binding);
      },
    },
  };
}

export function createRuntimeOptions(input: {
  options: OutcomeHostOptions;
  dispatch: HostOutcomeDispatch;
  reissueFence: AttemptCredentialReissueFence;
  clock: () => number;
  credentialIsolation: CredentialIsolationCapability;
  hostIdentity: HostIdentityCapability | undefined;
  completionAuthority: HostCompletionAuthority;
}): Omit<OutcomeGraphRuntimeOptions, "plan" | "ledger"> {
  return {
    dispatch: input.dispatch,
    reissueFence: input.reissueFence,
    validators: input.options.validators ?? createValidatorRegistry([]),
    artifactRoot: input.options.artifactRoot ?? input.options.workspaceDir,
    clock: input.clock,
    credentialIsolation: input.credentialIsolation,
    ...(input.hostIdentity === undefined ? {} : { hostIdentity: input.hostIdentity }),
    ...(input.options.completionPolicies === undefined
      ? {}
      : { completionPolicies: input.options.completionPolicies }),
    hostCompletions: input.completionAuthority,
  };
}
