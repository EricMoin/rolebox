import { createLogger, logEvent, withLogScope } from "../../log/index.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchHost,
  OutcomeDispatchInvocation,
  OutcomeDispatchRequest, OutcomeExecutionLookup,
  OutcomeExecutionProbe,
  OutcomeExecutionQuery
} from "../outcome/dispatch-effects.ts";
import { dispatchIdempotencyKeyOf } from "../outcome/dispatch-effects.ts";
import type { HostInvocationIdentity } from "../outcome/host-identity.ts";
import {
  HostExecutionIndex,
  executionCacheKeyOf,
  hostExecutionNotCreated,
  type HostExecutionClaim,
  type HostExecutionConfirmation,
  type HostExecutionIdentity,
  type HostExecutionNotCreated,
} from "./execution-index.ts";
import {
  InputViewRefusalError,
  materializeInputView,
  type DeliveredInputView,
  type InputDeliveryLocation,
  type InputDeliveryRefusal,
} from "./input-view.ts";

const log = createLogger("graph:host");

// ── The seam and the completion sink ────────────────────────────────────────

/**
 * How the host actually runs one node.
 *
 * SYNCHRONOUS on purpose, exactly like the runtime's dispatch seam: the
 * contract is "hand the request to the platform", not "wait for the worker".
 *
 * THE TWO FAILURE CHANNELS, AND WHAT THEY MEAN. A delivery that throws
 * SYNCHRONOUSLY declares that it did NOT hand the request to the platform: the
 * adapter treats that as the proof it needs to release the create right. A
 * delivery that may have handed the request over and then failed — a rejected
 * start promise, a timeout, a lost callback — MUST NOT throw for it; it reports
 * the failure through the host's asynchronous failure report, which carries no
 * proof and therefore keeps the claim. Throwing synchronously for a failure
 * that may have created something is the one way to make this seam lie.
 *
 * THE PLATFORM SHOULD DEDUPE ON THE STABLE KEY WHEN IT CAN (the second
 * argument, or its `dispatchIdempotencyKeyOf` spelling): this adapter never
 * delivers one effect twice in its own lifetime, and it only ever re-delivers a
 * claim the platform PROVED empty, but no local rule can speak for a request a
 * dead process may have handed over.
 */
export type HostDispatchDelivery = (
  request: OutcomeDispatchRequest,
  effect: OutcomeDispatchEffectKey,
  invocation?: HostDispatchInvocation,
  /**
   * THE INPUT VIEW THIS WORKER IS HANDED, materialized by this adapter from
   * the content store. PRESENT exactly when the attempt consumes at least one
   * upstream result — the entries' retained revisions are already real files
   * whose digests were verified, and `undefined` means this node declares no
   * inputs (never "the view could not be made": that dispatch is refused before
   * the delivery is called at all).
   */
  inputView?: DeliveredInputView,
) => void;

/**
 * The platform invocation a graph's attempt is dispatched under, as the host
 * attributes it.
 *
 * A SESSION, and optionally the agent acting in it. Both components are
 * optional in the type because they carry different weights: the platform needs
 * the session to compose the worker under its parent, while the agent is the
 * attribution a host may additionally declare. The host passes the value
 * it recorded for the GRAPH, so the declaring call, a worker's accepted
 * submission, an observed completion and a boot sweep all name the same parent.
 */
export type HostDispatchInvocation = OutcomeDispatchInvocation;

/** The attempt identity one delivery is bound to, for the completion bridge. */
export interface HostAttemptBinding {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  /**
   * The HOST INVOCATION the attempt was dispatched under, captured from
   * the host's attribution at the moment the delivery was created — the same
   * identity the runtime recorded on the attempt.
   *
   * It is carried on the binding so a completion observed LATER, when no
   * invocation is in effect any more, can be settled in the attribution of the
   * invocation that dispatched the attempt instead of being refused
   * `host-identity-absent`. Absent means the attempt recorded no identity
   * (the host declared none for that invocation), and nothing fabricates one.
   */
  readonly dispatchIdentity?: HostInvocationIdentity;
}

/**
 * Where the adapter reports the bindings it created, so the host can settle an
 * attempt when its worker completes. Optional: a host that drives completion
 * another way (or not at all) passes none, and the adapter only dispatches.
 */
export interface HostCompletionBindingSink {
  bind(binding: HostAttemptBinding): void;
}

/** Inputs to {@link HostOutcomeDispatch}. */
export interface HostOutcomeDispatchOptions {
  /** The host's durable record of what it created (see `execution-index.ts`). */
  readonly executions: HostExecutionIndex;
  /** The platform call that starts one node. */
  readonly deliver: HostDispatchDelivery;
  /**
   * The PLATFORM'S own answer about whether an execution exists for one stable
   * effect id. Optional: a host that cannot ask the platform
   * answers `unknown` for a `creating` effect and blocks.
   *
   * With a port installed, an `absent` answer is a PROOF: it can release a
   * stranded claim so the attempt is created exactly once, and it joins the
   * host's own answer so a lookup never turns "I cannot see" into `absent`. A
   * `created` answer NAMES the execution: the adapter BINDS that name
   * locally when this process still holds the claim, and answers with it either
   * way, so a process that never saw the confirmation finds the SAME execution
   * instead of creating a second one.
   *
   * The port is asked with {@link OutcomeExecutionProbe}: the stable effect key
   * plus the invocation the create carried (read from
   * {@link HostOutcomeDispatchOptions.dispatchInvocation}, the graph's own
   * recorded origin). A platform whose correlation read is asynchronous is
   * primed through {@link HostOutcomeDispatch.primePlatformReadings} before the
   * synchronous run path asks.
   */
  readonly query?: OutcomeExecutionQuery;
  /** Optional completion-binding sink, for a host that settles completions. */
  readonly completions?: HostCompletionBindingSink;
  /**
   * The host's invocation attribution at delivery time, read once per created
   * execution and recorded on the binding. Optional: a host that declares no
   * invocation identity passes none and every binding carries none.
   */
  readonly invocation?: () => HostInvocationIdentity | undefined;
  /**
   * The invocation the platform dispatches this GRAPH's attempts under, read
   * once per created execution and handed to {@link HostDispatchDelivery}. It is
   * a per-graph fact (the declaring invocation), not "whoever is acting now":
   * the successor armed by a completion must be started under the same parent as
   * the entry attempt, and the completion is observed when no tool call is in
   * effect. Optional: a host that keeps no such record passes none, and the
   * platform reports the unnamed dispatch instead of inventing a parent.
   */
  readonly dispatchInvocation?: (graphId: string) => HostDispatchInvocation | undefined;
  /**
   * Notified whenever this adapter establishes an execution for one effect —
   * a confirmation written through {@link HostOutcomeDispatch.confirmStarted},
   * or the platform's named execution bound (or observed) in
   * {@link HostOutcomeDispatch.lookup}. The host records its worker principal
   * from this host fact so a memory-mode worker boundary is never skipped when
   * the confirmation arrived outside `OutcomeHost.confirmExecution`.
   */
  readonly onExecutionBound?: (
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ) => void;
  /**
   * WHERE A DISPATCH MATERIALIZES ITS INPUTS: the root the retained CONTENT
   * objects live under, and the root per-consumer directories are published in.
   *
   * OMITTED, a dispatch whose node declares inputs is REFUSED
   * (`input-delivery-unavailable`) rather than started with nothing to read: an
   * artifact identity the worker cannot resolve is not delivery, and a silent
   * launch would present the absence as a working input. A node that declares no
   * inputs needs no location and is delivered exactly as before.
   */
  readonly inputDelivery?: InputDeliveryLocation;
}

// ── The adapter ─────────────────────────────────────────────────────────────

/** The host's dispatch-execution adapter for the outcome run path. */
export class HostOutcomeDispatch implements OutcomeDispatchHost {
  private readonly executions: HostExecutionIndex;
  private readonly deliver: HostDispatchDelivery;
  private readonly query: OutcomeExecutionQuery | undefined;
  private readonly completions: HostCompletionBindingSink | undefined;
  private readonly invocation: (() => HostInvocationIdentity | undefined) | undefined;
  private readonly dispatchInvocation:
    | ((graphId: string) => HostDispatchInvocation | undefined)
    | undefined;
  /** Records each execution this adapter establishes as a host fact. */
  private readonly onExecutionBound:
    | ((effect: OutcomeDispatchEffectKey, execution: HostExecutionIdentity) => void)
    | undefined;
  /** Where this host's retained objects live and where deliveries are published. */
  private readonly inputDelivery: InputDeliveryLocation | undefined;
  /**
   * THE PLATFORM'S OWN NAMES, as this process has read them.
   *
   * A per-process reading of the platform's answer for effects whose create
   * confirmation this host never recorded. It is NOT a second
   * authority and NOT a durable record: the platform re-answers the same stable
   * question in any process, and the durable execution row (fenced) remains the
   * host's record of what it created. It exists so the boot sweep, the worker
   * binding and the completion authority can name the execution of an attempt
   * whose row is still `creating`.
   */
  private readonly platformExecutions = new Map<string, HostExecutionIdentity>();
  /**
   * Effects whose failed local binding has already been reported, so a lookup
   * repeated by the sweep and by submissions logs the refusal once.
   */
  private readonly unboundReports = new Set<string>();

  constructor(options: HostOutcomeDispatchOptions) {
    this.executions = options.executions;
    this.deliver = options.deliver;
    this.query = options.query;
    this.completions = options.completions;
    this.invocation = options.invocation;
    this.dispatchInvocation = options.dispatchInvocation;
    this.onExecutionBound = options.onExecutionBound;
    this.inputDelivery = options.inputDelivery;
  }

  /**
   * Start one effect's execution, at most once per `(graphId, effectId)`.
   *
   * THE ONE DISPATCH PATH (see the steps below): first dispatch, successor,
   * retry and recovery all take these steps, in this order.
   *
   * 1. CLAIM. The store's unique key hands the create right to exactly one
   *    claimant and mints the GENERATION that claim's later writes must present.
   * 2. ADOPT ONLY ON A PROOF. An effect that is held is normally not delivered.
   *    The one exception is a `creating` claim the PLATFORM proves has no
   *    execution: the stale claim is released by the claim the caller observed,
   *    and the effect is claimed again. No proof means the create refuses.
   * 3. FENCE, THEN DELIVER. The row is moved to `creating` BEFORE the platform
   *    is handed anything, and only by this claim's `(owner, generation)`; a
   *    claim that lost the right cannot deliver.
   * 4. RELEASE ONLY WITH A PROOF. A synchronous delivery refusal means nothing
   *    was handed over, so that claim (and only that claim) is released —
   *    re-creating once, later, is then safe. An asynchronous failure takes the
   *    other channel and keeps the claim.
   * 5. BIND. The completion binding is recorded for the attempt this delivery
   *    created, so a completion observed later can be settled.
   *
   * CONFIRMATION IS SEPARATE. A synchronous delivery cannot know the platform's
   * execution id, so `create` leaves the row `creating` and
   * {@link confirmStarted} records the host fact when the platform names it. A
   * host that never confirms leaves the effect `unknown` — reported as
   * unsettled, never re-dispatched.
   */
  create(request: OutcomeDispatchRequest, effect: OutcomeDispatchEffectKey): void {
    if (effect.graphId !== request.graphId || effect.attemptId !== request.attemptId) {
      throw new Error(
        "host-dispatch: refusing to create effect " +
        JSON.stringify(effect.effectId) +
        " for a request that names graph " +
        JSON.stringify(request.graphId) +
        " attempt " +
        JSON.stringify(request.attemptId) +
        " — the effect key and the request must describe the same execution",
      );
    }
    let claim = this.executions.claim(effect);
    if (claim.kind === "held") {
      const adopted = this.adoptStrandedEffect(effect, claim);
      if (adopted === undefined) {
        throw new Error(
          "host-dispatch: refusing to create effect " +
          JSON.stringify(effect.effectId) +
          " for graph " +
          JSON.stringify(effect.graphId) +
          " — " +
          describeHeldClaim(claim) +
          "; a second execution for one stable effect id is exactly what the create-once " +
          "rule forbids, so the request was NOT delivered",
        );
      }
      claim = adopted;
    }
    if (!this.executions.markCreating(effect, claim.ownerId)) {
      throw new Error(
        "host-dispatch: the create right for effect " +
        JSON.stringify(effect.effectId) +
        " was lost to another host process between the claim and the delivery — nothing " +
        "was delivered and the effect is reported rather than started a second time",
      );
    }
    let dispatchInvocation: HostDispatchInvocation | undefined;
    try {
      // The platform invocation is read HERE, inside the runtime's dispatch
      // window, and from the GRAPH's recorded origin rather than from the
      // ambient attribution: a successor settled out of band must run under the
      // invocation that declared the graph, not under whoever happens to be
      // acting. It is read INSIDE this protected pre-delivery window: a throw
      // here still means nothing was handed to the platform, so the claim below
      // is released exactly like a delivery refusal.
      dispatchInvocation = this.dispatchInvocation?.(request.graphId);
      // THE VIEW IS MATERIALIZED BEFORE THE PLATFORM SEES ANYTHING, and a
      // refusal is raised from inside this window: it is the same synchronous
      // throw the catch below treats as "nothing was handed over", so the claim
      // is released, the effect row stays pending and no worker is started for
      // an input that could not become a file.
      this.deliver(request, effect, dispatchInvocation, this.inputViewOf(request));
    } catch (error) {
      // THE SEAM'S PROOF, AND ONLY THE SEAM'S: a synchronous throw is the
      // delivery refusing to hand the request over (see HostDispatchDelivery),
      // so this claim — the one that just fenced this delivery — may be
      // released and a later recovery creates the attempt exactly once. The
      // release is conditional on (owner, generation): if another process has
      // taken the row over in the meantime, nothing is released.
      try {
        this.executions.release(
          effect,
          claim.ownerId,
          hostExecutionNotCreated(
            "the delivery refused synchronously, before handing the request to the platform",
          ),
        );
      } catch (releaseError) {
        reportHostStepFailure(effect, "release", releaseError);
      }
      throw error;
    }
    // AFTER THIS POINT THE PLATFORM MAY HAVE RECEIVED THE REQUEST. A failure
    // reading the binding identity or recording the completion binding is a
    // host-side diagnostic, NOT a synchronous delivery refusal: throwing here
    // would tell the runtime nothing was handed over while the external work
    // may already be running. Report it and KEEP the claim (`creating`).
    let dispatchIdentity: HostInvocationIdentity | undefined;
    try {
      // The identity is read HERE, synchronously inside the runtime's dispatch
      // window: it is the host's own attribution of the invocation that armed
      // this attempt, and the runtime recorded the same value on the state entry.
      dispatchIdentity = this.invocation?.();
    } catch (error) {
      reportHostStepFailure(effect, "invocation", error);
    }
    try {
      this.completions?.bind({
        graphId: effect.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        ...(dispatchIdentity === undefined ? {} : { dispatchIdentity }),
      });
    } catch (error) {
      reportHostStepFailure(effect, "bind", error);
    }
  }

  /**
   * Materialize one request's bound input view, or raise the structured refusal
   * that stops the dispatch.
   *
   * `undefined` is the honest answer for an attempt that consumes nothing: the
   * node declares no inputs (or declares an empty list), so there is no file to
   * publish and no directory is created. A request that DOES carry inputs and a
   * host with no delivery location is refused by name — the alternative would be
   * starting a worker whose input is an identity it cannot resolve.
   */
  private inputViewOf(request: OutcomeDispatchRequest): DeliveredInputView | undefined {
    const inputs = request.inputs;
    if (inputs === undefined || inputs.length === 0) return undefined;
    const location = this.inputDelivery;
    if (location === undefined) {
      const refusals: InputDeliveryRefusal[] = inputs.map((input) =>
        Object.freeze({
          code: "input-delivery-unavailable" as const,
          from: input.from,
          outcome: input.outcome,
          message:
            "this host was given no input-delivery location, so the retained revisions of " +
            "attempt " +
            JSON.stringify(input.attemptId) +
            " cannot be materialized as files for this node — an artifact identity the worker " +
            "cannot resolve is not delivery, so the attempt is NOT launched",
        }),
      );
      throw new InputViewRefusalError(refusals);
    }
    const materialized = materializeInputView({
      contentStoreRoot: location.contentStoreRoot,
      deliveryRoot: location.deliveryRoot,
      graphId: request.graphId,
      attemptId: request.attemptId,
      inputs,
    });
    if (materialized.kind === "refused") {
      throw new InputViewRefusalError(materialized.refusals);
    }
    return materialized.view;
  }

  /**
   * Record the host execution the platform confirmed for one effect.
   *
   * This is the ONLY way a row becomes `created`, and it takes the platform's
   * real execution/task id: the registry refuses an empty one, so
   * `lookup(...).kind === "created"` always stands for a named host execution.
   *
   * FENCED. The confirmation is applied only if THIS process still holds the
   * claim that marked the effect `creating` — the store's conditional update
   * names `(owner_id, owner_generation)`. A LATE confirmation from an expired
   * owner (a claim that was released and re-taken, or a process restarted under
   * the same owner id) writes nothing, is reported as `false`, and is recorded on
   * the row as a refusal; the host's own execution index exposes the full verdict
   * (`HostExecutionIndex.confirmExecution`) for a caller that reports it.
   *
   * Returns `false` when the row is not this claim's `creating` row — already
   * confirmed, released, fenced, or never created here.
   */
  confirmStarted(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): boolean {
    const confirmed = this.executions.confirm(effect, execution);
    if (confirmed) this.notifyExecutionBound(effect, execution);
    return confirmed;
  }

  /**
   * Whether an execution for this effect exists, as the host can tell — AND
   * WHICH ONE, when either answerer can name it.
   *
   * THE JOIN OF TWO ANSWERERS, and it is deliberately conservative: the host's
   * own durable registry answers for every create it performed, and the platform
   * query port (when installed) answers for what the platform holds. `created`
   * from either side is a fact; `absent` from EITHER side is a PROOF and wins
   * over the other side's `unknown` (a port that cannot SEE an execution proves
   * nothing, and its `unknown` never overrules a local proof of absence — which
   * is what lets a stranded `creating` claim be released); only when neither side
   * can prove absence is the answer `unknown`. A port that cannot answer
   * therefore never degrades into "absent" — which is what would license a
   * second create.
   *
   * A NAMED `created` IS BOUND LOCALLY WHEN THIS PROCESS STILL OWNS THE CLAIM.
   * The one window where that is possible is the confirmation that never
   * arrived while the claim stayed this process's: the platform's answer is the
   * fact the lost callback would have carried, so recording it is the same write
   * `confirmStarted` performs, and it is the SAME conditional write (the store
   * refuses it for any other claim). A claim this process does NOT hold is never
   * rewritten — the platform's name is cached for the attempt and reported, and
   * the durable row is left exactly as the fence left it. Either way the SAME
   * execution is returned, so the recovery never creates a second one.
   */
  lookup(effect: OutcomeDispatchEffectKey): OutcomeExecutionLookup {
    const local = this.namedLocalLookup(effect);
    const platform = this.platformLookup(effect);
    const joined = joinExecutionLookups(local, platform);
    if (joined.kind === "created" && joined.execution !== undefined) {
      this.rememberExecution(effect, joined.execution);
      if (local.kind !== "created") {
        this.bindPlatformExecution(effect, joined.execution);
      }
      this.notifyExecutionBound(effect, joined.execution);
    }
    return joined;
  }

  /**
   * The execution the platform named for this effect, as this process last read
   * it — or `undefined` when no answer has named one.
   *
   * A READING, NOT A SECOND AUTHORITY: it is the platform's own answer to the
   * stable question, re-derivable by asking again in any process, and it exists
   * so the host's completion path and boot sweep can name the execution of an
   * attempt whose durable row never got the confirmation. The
   * durable row stays the authority for what this host created; this is what the
   * PLATFORM says it created.
   */
  namedExecutionOf(effect: OutcomeDispatchEffectKey): HostExecutionIdentity | undefined {
    return this.platformExecutions.get(executionCacheKeyOf(effect));
  }

  /** Forget this process's platform reading and diagnostics for one effect. */
  forget(effect: OutcomeDispatchEffectKey): void {
    const key = executionCacheKeyOf(effect);
    this.platformExecutions.delete(key);
    this.unboundReports.delete(key);
    this.executions.forget(effect);
  }

  /** Drop every process-local cache this adapter holds. */
  close(): void {
    this.platformExecutions.clear();
    this.unboundReports.clear();
  }

  /**
   * Refresh the platform's readings for these probes (the port's `prime`).
   *
   * The host awaits this from its own ASYNCHRONOUS entry points — the
   * declaration seam and the boot sweep — so a platform whose correlation read
   * is asynchronous (dsh lists a parent's children) has its answers ready before
   * the run path's synchronous window opens. A port without `prime`, and a
   * `prime` that fails, both leave every reading unset: the synchronous lookup
   * then answers `unknown` and the effect stays blocked, never guessed. A
   * failure is reported, never propagated into the caller's own result.
   */
  async primePlatformReadings(probes: readonly OutcomeExecutionProbe[]): Promise<void> {
    const prime = this.query?.prime;
    if (prime === undefined || probes.length === 0) return;
    try {
      await prime.call(this.query, probes);
    } catch (error) {
      logEvent("dispatch.prime-failed", {
        probeCount: probes.length,
        failure: describeError(error),
      });
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * A held effect this process may still create, or `undefined` when it may not.
   *
   * Exactly one case qualifies: the row is `creating` and the PLATFORM proves
   * there is no execution for the stable key. That is the crash window's other
   * half after an unproven failure (a claim kept `creating` forever otherwise),
   * and the proof is what makes re-creating safe. A `created` row is an execution
   * that exists; a `pending` row is a live claim whose own lease decides — neither
   * is adopted here.
   */
  private adoptStrandedEffect(
    effect: OutcomeDispatchEffectKey,
    held: Extract<HostExecutionClaim, { kind: "held" }>,
  ): Extract<HostExecutionClaim, { kind: "claimed" }> | undefined {
    if (held.state !== "creating") return undefined;
    const proof = this.proofOfAbsence(effect);
    if (proof === undefined) return undefined;
    if (!this.executions.releaseStale(effect, held, proof)) return undefined;
    const reclaimed = this.executions.claim(effect);
    return reclaimed.kind === "claimed" ? reclaimed : undefined;
  }

  /**
   * The proof that no execution exists for this effect, from the PLATFORM only.
   *
   * `undefined` without a port, when the port cannot answer, and when the port
   * answers `created` — an unanswerable question is never a proof, and a platform
   * that reports an execution is not asked to prove one does not exist.
   */
  private proofOfAbsence(
    effect: OutcomeDispatchEffectKey,
  ): HostExecutionNotCreated | undefined {
    const answer = this.platformLookup(effect);
    if (answer === undefined || answer.kind !== "absent") return undefined;
    return hostExecutionNotCreated(
      "the platform's execution query reports no execution for " +
      dispatchIdempotencyKeyOf(effect),
    );
  }

  /**
   * The platform's own answer, or `undefined` when no port is installed.
   *
   * THE PROBE CARRIES THE INVOCATION THE CREATE WAS HANDED. A platform that
   * correlates a child with its effect needs the parent (dsh lists a parent's
   * children), and the host already holds that fact per graph — the same
   * recorded origin every dispatch window uses — so the question is asked in the
   * scope the create was made in, never against a control plane at large.
   *
   * A port that THROWS has not answered: the failure is reported as `unknown`
   * (never as `absent`, and never as a proof), with a message that says the port
   * itself failed rather than quoting host text — the request carries an attempt
   * credential and a platform error string is exactly the kind of place one could
   * surface.
   */
  private platformLookup(
    effect: OutcomeDispatchEffectKey,
  ): OutcomeExecutionLookup | undefined {
    const query = this.query;
    if (query === undefined) return undefined;
    const invocation = this.dispatchInvocation?.(effect.graphId);
    const probe: OutcomeExecutionProbe = Object.freeze({
      effect,
      ...(invocation === undefined ? {} : { invocation }),
    });
    try {
      return query.lookup(probe);
    } catch {
      withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () => logEvent("dispatch.query-threw"));
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the platform's execution query threw, so whether an execution exists for this " +
          "effect cannot be established",
      });
    }
  }

  /**
   * The host's OWN answer, with the execution the row records named on it.
   *
   * {@link HostExecutionIndex.lookup} answers the three facts but not the name,
   * and the name is exactly what a recovery needs to find the SAME execution.
   * The row is read here — a read of the host's own durable fact, not a second
   * write — and only a `created` row may name one: the store's own CHECK makes
   * "created without an execution id" unrepresentable, and a row that somehow
   * contradicted that is reported `unknown` rather than named.
   */
  private namedLocalLookup(effect: OutcomeDispatchEffectKey): OutcomeExecutionLookup {
    const answer = this.executions.lookup(effect);
    if (answer.kind !== "created") return answer;
    const row = this.executions.read(effect);
    if (row === undefined || row.state !== "created") {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the host registry records effect " +
          JSON.stringify(effect.effectId) +
          " as created but cannot name the execution it records, so the fact cannot be " +
          "reconciled against the platform",
      });
    }
    return Object.freeze({ kind: "created" as const, execution: row.execution });
  }

  /** Remember the platform's own name for one effect's execution. */
  private rememberExecution(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): void {
    this.platformExecutions.set(executionCacheKeyOf(effect), execution);
  }

  /** Notify the host of one established execution fact without letting it break dispatch. */
  private notifyExecutionBound(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): void {
    if (this.onExecutionBound === undefined) return;
    try {
      this.onExecutionBound(effect, execution);
    } catch (error) {
      withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
        log.warn("host-dispatch: recording a bound execution failed", {
          executionId: execution.executionId,
          failure: error instanceof Error ? error.name : typeof error,
        }),
      );
    }
  }

  /**
   * Try to record the platform's named execution on the LOCAL row.
   *
   * This is a WRITE, so it is the same conditional write `confirmStarted`
   * performs: the row must be THIS process's `creating` claim. An attempt whose
   * confirmation never arrived while the claim stayed ours is therefore bound
   * exactly as a late callback would have bound it; a foreign or superseded
   * claim is refused by the store and NOT rewritten, and the refusal is reported
   * once per effect. Either way the platform's name stays readable through
   * {@link namedExecutionOf}, so the attempt is never re-created.
   */
  private bindPlatformExecution(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): void {
    const key = executionCacheKeyOf(effect);
    // AT MOST ONE ATTEMPT PER EFFECT PER PROCESS. A refused conditional write
    // records a durable refusal on the row, and that record exists to diagnose a
    // STALE CONFIRMATION — not to be raised again by every lookup the sweep and
    // the completion path perform for an effect this process does not own.
    if (this.unboundReports.has(key)) return;
    let verdict: HostExecutionConfirmation;
    try {
      verdict = this.executions.confirmExecution(effect, execution);
    } catch (error) {
      withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
        logEvent("dispatch.binding-failed", {
          executionId: execution.executionId,
          failure: describeError(error),
        }),
      );
      return;
    }
    if (verdict.kind === "confirmed" || verdict.kind === "replayed") return;
    this.unboundReports.add(key);
    withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
      logEvent("dispatch.unclaimed-confirmation", {
        executionId: execution.executionId,
        verdict: verdict.kind,
      }),
    );
  }
}

/** Report a host-side failure around delivery without throwing into the dispatch seam. */
function reportHostStepFailure(
  effect: OutcomeDispatchEffectKey,
  stage: "release" | "invocation" | "bind",
  error: unknown,
): void {
  withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
    log.warn("host-dispatch: host step around delivery failed", {
      stage,
      failure: error instanceof Error ? error.name : typeof error,
    }),
  );
}

/**
 * One caught value, described without quoting host text: the error's name and
 * numeric/string `code` when it carries one, never its `message`. A message from
 * the platform/SQLite layer can contain arbitrary host text (paths, rows, even a
 * credential echoed by a remote), so it is not copied into a diagnostic log.
 */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code: unknown = (error as { readonly code?: unknown }).code;
    return typeof code === "string" || typeof code === "number"
      ? error.name + " (" + String(code) + ")"
      : error.name;
  }
  return typeof error;
}

/**
 * Two answers about one effect, combined so that neither side can invent a
 * create the other one knows about.
 *
 * - `created` from EITHER side is a fact and wins;
 * - when BOTH say `created`, the answer that NAMES the execution wins: the
 *   caller needs the platform's own id to find the SAME execution, and a local
 *   answer that names it is preferred because it is this host's own durable row;
 * - `absent` from EITHER side is a PROOF and wins over the other side's
 *   `unknown`. The host's durable registry proves it by construction — every
 *   handover first writes the create-right row, so "no row" (or a released,
 *   expired or own pending claim) means nothing was ever handed to the platform.
 *   The platform proves it by its own contract (see `dispatch-effects.ts`), and
 *   a local `unknown` is overruled by it — which is what lets a stranded
 *   `creating` claim be released. A platform that merely cannot SEE an
 *   execution proves nothing: its `unknown` never overrules a local `absent`,
 *   because that would block a create the host has already proven safe;
 * - with both sides unable to tell, the `unknown` is kept — with the LOCAL
 *   reason when the local side could not tell (`another host process holds the
 *   create right` is more specific than "the port could not answer");
 * - with no port at all the local answer is the answer, exactly as before.
 */
function joinExecutionLookups(
  local: OutcomeExecutionLookup,
  platform: OutcomeExecutionLookup | undefined,
): OutcomeExecutionLookup {
  if (platform === undefined) return local;
  if (local.kind === "created" && platform.kind === "created") {
    return local.execution !== undefined ? local : platform;
  }
  if (local.kind === "created") return local;
  if (platform.kind === "created") return platform;
  if (local.kind === "absent") return local;
  if (platform.kind === "absent") return platform;
  return local;
}

/** One held claim, described for the refusal without quoting a row wholesale. */
function describeHeldClaim(
  claim: Extract<HostExecutionClaim, { kind: "held" }>,
): string {
  if (claim.state === "created") {
    const executionId = claim.execution?.executionId;
    return (
      "a host execution for it already exists" +
      (executionId === undefined ? "" : " (" + JSON.stringify(executionId) + ")")
    );
  }
  if (claim.state === "creating") {
    return (
      "the create request was already handed to the platform and its result is UNKNOWN " +
      "(owner " +
      JSON.stringify(claim.ownerId) +
      ", claim " +
      String(claim.generation) +
      ")"
    );
  }
  return (
    "another host process holds the create right (owner " +
    JSON.stringify(claim.ownerId) +
    ", claim " +
    String(claim.generation) +
    ")"
  );
}
