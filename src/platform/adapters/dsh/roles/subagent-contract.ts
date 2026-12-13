/**
 * Structural DSH subagent contract types (docs/dsh-plugin-contract.md §3.4,
 * §4.2, §4.3).
 *
 * These mirrors keep the adapter free of any runtime dependency on a host SDK:
 * the dsh surface is consumed structurally (duck typing) against the shapes
 * verified in the contract, so unit tests can inject fake doubles.
 *
 * @module
 */

import type { AgentDefinition } from "../../../types.ts";
import type { DshContentBlock } from "../contract-types.ts";

// The shared content-block contract now lives in ../contract-types.ts; keep the
// historical re-export path stable for existing consumers.
export type { DshContentBlock };

// ── Structural dsh types (docs/dsh-plugin-contract.md §3.4, §4.2, §4.3) ────

/**
 * dsh ToolRestriction — allow/deny mask used by subagent `toolFilter` (§4.3).
 */
export type DshToolRestriction = {
  allow?: string[];
  deny?: string[];
};

/**
 * dsh AgentOptions — model/provider vocabulary from dsh-agent (§4.2).
 */
export type DshAgentOptions = {
  provider?: string;
  model?: string;
  maxTokens?: number;
};

/**
 * dsh SubagentCapabilities — the provider's start-time feature flags
 * (`packages/subagent/subagent/src/types.ts:123-129`, dsh 0.2.1-alpha.4).
 * dsh declares FOUR REQUIRED booleans — `agentOptions`, `agentPreset`,
 * `outputSchema`, `depthLimit` — each corresponding one-to-one to a
 * `SubagentStartRequest` option that the service's `assertCapabilities`
 * truthy-checks before establishing the child
 * (`packages/subagent/subagent/src/index.ts:631-651`). A start carrying an
 * option whose capability is falsy is rejected with `UNSUPPORTED_CAPABILITY`.
 *
 * `agentPreset` is new on the 0.2.x line and is the only option that selects an
 * independent child composition (persona + tool composition); rolebox composes
 * its own prompt instead and never requests an independent preset, so it
 * advertises `agentPreset: false`. The former `toolFilter` and `persona` flags
 * are GONE from this interface: dsh 0.2.x removed the start-request tool
 * restriction and persona fields, so a provider that still declared them would
 * be describing an API the host no longer has (and the worker boundary is now
 * enforced by rolebox's own execution guard plus its prompt, not a start-time
 * filter).
 */
export type DshSubagentCapabilities = {
  agentOptions: boolean;
  agentPreset: boolean;
  outputSchema: boolean;
  depthLimit: boolean;
};

/**
 * dsh SubagentStartRequest — the request a child is established with (§4.3).
 * Structural subset; rolebox touches `prompt`/`agentOptions` and forwards the
 * rest untouched.
 *
 * The 0.2.x line moved `signal` and `label` onto the enclosing activation spec
 * ({@link DshSubagentActivationSpec}) and removed `toolFilter`/`persona`. This
 * mirror keeps `signal`/`label` because the provider-facing RESOLVED request
 * ({@link DshResolvedSubagentStartRequest}) still carries them, and because
 * rolebox composes request objects for its own seam.
 */
export type DshSubagentStartRequest = {
  label?: string;
  prompt: DshContentBlock[];
  parent: unknown;
  signal: AbortSignal;
  agentOptions?: DshAgentOptions;
  maxDepth?: number;
  /**
   * Independent child preset selection (`SubagentStartRequest.agentPreset`,
   * dsh 0.2.x). rolebox does not request one: its roles ride in the prompt and
   * its worker tool face is enforced by the execution guard, so the child keeps
   * the parent's composition.
   */
  agentPreset?: string;
  /**
   * The detached durable child descriptor the dsh service resolves and stamps
   * onto the provider-facing request before dispatching to `start()`
   * (`ResolvedSubagentStartRequest = SubagentStartRequest & { descriptor }`,
   * `dsh-subagent/lib/types/types.d.ts:145-148`). OPTIONAL on this base type:
   * it is absent from the start requests rolebox composes itself
   * ({@link DshDispatchAdapter} — dsh, not rolebox, resolves the descriptor),
   * and present on the resolved request a provider's `start()` receives
   * ({@link DshResolvedSubagentStartRequest}). Typed `unknown` because rolebox
   * never reads it.
   */
  descriptor?: unknown;
  /**
   * rolebox extension (NOT part of the dsh vocabulary): the session id whose
   * active role applies to this spawn. Threaded by {@link DshDispatchAdapter}
   * from the parent/origin session; read by the registrar's composition to
   * apply the per-session active role. Absent on requests dsh itself composes
   * → base-agent behavior.
   */
  sessionId?: string;
};

/**
 * dsh `ResolvedSubagentStartRequest` — the provider-facing request a
 * `SubagentProvider.start()` receives AFTER the service resolves and stamps
 * the durable child descriptor
 * (`ResolvedSubagentStartRequest = SubagentStartRequest & { descriptor:
 * SubagentDescriptorData }` — `dsh-subagent/src/types.ts:207-210`, `:373`;
 * dsh 0.1.5-rc.1). The descriptor is REQUIRED here: the service resolves it
 * before dispatching to `start()`, so a session-backed provider can append it
 * inside the child's initial turn. rolebox forwards the request losslessly
 * (`{...request}`) and types the descriptor `unknown` because it never reads
 * it. The compile-time guard below fails the build if `descriptor` regresses
 * to optional.
 */
export type DshResolvedSubagentStartRequest = DshSubagentStartRequest & {
  descriptor: unknown;
};

/**
 * dsh `SubagentResult` — the terminal outcome a `SubagentRun.result` promise
 * resolves with (`dsh-subagent/lib/types/types.d.ts:204-223`):
 * `{ output, structured?, stopReason }` where stopReason ∈
 * `{ completed, aborted, error, 'max-tokens', refusal }`. Modelled so the
 * dispatch adapter reads `run.result` without a cast.
 */
export interface DshSubagentResult {
  /** The child agent's output ContentBlocks (§3.4). */
  output: DshContentBlock[];
  /** Optional structured output (from `SubagentStartRequest.outputSchema`). */
  structured?: unknown;
  /** Why the subagent run ended. */
  stopReason: "completed" | "aborted" | "error" | "max-tokens" | "refusal";
}

/**
 * dsh SubagentRun — the result object a provider's `start()` must return (§4.3).
 */
export type DshSubagentRun = {
  id: string;
  localAgent?: unknown;
  result: Promise<DshSubagentResult>;
  dispose(): Promise<void>;
};

/**
 * dsh `SubagentActivationSpec` — the ONLY entry that establishes a child on the
 * 0.2.x line (`packages/subagent/subagent/src/types.ts:54-66`, dsh
 * 0.2.1-alpha.4). The manager owns identity reservation, composition, prompt
 * delivery, and disposal; the spec names the backend and the result recipient.
 *
 * `provider` is the registered provider NAME, not a function: the service looks
 * the provider up (`SubagentRuntime.startActivation`,
 * `packages/subagent/subagent/src/index.ts:269-284`) and routes on
 * `provider.prepareContinuable`:
 *   - a provider WITH it runs the LOCAL (continuable) manager path — the child
 *     Agent is composed from the parent and the provider contributes only a
 *     {@link DshContinuableCreateSpec} (this is rolebox's path);
 *   - a provider WITHOUT it runs the EXTERNAL path and its `start()` is called.
 *
 * Current source hosts read task options directly from this spec. Published
 * rc3 hosts read them from `request`, excluding `label` and `signal`. Both
 * layouts carry the same composed task so either host can start it in one call.
 * `delivery` selects whether the result reaches the parent model (`"parent"`)
 * or the caller alone (`"caller"`).
 */
export type DshSubagentActivationSpec = Omit<DshSubagentStartRequest, "label" | "signal"> & {
  /** Registered backend to use. */
  readonly provider: string;
  /** Short task label retained in cataloged child membership. */
  readonly label: string;
  /** Optional reserved identity for a local child. */
  readonly childId?: string;
  /** Legacy nested task options for hosts predating activation flattening. */
  readonly request: Omit<DshSubagentStartRequest, "label" | "signal">;
  /** Cancellation before publication. */
  readonly signal: AbortSignal;
  /** Parent delivery notifies the model; caller delivery only returns the result. */
  readonly delivery: "parent" | "caller";
};

/**
 * dsh `SubagentActivation` — the managed execution `startActivation` resolves
 * with (`packages/subagent/subagent/src/types.ts:68-84`, dsh 0.2.1-alpha.4).
 *
 * The child's identity is `childId` (dsh brands it `SessionId`; rolebox reads it
 * as a string) — there is no `run.id` on this line. The terminal outcome is
 * `result` (the same contract as {@link DshSubagentResult}), and `dispose()` is
 * the activation's own abort/release surface.
 */
export type DshSubagentActivation = {
  /** Stable identity of the child session. */
  readonly childId: string;
  /** Accepted inbox message id, present for local children. */
  readonly messageId?: string;
  /** Execution result after teardown settles. */
  readonly result: Promise<DshSubagentResult>;
  /** Stop and release this activation and its owned descendants. */
  dispose(): Promise<void>;
};

/** One {@link DshSubagentActivation} projected onto the run shape rolebox reads. */
export function activationToRun(activation: DshSubagentActivation): DshSubagentRun {
  return { id: activation.childId, result: activation.result, dispose: activation.dispose };
}

/**
 * dsh `ContinuableCreateRequest` — what the continuation manager hands a
 * provider while materializing one continuable child's FIRST activation
 * (`packages/subagent/subagent/src/types.ts:219-229`, dsh 0.1.5-rc.1). The
 * manager has already reserved the durable child identity and owns every later
 * operation, so this carries only what distinguishes a fresh child from one
 * seeded with parent history: the reserved `sessionId` (for provider
 * diagnostics), the delegating `parent` (whose history a seeding provider
 * would read), and caller cancellation.
 *
 * rolebox reads NONE of these fields — its provider declares the FRESH-START
 * choice (see {@link DshSubagentProvider.prepareContinuable}) — but the shape
 * is mirrored so the provider's method signature matches dsh's exactly.
 */
export type DshContinuableCreateRequest = {
  /** The reserved durable child session id, for provider diagnostics. */
  readonly sessionId: string;
  /** The delegating parent agent whose history a seeding provider reads. */
  readonly parent: unknown;
  /** Caller cancellation, which owns preparation only until inbox acceptance. */
  readonly signal: AbortSignal;
};

/**
 * dsh `ContinuableCreateSpec` — a provider's detached contribution to one
 * continuable child's creation (`packages/subagent/subagent/src/types.ts:
 * 237-244`, dsh 0.1.5-rc.1). This is DATA, never a capability: it carries no
 * Agent, handle, prompt delivery, result, or disposal, because the continuation
 * manager owns the child's whole lifecycle after preparation.
 *
 * The ONLY field is `seed` — the completed-turn prefix of the parent's log to
 * seed the child session with. It is OPTIONAL and its ABSENCE is exactly the
 * FRESH-START declaration: `continuation.ts:144-145` reads `prepared.seed`
 * (`undefined` → no inherited events, `childSessionMeta(..., false)`), while a
 * present array is persisted through the child's `create.seed`. rolebox
 * deliberately omits it, matching its `inheritsParentContext: false` stance.
 * The `SessionEvent[]` element type is mirrored loosely (`unknown[]`) because
 * rolebox never constructs one — it only ever returns the absent field — and
 * this adapter stays free of any dsh package import.
 */
export type DshContinuableCreateSpec = {
  /** Completed-turn prefix of the parent's log, or absent for a fresh child. */
  readonly seed?: readonly unknown[];
};

// ── Compile-time contract guard ──────────────────────────────────────
// Erased at emit. Fails `npm run typecheck` when a mirrored surface regresses:
//   - `result` → `Promise<unknown>` (which would reintroduce the
//     dispatch-side cast);
//   - the provider-facing `descriptor` → optional (which would admit a start
//     request without the service-resolved descriptor the dsh service
//     guarantees before dispatching to `start()`);
//   - `seed` → required on the continuable spec (which would make the
//     fresh-start choice inexpressible, since dsh treats ABSENCE as fresh);
//   - `sessionId`/`parent`/`signal` → optional on the continuable request
//     (which would drift from the manager-supplied creation inputs).
type _AssertTrue<T extends true> = T;
type _DshSubagentRunResultGuard = _AssertTrue<
  DshSubagentRun["result"] extends Promise<DshSubagentResult> ? true : false
>;
type _DshResolvedStartDescriptorRequiredGuard = _AssertTrue<
  {} extends Pick<DshResolvedSubagentStartRequest, "descriptor"> ? false : true
>;
type _DshContinuableFreshStartGuard = _AssertTrue<
  {} extends DshContinuableCreateSpec ? true : false
>;
type _DshContinuableRequestFieldsRequiredGuard = _AssertTrue<
  Pick<DshContinuableCreateRequest, "sessionId" | "parent" | "signal"> extends {
    readonly sessionId: string;
    readonly parent: unknown;
    readonly signal: AbortSignal;
  }
    ? true
    : false
>;

/**
 * dsh SubagentProvider — the catalog entry shape registered into
 * `ctx.subagents` (§4.3, `dsh-subagent/lib/types/types.d.ts:268-307`).
 */
export type DshSubagentProvider = {
  name: string;
  capabilities: DshSubagentCapabilities;
  inheritsParentContext: boolean;
  /**
   * dsh 0.3.x continuable-provider flag. On the 0.2.x line method presence of
   * {@link prepareContinuable} selected the local activation path; 0.3.x
   * requires this explicit boolean instead. Both are advertised so the same
   * provider keeps taking the local path on either host line.
   */
  readonly continuable?: true;
  /**
   * dsh `SubagentProvider.agentRouteDefaults` — an optional static
   * provider/model route for one-shot Agent options
   * (`dsh-subagent/src/types.ts:355-361`, dsh 0.1.5-rc.1): detached immutable
   * data that consumers merge tool/model overrides over before preflight, and
   * whose presence requires `agentOptions` support. rolebox deliberately does
   * NOT set it — its route derives per-definition at spawn time (the dynamic
   * `providerRoutes` behavior), and dsh's contract says a provider whose route
   * derives from the parent omits it.
   */
  agentRouteDefaults?: Readonly<{ provider: string; model: string }>;
  /**
   * Establish a ONE-SHOT child. The request is the RESOLVED form — the dsh
   * service has already validated the requested capabilities and stamped the
   * detached child descriptor, so a session-backed provider appends it inside
   * the child's initial turn.
   *
   * OPTIONAL on the 0.2.x line, exactly as dsh declares it. The runtime never
   * calls it for a provider that supplies `prepareContinuable` (that provider
   * takes the LOCAL path — see {@link DshSubagentActivationSpec}), which is why
   * rolebox's providers keep `prepareContinuable` and the spawn composition
   * happens at the call site (DshAgentRegistrar.composeSpawnRequest).
   */
  start?(request: DshResolvedSubagentStartRequest): Promise<DshSubagentRun>;
  /**
   * OPTIONAL (continuable-creation capability) — dsh's analogue of rolebox's
   * opencode `Task(task_id=…)` resumption. Method PRESENCE IS the capability:
   * the dsh service rejects a continuable start on a provider without it with
   * `UNSUPPORTED_CAPABILITY` (`packages/subagent/subagent/src/index.ts:593-606`,
   * `:598`), so a rolebox provider that implements it becomes eligible for
   * continuable children while still serving ordinary one-shot delegations.
   *
   * This is the provider's ONLY participation in a continuable child. The
   * continuation manager owns identity reservation, composition, Agent
   * creation, prompt delivery, cold resume, ownership, and disposal — the
   * provider never sees the child's Agent, handle, turns, or teardown, and
   * must NOT construct or touch the child itself. It contributes a detached
   * {@link DshContinuableCreateSpec} only.
   *
   * rolebox declares the FRESH-START contract: the returned
   * spec OMITS `seed`, so the child session starts fresh rather than being
   * seeded with the parent's completed-turn history. Implemented
   * unconditionally by the registrar's provider builder.
   */
  prepareContinuable?(
    request: DshContinuableCreateRequest,
  ): Promise<DshContinuableCreateSpec>;
};

/**
 * dsh SubagentRuntime seam — the minimal `ctx.subagents` surface this
 * adapter depends on (§4.3,
 * `dsh-subagent/lib/types/index.d.ts:288,294,313` — registerProvider /
 * getProvider / list).
 * Consumed structurally so the real service can be injected in a dsh profile
 * and a fake double can be injected in tests. The start surface
 * (`startActivation`) belongs to the dispatch seam
 * (`DshSubagentDispatchRuntime` in `./dispatch.ts`), not to the catalog
 * adapter, so a registrar double need not implement it.
 */
export type DshSubagentRuntime = {
  registerProvider(provider: DshSubagentProvider): () => void;
  getProvider(name: string): DshSubagentProvider | undefined;
  list(): string[];
};

/**
 * Spawn delegate invoked by a registered provider's `start()`.
 * A host supplies it via DshAgentRegistrarOptions.onSpawn; when absent,
 * `start()` delegates to the host provider named by
 * DshAgentRegistrarOptions.spawnProviderName (default `"spawn"`), and only
 * throws `DshSpawnNotWiredError` when that provider is not registered.
 */
export type DshSpawnDelegate = (
  definition: AgentDefinition,
  request: DshSubagentStartRequest,
) => Promise<DshSubagentRun>;

/**
 * Structural per-session active-role lookup consumed at spawn time.
 *
 * Deliberately a minimal structural subset (only `get`) of the switcher's
 * `ActiveRoleRef` — agent-registrar must NOT import from role-switcher.ts
 * (the switcher imports the registrar type, so a value-level cycle would
 * form). Any object with `get(sessionId): string | null` satisfies it.
 */
export type DshActiveRoleLookup = {
  /** Return the active role id for a session, or `null` for the base agent. */
  get(sessionId: string): string | null;
};

/**
 * Spawn-time context provider — the dsh counterpart of the rolebox
 * `system-transform` hook (which has no dsh hook-level implementation).
 *
 * Given the spawn request's session id, return the rolebox context blocks
 * (available functions / memory / references — the "context injection" that
 * reaches a spawned agent on the non-dsh path) to prepend AHEAD of the active
 * role's prompt. `undefined` (or an empty array) → no context injection, and
 * the spawn stays unchanged. Wired by the dsh plugin with a real
 * implementation; tests inject a fake double.
 * An explicit agentId selects a named subagent's own context regardless of
 * the parent session's active role.
 */
export type DshSpawnContextProvider = (
  sessionId: string,
  agentId?: string,
) => DshContentBlock[] | undefined;

/**
 * Spawn-time probe for the dsh llm service's registered provider routes.
 *
 * Returns the route ids currently registered on `ctx.llm`
 * (`LlmRuntime.listProviders()` → `LlmProviderInfo.id`, the "Provider route key
 * used by `GenerateOptions.provider`" — `dsh-llm/lib/types/types.d.ts:131-138`,
 * `index.d.ts:234`). Wired by the dsh plugin from the mounted llm service;
 * absent when no `ctx.llm` service exists (headless/test doubles), in which
 * case the registrar emits the split unchanged. A throw is treated as "no
 * routes registered" so a probe failure degrades safely instead of failing the
 * spawn. Tests inject a fake.
 */
export type DshProviderRouteProbe = () => readonly string[] | undefined;
