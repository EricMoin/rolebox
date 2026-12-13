import { AsyncLocalStorage } from "node:async_hooks";
import { nonEmptyString } from "../domain/reading.ts";
import type {
  HostIdentityCapability,
  HostInvocationIdentity,
  HostWorkerAttemptRef,
  HostWorkerBinding,
  HostWorkerIdentityCapability,
} from "../outcome/host-identity.ts";
import {
  HOST_IDENTITY_VERSION,
  HOST_WORKER_IDENTITY_VERSION,
  readHostInvocationIdentity,
} from "../outcome/host-identity.ts";

/** The host's own view of "which invocation is running now". */
export interface HostInvocationSource {
  /** The identity in effect, or `undefined` when this invocation has none. */
  current(): HostInvocationIdentity | undefined;
}

/**
 * Build one invocation identity from the invoking session and agent.
 *
 * Both components are required together: "the same session" and "the same
 * agent" are ONE attribution, and a host that knows only one of them has no
 * comparable identity. Returns `undefined` rather than half an identity, which
 * the holder then reports as "no identity in effect".
 */
export function hostInvocationIdentity(
  sessionId: unknown,
  agentId: unknown,
): HostInvocationIdentity | undefined {
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (typeof agentId !== "string" || agentId.length === 0) return undefined;
  return readHostInvocationIdentity({ sessionId, agentId });
}

/**
 * The host's readable identity capability: version 1, a stable id, and
 * `current()` delegated to the host's own source — the value the runtime
 * injects as `hostIdentity`.
 */
export function hostIdentityCapability(
  id: string,
  source: HostInvocationSource,
): HostIdentityCapability {
  if (id.length === 0) {
    throw new Error("host-identity: the capability id must be a non-empty string");
  }
  if (typeof source.current !== "function") {
    throw new Error("host-identity: the invocation source must expose current()");
  }
  return Object.freeze({
    version: HOST_IDENTITY_VERSION,
    id,
    current: (): HostInvocationIdentity | undefined => source.current(),
  });
}

/**
 * A holder a host moves as it enters and leaves invocations.
 *
 * The capability answers the identity in effect for the current operation.
 * Concurrent operations must each enter their own scope with {@link run} (an
 * async-local frame), so one operation's completion cannot overwrite or clear
 * another's attribution across an `await`; `set`/`clear` remain for an ambient
 * value (a host operation that runs outside any scoped call):
 *
 *   const invocations = createHostInvocationHolder();
 *   await invocations.run(hostInvocationIdentity(sessionId, agentId), () =>
 *     dispatchOrSubmit(),
 *   );
 */
export interface HostInvocationHolder extends HostInvocationSource {
  /** The value to inject as the runtime's `hostIdentity`. */
  readonly capability: HostIdentityCapability;
  /** Put one invocation in effect (a malformed value clears it). */
  set(identity: HostInvocationIdentity | undefined): void;
  /** Report that this invocation has no identity (an unhosted call). */
  clear(): void;
  /**
   * Run one operation under its own invocation identity. The identity is
   * scoped to this async context, so concurrent operations never overwrite or
   * clear each other's attribution across an `await`.
   */
  run<T>(identity: HostInvocationIdentity | undefined, fn: () => T): T;
}

export function createHostInvocationHolder(
  initial?: HostInvocationIdentity,
): HostInvocationHolder {
  const scoped = new AsyncLocalStorage<{ identity: HostInvocationIdentity | undefined }>();
  let ambient = initial === undefined ? undefined : readHostInvocationIdentity(initial);
  const current = (): HostInvocationIdentity | undefined => {
    const frame = scoped.getStore();
    return frame === undefined ? ambient : frame.identity;
  };
  const set = (identity: HostInvocationIdentity | undefined): void => {
    const normalized = identity === undefined ? undefined : readHostInvocationIdentity(identity);
    const frame = scoped.getStore();
    if (frame === undefined) ambient = normalized;
    else frame.identity = normalized;
  };
  const clear = (): void => set(undefined);
  const capability = hostIdentityCapability("host:invocation-holder", { current });
  return Object.freeze({
    capability,
    set,
    clear,
    run<T>(identity: HostInvocationIdentity | undefined, fn: () => T): T {
      const normalized = identity === undefined ? undefined : readHostInvocationIdentity(identity);
      return scoped.run({ identity: normalized }, fn);
    },
    current,
  });
}

// ── The worker principal ────────────────────────────────────────────────────

/**
 * The SESSION of the operation a host is currently performing — the worker side
 * of the identity model, kept separate from the invocation identity above.
 *
 * WHY SEPARATE. The invocation identity is a PAIR (session and agent) because a
 * host that declares it is declaring that one logical invocation is what
 * dispatches and settles an attempt. The worker binding names a SESSION only:
 * the platform's own scoping unit for a dispatched worker, and the one fact both
 * shipped hosts can substantiate. Folding the two together would either force an
 * agent comparison neither host can make, or silently widen the invocation
 * identity to a session-only value.
 *
 * The raw session is deliberately allowed to be the ONLY thing a host knows
 * here: a session with no agent attribution is still a comparable worker scope,
 * while an identity with no agent is, by the invocation contract, no identity at
 * all.
 */
export interface HostWorkerSessionSource {
  /** The session in effect, or `undefined` when this operation has none. */
  currentSession(): string | undefined;
}

/**
 * A holder a host moves as it enters and leaves one operation, for the worker
 * session. It is set from the platform's own tool-call context
 * (`context.sessionID`) by {@link bindOutcomeToolInvocation}, never from a
 * value any caller of a tool may supply.
 *
 * SCOPED TO THE CALL. The submission ingress captures the answer in the call's
 * own synchronous prologue and requires it to agree with the session the call
 * context carries (see `host-identity.ts`); {@link run} keeps the value in an
 * async-local frame so concurrent calls cannot overwrite or clear each other's
 * session across an `await`.
 */
export interface HostWorkerSessionHolder extends HostWorkerSessionSource {
  /** Put one session in effect (an empty value clears it). */
  set(sessionId: string | undefined): void;
  /** Report that this operation carries no session. */
  clear(): void;
  /**
   * Run one operation under its own worker session. The session is scoped to
   * this async context, so one call's `finally` cannot clear a concurrent
   * call's attribution.
   */
  run<T>(sessionId: string | undefined, fn: () => T): T;
}

export function createHostWorkerSessionHolder(
  initial?: string,
): HostWorkerSessionHolder {
  const scoped = new AsyncLocalStorage<{ sessionId: string | undefined }>();
  let ambient = nonEmptyString(initial);
  const currentSession = (): string | undefined => {
    const frame = scoped.getStore();
    return frame === undefined ? ambient : frame.sessionId;
  };
  const set = (sessionId: string | undefined): void => {
    const normalized = nonEmptyString(sessionId);
    const frame = scoped.getStore();
    if (frame === undefined) ambient = normalized;
    else frame.sessionId = normalized;
  };
  const clear = (): void => set(undefined);
  return Object.freeze({
    set,
    clear,
    run<T>(sessionId: string | undefined, fn: () => T): T {
      return scoped.run({ sessionId: nonEmptyString(sessionId) }, fn);
    },
    currentSession,
  });
}

/** The host's own answers the worker-identity capability is built from. */
export interface HostWorkerIdentitySource {
  /** The invocation identity in effect (session and agent), for diagnostics and scope checks. */
  current(): HostInvocationIdentity | undefined;
  /** The session this operation arrives from, or `undefined` when it has none. */
  currentSession(): string | undefined;
  /** What the host confirmed it dispatched one attempt AS, or `undefined`. */
  bindingFor(attempt: HostWorkerAttemptRef): HostWorkerBinding | undefined;
}

/**
 * The host's worker-identity capability: the invocation identity PLUS the two
 * facts a worker submission is checked against
 * ({@link HostWorkerIdentityCapability}).
 *
 * A capability with a non-empty id and all three functions is built; anything
 * else is a programming error in the host assembly and throws here rather than
 * being injected as a declaration the run path would refuse operation by
 * operation.
 */
export function hostWorkerIdentityCapability(
  id: string,
  source: HostWorkerIdentitySource,
): HostWorkerIdentityCapability {
  if (id.length === 0) {
    throw new Error("host-identity: the capability id must be a non-empty string");
  }
  if (typeof source.current !== "function") {
    throw new Error("host-identity: the invocation source must expose current()");
  }
  if (typeof source.currentSession !== "function") {
    throw new Error("host-identity: the worker source must expose currentSession()");
  }
  if (typeof source.bindingFor !== "function") {
    throw new Error("host-identity: the worker source must expose bindingFor()");
  }
  return Object.freeze({
    version: HOST_WORKER_IDENTITY_VERSION,
    id,
    current: (): HostInvocationIdentity | undefined => source.current(),
    currentSession: (): string | undefined => source.currentSession(),
    bindingFor: (attempt: HostWorkerAttemptRef): HostWorkerBinding | undefined =>
      source.bindingFor(attempt),
  });
}
