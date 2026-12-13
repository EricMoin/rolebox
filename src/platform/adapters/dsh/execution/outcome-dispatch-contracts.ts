/**
 * Structural contracts and pure reading helpers for the dsh outcome delivery.
 *
 * Extracted from `outcome-dispatch.ts`; every exported name is re-exported by
 * the delivery module so existing importers keep a single import path. The
 * catalog shapes stay structural against `docs/dsh-plugin-contract.md` §4.3.
 *
 * @module
 */

import type { OutcomeDispatchEffectKey, OutcomeDispatchRequest, OutcomeExecutionLookup } from "../../../../graph/outcome/dispatch-effects.ts";
import type { DshSubagentDispatchRuntime, DshSpawnRequestComposer, DshSubagentResult } from "./dispatch.ts";
import type { DshSubagentRun } from "../roles/agent-registrar.ts";
import type { HostExecutionIdentity } from "../../../../graph/host/execution-index.ts";
import type { HostDerivedOutcome } from "../../../../graph/host/outcome-host.ts";
import type { DeliveredInputView } from "../../../../graph/host/input-view.ts";
import type { DshSessionEventLike } from "../session/session.ts";
import type { DshTurnDeclarationReading } from "./graph-observation.ts";
import { errorText } from "../../../../utils/error-text.ts";

export const DEFAULT_MAX_RETAINED_EXECUTIONS = 500;
export const DEFAULT_MAX_CHILD_LISTINGS = 200;

/**
 * The default confirmation bound for a cancellation: two seconds is long
 * enough for an in-process abort to settle a run and short enough that a
 * control command never appears to hang on a platform that cannot confirm.
 */
export const DEFAULT_CANCEL_CONFIRM_TIMEOUT_MS = 2_000;

/** Direct-child catalog fields used to correlate graph workers. */
export interface DshSubagentChildRow {
  readonly kind?: string;
  readonly id: string;
  readonly label?: string;
  readonly activity?: string;
  readonly mode?: string;
}

/** Current descendant catalog fields needed to select the declaring parent's children. */
export interface DshSubagentDescendantRow extends DshSubagentChildRow {
  readonly kind: "child" | "diagnostic";
  readonly parentId: string;
  readonly depth: number;
}

export function isGraphWorkerChild(child: DshSubagentChildRow): boolean {
  // `startActivation` publishes local workers as continuable children.
  return child.mode === "one-shot" || child.mode === "continuable" ||
    (child.mode === undefined && child.kind === "child");
}

/**
 * The listing half of the dsh subagent service (legacy `listChildren` or
 * current `listDescendants`). Declared here as an OPTIONAL extension rather than on the
 * shared dispatch surface because it is the query port's need alone: a runtime
 * double for the delivery path does not have to provide it, and a runtime
 * without it answers `unknown` instead of correlating.
 */
export interface DshSubagentCatalogLike {
  listChildren?(
    parentSessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly DshSubagentChildRow[]>;
  listDescendants?(
    rootSessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly DshSubagentDescendantRow[]>;
  /**
   * Interrupt one CHILD SESSION — the addressable cancellation surface of the
   * dsh subagent runtime (contract §4.3:
   * `interrupt(targetSessionId, authority): void`).
   *
   * OPTIONAL, like the listing above, because it belongs to the cancel port's
   * needs alone. THE RETURN TYPE IS THE POINT: `void`. An interrupt says "the
   * request was issued" and nothing about the run ending, so a caller can never
   * read a confirmation out of it. Rolebox passes the live declaring ancestor
   * as `{ kind: "ancestor", agent: liveParentAgent }`; the argument stays typed
   * `unknown` structurally because the contract extract does not publish a
   * shape for it. A missing live parent yields `unsupported`; a runtime that
   * validates the authority and rejects it also surfaces as `unsupported`
   * rather than as a cancellation.
   */
  interrupt?(targetSessionId: string, authority: unknown): void;
}

/** The dsh subagent surface the outcome dispatch adapter consumes. */
export type DshOutcomeSubagentRuntime = DshSubagentDispatchRuntime &
  DshSubagentCatalogLike;

/** What the platform observed about one attempt. */
export type DshOutcomeSettlement =
  | { readonly kind: "completed"; readonly request: OutcomeDispatchRequest }
  | {
    readonly kind: "failed";
    readonly request: OutcomeDispatchRequest;
    readonly reason: string;
  };

export interface DshOutcomeDeliveryOptions {
  /** Cap on retained terminal/derived executions (default 500). */
  readonly maxRetainedExecutions?: number;
  /** Cap on cached child-session listings (default 200). */
  readonly maxChildListings?: number;
  readonly readExecutionEvents?: (id: string) => Promise<readonly DshSessionEventLike[] | undefined>;
  /**
   * Build execution guidance for the dispatch message, without role content.
   * The dsh entry registers the role separately in the child's system section.
   * A host that omits this starts with the bare attempt-delivery prompt.
   */
  readonly workerExecutionPrompt?: (
    request: OutcomeDispatchRequest,
    inputView: DeliveredInputView | undefined,
  ) => string | undefined;
  /**
   * Optional call-site spawn composer ({@link DshSpawnRequestComposer}) — the
   * dsh entry wires it to `DshAgentRegistrar.composeSpawnRequest` so a graph
   * worker still receives its role's model override. `workerExecutionPrompt`
   * suppresses the role prepend and parent session context in this message.
   */
  readonly composeRequest?: DshSpawnRequestComposer;
  readonly startWorker?: (label: string, start: () => Promise<DshSubagentRun>, request: OutcomeDispatchRequest) => Promise<DshSubagentRun>;
  readonly subscribeExecutionEvents?: (id: string, listener: (events: readonly DshSessionEventLike[]) => void) => (() => void);
  /** `ctx.subagents` — the dsh subagent runtime. */
  readonly subagents: DshOutcomeSubagentRuntime;
  /**
   * Resolve the live parent `Agent` for the graph's invoking session, exactly
   * as the loop dispatch adapter does (probe `ctx.agents`).
   */
  readonly parentResolver?: (sessionId: string) => unknown;
  /** Reports one attempt's terminal observation (completion or failure). */
  readonly onSettled: (settlement: DshOutcomeSettlement) => void;
  /**
   * Reports a start that failed asynchronously, with the stable effect key so
   * the host can release the claim it took before delivery.
   */
  readonly onStartFailed: (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    reason: string,
  ) => void;
  /**
   * Reports the dsh subagent run the platform actually created, as soon as its
   * id is known. This is the host fact that turns the execution registry's
   * `creating` row into `created`; a host that omits it leaves the effect
   * `unknown` after a restart — reported as unsettled, never re-dispatched.
   */
  readonly onStarted?: (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ) => void;
  /**
   * How long a cancellation may wait for the platform's OWN confirmation — the
   * run's `result` promise reporting `stopReason === "aborted"` — before the
   * port answers `requested` instead. Defaults to
   * {@link DEFAULT_CANCEL_CONFIRM_TIMEOUT_MS}. The bound exists because "the
   * dispose call returned" is not "the run ended": a run that outlives the bound
   * stays VISIBLE and unsettled, and the next host window asks again.
   */
  readonly cancelConfirmTimeoutMs?: number;
  /** Optional logger name override. */
  readonly loggerName?: string;
}

/** What one dsh run's own result promise reported — the abort confirmation. */
export interface DshRunObservation {
  /** The run's stop reason, when its result promise resolved. */
  readonly stopReason?: DshSubagentResult["stopReason"];
  /** Why the result promise rejected, when it did. */
  readonly failure?: string;
}

/**
 * ONE RUN THIS PROCESS STARTED, kept for the cancel port.
 *
 * A dsh run is addressable only through the handle `start()` returned, so a
 * cancellation is possible exactly while this process holds that handle. The
 * observation is the SAME result promise the delivery already awaits: its
 * `stopReason` is the platform's confirmation that the run ended, and nothing
 * else in this adapter's reach says so.
 */
export interface DshLiveRun {
  readonly controller: AbortController;
  readonly run: DshSubagentRun;
  readonly observed: Promise<DshRunObservation>;
}

/** Direct-child listing helper over either host catalog shape. */
export function directChildListing(
  subagents: DshOutcomeSubagentRuntime,
): DshSubagentCatalogLike["listChildren"] {
  if (subagents.listChildren !== undefined) return subagents.listChildren.bind(subagents);
  const listDescendants = subagents.listDescendants;
  if (listDescendants === undefined) return undefined;
  return async (parentSessionId, signal) =>
    (await listDescendants.call(subagents, parentSessionId, signal)).filter(
      row => row.kind === "child" && row.parentId === parentSessionId && row.depth === 1,
    );
}

/** One `unknown` execution answer, with the platform's own reason. */
export function unknownAnswer(reason: string): OutcomeExecutionLookup {
  return Object.freeze({ kind: "unknown" as const, reason });
}

/**
 * One total last-turn reading, projected onto the HOST's own port vocabulary.
 *
 * The mapping is total and LOSSLESS in both directions: a `declared` reading
 * carries the outcome id, the payload and the evidence references the WORKER
 * named — this adapter neither chooses nor completes any of them — and every
 * negative reading (`absent`, `ambiguous`, `malformed`) carries the reader's own
 * reason, so the host reports what happened instead of settling. Nothing here
 * can invent a reading: the input is the pure reader's closed answer.
 */
export function derivedOutcomeOfReading(reading: DshTurnDeclarationReading): HostDerivedOutcome {
  if (reading.kind !== "declared") return Object.freeze(reading);
  const declaration = reading.declaration;
  return Object.freeze({
    kind: "declared" as const,
    outcomeId: declaration.outcomeId,
    ...(declaration.data === undefined ? {} : { data: declaration.data }),
    ...(declaration.evidenceRefs === undefined
      ? {}
      : { evidenceRefs: declaration.evidenceRefs }),
    derivation: Object.freeze({
      eventIndex: declaration.derivation.eventIndex,
      turnIndex: declaration.derivation.turnIndex,
    }),
  });
}

/** Observe one run's `result` promise into the frozen cancel-confirmation shape. */
export function observeRunOutcome(run: DshSubagentRun): Promise<DshRunObservation> {
  return Promise.resolve(run.result).then(
    (result: DshSubagentResult) =>
      Object.freeze({ stopReason: result.stopReason }),
    (err: unknown) => Object.freeze({ failure: errorText(err) }),
  );
}

/** Map one observed run result onto the host's settlement callback shape. */
export function settlementFromOutcome(
  outcome: DshRunObservation,
  request: OutcomeDispatchRequest,
): DshOutcomeSettlement {
  if (outcome.stopReason === "completed") {
    return { kind: "completed", request };
  }
  return {
    kind: "failed",
    request,
    reason:
      outcome.failure === undefined
        ? "the dsh subagent run ended with stopReason " +
        JSON.stringify(outcome.stopReason)
        : "the subagent run result rejected: " + outcome.failure,
  };
}
