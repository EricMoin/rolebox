/**
 * STATE COORDINATION for the outcome-protocol runtime.
 *
 * Owns the runtime's constructed seams and the reads every public operation
 * shares: the one construction of the injected options (including the
 * credential source that adopts every minted credential into the host store
 * before the state recording its digest can commit), the run preflight in its
 * one order, the state and effect-inventory readings, and the capability
 * refusals checked before anything is written.
 *
 * This module is a collaborator of the `OutcomeGraphRuntime` facade and its
 * operation modules; it holds no operation flow of its own.
 */
import { errorText } from "../../utils/error-text.ts";
import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptanceLedger,
  GraphStateRecord,
  PendingEffectRecord,
} from "../ledger/types.ts";
import type { ExecutionProtocolRegistry } from "../protocol/execution-protocol.ts";
import {
  readOutcomeGraphState,
  type OutcomeGraphState,
} from "./graph-state.ts";
import {
  RUNTIME_ATTEMPT_CREDENTIAL_SOURCE,
  mintAttemptCredential,
  type AttemptCredentialSource,
} from "./attempt-credential.ts";
import {
  credentialIsolationRefusal,
  readCredentialIsolationStore,
  type CredentialIsolationCapability,
  type CredentialIsolationStore,
} from "./credential-isolation.ts";
import {
  hostIdentityRefusal,
  readCurrentHostIdentity,
  type HostIdentityCapability,
  type HostIdentityReading,
} from "./host-identity.ts";
import {
  normalizeOutcomeDispatch,
  type NormalizedOutcomeDispatch,
} from "./dispatch-effects.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";
import type {
  AttemptCredentialReissueFence,
  HostCompletionAuthority,
  OutcomeGraphRuntimeOptions,
  OutcomeRuntimeRefusal,
} from "./runtime-contract.ts";
import type { ValidatorRegistry } from "./validators.ts";
import {
  OutcomeRuntimeBudget,
} from "./runtime-budget.ts";
import {
  completionCapabilityRefusal,
  protocolCapabilityRefusal,
} from "./runtime-capabilities.ts";
import {
  ledgerReadRefusal,
  readRuntimeClock,
  stateRefusal,
} from "./runtime-refusals.ts";
import { OutcomeDispatchRecovery } from "./runtime-recovery.ts";
import type { OutcomeReading } from "./runtime-readings.ts";
import {
  isEffectInventory,
  withDeclaredNodeTools,
} from "./runtime-internals.ts";
import type { RunMintContext } from "./runtime-run-mint.ts";
import type { ReduceContext } from "./runtime-reduce.ts";
import type {
  PreflightReading,
  StateRecordReading,
} from "./runtime-settlement.ts";

export class OutcomeRuntimeCoordination {
  /** The graph identity — the compiled plan's own `graphId`. */
  readonly graphId: string;
  /** The plan revision every receipt and state snapshot is bound to. */
  readonly planRevision: string;
  readonly plan: CompiledPlan;
  readonly ledger: AcceptanceLedger;
  readonly dispatch: NormalizedOutcomeDispatch | undefined;
  /**
   * The host's create-right fence. Absent means the mechanism is
   * not installed, and a re-issue refuses rather than running without it.
   */
  readonly reissueFence: AttemptCredentialReissueFence | undefined;
  readonly validators: ValidatorRegistry;
  readonly artifactRoot: string;
  readonly clock: () => number;
  readonly protocols: ExecutionProtocolRegistry | undefined;
  readonly completionPolicies: CompletionPolicyRegistry | undefined;
  readonly credentialIsolation: CredentialIsolationCapability | undefined;
  readonly credentialStore: CredentialIsolationStore | undefined;
  readonly hostIdentity: HostIdentityCapability | undefined;
  /**
   * The host's completion authority: what substantiates a
   * completion fact that no worker bearer vouches for. Absent means the
   * host-completion channel is not enabled for this runtime, and it says so by
   * name instead of settling on the caller's word.
   */
  readonly hostCompletions: HostCompletionAuthority | undefined;
  /**
   * The credential source the run path uses: the injected generator, wrapped so
   * that every credential it mints is ADOPTED BY THE HOST'S STORE before the
   * state recording its digest can be committed.
   *
   * WHY THE STORE SEES IT FIRST. The durable state keeps only the digest, so the
   * store is the only place the credential itself exists once this process is
   * gone. A credential the store never received would make its attempt
   * permanently un-deliverable — including in the commit-then-crash window
   * recovery reconciles, where no create call ever ran. A store that throws therefore
   * fails the mint, and the transaction that would have recorded the attempt
   * writes nothing.
   *
   * BOTH CALLERS MINT INSIDE THEIR TRANSACTION. The start snapshot and the
   * acceptance advance reach this source from inside the store's single
   * boundary, and the host store's write joins the open transaction, so an
   * attempt the state records and the credential record a later submission is
   * checked against are one commit — a rolled-back start leaves neither.
   */
  readonly credentialSource: AttemptCredentialSource;
  readonly budget: OutcomeRuntimeBudget;
  /**
   * THE DISPATCH AND CREDENTIAL-RECOVERY COLLABORATOR: the
   * launch seam, the restart reconciliation, the credential-store reads and the
   * conditional re-issue. It is built from THIS runtime's own seam and
   * identities and holds no fact the runtime does not already own.
   */
  readonly recovery: OutcomeDispatchRecovery;

  constructor(options: OutcomeGraphRuntimeOptions) {
    this.plan = options.plan;
    this.graphId = options.plan.graphId;
    this.planRevision = options.plan.planRevision;
    this.ledger = options.ledger;
    this.dispatch = withDeclaredNodeTools(normalizeOutcomeDispatch(options.dispatch), this.plan);
    this.reissueFence = options.reissueFence;
    this.validators = options.validators;
    this.artifactRoot = options.artifactRoot;
    this.clock = options.clock ?? (() => Date.now());
    this.protocols = options.protocols;
    const mintCredential =
      options.mintCredential ?? RUNTIME_ATTEMPT_CREDENTIAL_SOURCE;
    this.completionPolicies = options.completionPolicies;
    this.credentialIsolation = options.credentialIsolation;
    this.credentialStore = readCredentialIsolationStore(options.credentialIsolation);
    this.credentialSource = (binding) => {
      const credential = mintAttemptCredential(mintCredential, binding);
      const store = this.credentialStore;
      if (store !== undefined) {
        // THE ANSWER IS CHECKED, NOT DROPPED. `remember` is declared to answer
        // `undefined` (see CredentialIsolationStore) and the reader refuses an
        // `async` callable — but a PLAIN function that returns a promise is
        // indistinguishable without calling it, and a JavaScript host satisfies
        // no type at all. The call is therefore the last place the answer is
        // observable: an answer that is not `undefined` means the write was only
        // STARTED, and committing the digest now would name an attempt whose
        // credential the store may never receive — the permanently
        // un-deliverable attempt this source exists to prevent. The mint fails,
        // so the enclosing transaction (state, effect and credential record)
        // writes nothing. The answer is not quoted: this is the component that
        // legitimately holds credentials.
        const answer: unknown = store.remember(
          Object.freeze({
            graphId: binding.graphId,
            nodeId: binding.nodeId,
            attemptId: binding.attemptId,
          }),
          credential,
        );
        if (answer !== undefined) {
          throw new Error(
            "outcome-runtime: the host credential store's remember() answered a " +
              typeof answer +
              " instead of undefined — its write is not synchronous, so the state " +
              "recording the credential's digest would commit before the credential " +
              "exists. Refusing the mint; nothing was written",
          );
        }
      }
      return credential;
    };
    this.hostIdentity = options.hostIdentity;
    this.hostCompletions = options.hostCompletions;
    this.budget = new OutcomeRuntimeBudget(this.plan, this.ledger, this.clock);
    this.recovery = new OutcomeDispatchRecovery({
      graphId: this.graphId,
      planRevision: this.planRevision,
      plan: this.plan,
      ledger: this.ledger,
      dispatch: this.dispatch,
      reissueFence: this.reissueFence,
      credentialStore: this.credentialStore,
      credentialSource: this.credentialSource,
    });
  }

  runtimeContext(): RunMintContext & ReduceContext {
    return {
      graphId: this.graphId,
      planRevision: this.planRevision,
      plan: this.plan,
      budget: this.budget,
      credentialSource: this.credentialSource,
      recovery: this.recovery,
    };
  }

  runMintContext(): RunMintContext {
    return this.runtimeContext();
  }

  reduceContext(): ReduceContext {
    return this.runtimeContext();
  }

  /**
   * The persisted state of this graph, or `undefined` when it never started.
   *
   * Throws an `OutcomeStateError` for a snapshot this build cannot read —
   * a state that cannot be read is never silently replaced by a fresh one.
   */
  state(): OutcomeGraphState | undefined {
    const record = this.ledger.readGraphState(this.graphId);
    if (record === undefined) return undefined;
    return readOutcomeGraphState(record, this.plan);
  }

  /**
   * THE RUN PREFLIGHT — the clock, the execution capability, the host's identity
   * for THIS invocation and the dispatch preconditions — performed in ONE place
   * and in ONE order, and answered as the refusals the operation would return.
   *
   * THE ORDER IS THE RULE, and it is the same for every operation that can
   * dispatch: time is an explicit input, a runtime that cannot execute refuses
   * before the host is asked anything, the identity is read ONCE for the whole
   * operation, and the dispatch preconditions are checked last — each step
   * short-circuiting, so an operation that is refused for one of them never had
   * a later check performed on its behalf.
   *
   * `invocation` is the call's OWN identity when the caller captured it (see
   * `OutcomeGraphRuntime.submit`); it wins over the ambient read for exactly
   * the reason the parameter exists.
   */
  runPreflight(
    now: number | undefined,
    invocation?: HostIdentityReading,
  ): PreflightReading {
    const at = readRuntimeClock(this.clock, now);
    if (typeof at !== "number") return { refusal: at };
    const unavailable = this.executionCapabilityRefusal();
    if (unavailable !== undefined) return { refusal: unavailable };
    // The identity of THIS invocation, read ONCE for the whole operation. A
    // `refused` reading is a host failure (a throwing `current()`, a malformed
    // answer) and refuses the operation: recording the attempts with no binding
    // under a host that declared one would drop the constraint silently.
    //
    // THE CALL'S OWN READING WINS OVER THE AMBIENT ONE. A caller that captured
    // the identity synchronously passes it, so a concurrent call that moved the
    // host's shared holder cannot change what this submission is judged by.
    const hostIdentity = invocation ?? readCurrentHostIdentity(this.hostIdentity);
    if (hostIdentity.kind === "refused") return { refusal: hostIdentity.refusal };
    const dispatchIdentity =
      hostIdentity.kind === "identified" ? hostIdentity.identity : undefined;
    const undispatchable = this.dispatchPreconditionRefusal();
    if (undispatchable !== undefined) return { refusal: undispatchable };
    return { at, hostIdentity, dispatchIdentity };
  }

  /**
   * The graph's state row, or the refusal a ledger that cannot answer is
   * reported as. The read is the first thing every recovery path does — before
   * any state is interpreted and before anything is written — and the row it
   * answers is handed back as it stands, `undefined` included.
   */
  readStateRecord(): StateRecordReading {
    try {
      return { record: this.ledger.readGraphState(this.graphId) };
    } catch (error) {
      return { refusal: ledgerReadRefusal(this.graphId, error) };
    }
  }

  /**
   * The state this PLAN reads out of one row, or the refusal a snapshot this
   * build cannot read is reported as. A state that cannot be read is never
   * silently replaced by a fresh one — see {@link state}.
   */
  readPlanState(record: GraphStateRecord): OutcomeReading<OutcomeGraphState> {
    try {
      return { kind: "ok", value: readOutcomeGraphState(record, this.plan) };
    } catch (error) {
      return { kind: "refused", refusal: stateRefusal(this.graphId, error) };
    }
  }

  /**
   * The graph-wide inventory of effects still awaiting a launch decision, as a
   * READING.
   *
   * The recovery owner's own answer is adapted here, at the runtime's one seam,
   * so every operation that reports the inventory narrows on the declared
   * `kind` instead of probing the value for a field only the refusal declares.
   */
  unsettledEffectsReading(): OutcomeReading<readonly PendingEffectRecord[]> {
    const reading = this.recovery.unsettledEffectReading();
    return isEffectInventory(reading)
      ? { kind: "ok", value: reading }
      : { kind: "refused", refusal: reading };
  }

  /**
   * Read the unsettled-effect inventory AFTER a transaction committed and its
   * dispatches launched. A failure here is an error, never a `refused` result:
   * the run has already advanced, so returning the pre-action refusal shape
   * would claim nothing happened.
   */
  unsettledEffectsAfterCommit(): readonly PendingEffectRecord[] {
    try {
      return this.ledger.pendingEffects(this.graphId);
    } catch (error) {
      throw new Error(
        "outcome-runtime: the run already advanced, but reading its unsettled effects " +
          "failed (" +
          errorText(error) +
          ") — this is a committed-run read failure, not a pre-action refusal",
        { cause: error },
      );
    }
  }

  executionCapabilityRefusal(): OutcomeRuntimeRefusal | undefined {
    return protocolCapabilityRefusal(this.protocols)
      ?? credentialIsolationRefusal(this.credentialIsolation)
      ?? hostIdentityRefusal(this.hostIdentity);
  }

  dispatchPreconditionRefusal(): OutcomeRuntimeRefusal | undefined {
    return this.recovery.dispatchCapabilityRefusal()
      ?? completionCapabilityRefusal(this.plan, this.completionPolicies)
      ?? this.budget.capabilityRefusal();
  }
}
