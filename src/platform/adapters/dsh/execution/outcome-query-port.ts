/**
 * The dsh outcome delivery's query, observation and last-turn reading ports.
 *
 * Extracted from `outcome-dispatch.ts` with identical semantics: `executionQuery`
 * correlates a dispatch effect with a dsh child by its durable label and
 * answers only from primed listings; `observeExecution` reads terminal
 * observations or the live run window; `derivedOutcomeOf` returns only the
 * readings this process actually took from execution events.
 *
 * @module
 */

import {
  observeDshExecutionEvents,
  readDshLastTurnDeclaration,
} from "./graph-observation.ts";
import type {
  OutcomeExecutionLookup,
  OutcomeExecutionProbe,
  OutcomeExecutionQuery,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type {
  HostDerivedOutcome,
  HostDerivedOutcomePort,
  HostExecutionObservationPort,
} from "../../../../graph/host/outcome-host.ts";
import type { Logger } from "../../../../logger.ts";
import { dispatchIdempotencyKeyOf } from "../../../../graph/outcome/dispatch-effects.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import {
  derivedOutcomeOfReading,
  directChildListing,
  isGraphWorkerChild,
  unknownAnswer,
  type DshLiveRun,
  type DshOutcomeDeliveryOptions,
  type DshRunObservation,
  type DshSubagentChildRow,
  type DshSubagentCatalogLike,
} from "./outcome-dispatch-contracts.ts";

export interface DshOutcomeQueryPortDeps {
  readonly opts: Pick<DshOutcomeDeliveryOptions, "subagents" | "readExecutionEvents">;
  readonly log: Pick<Logger, "warn">;
  readonly isClosed: () => boolean;
  readonly childListings: Map<string, readonly DshSubagentChildRow[]>;
  readonly derivedOutcomes: Map<string, HostDerivedOutcome>;
  readonly terminalRuns: Map<string, DshRunObservation>;
  readonly liveRuns: ReadonlyMap<string, DshLiveRun>;
  readonly maxRetainedExecutions: number;
  readonly maxChildListings: number;
}

export interface DshOutcomeQueryPorts {
  readonly executionQuery: OutcomeExecutionQuery;
  readonly observeExecution: HostExecutionObservationPort;
  readonly derivedOutcomeOf: HostDerivedOutcomePort;
}

/** Build the frozen query/observation/reading ports for one delivery instance. */
export function createOutcomeQueryPorts(
  deps: DshOutcomeQueryPortDeps,
): DshOutcomeQueryPorts {
  const childListing = (): DshSubagentCatalogLike["listChildren"] =>
    directChildListing(deps.opts.subagents);

  const readExecutionObservation = async (executionId: string, label: string): Promise<void> => {
    if (deps.isClosed() || deps.opts.readExecutionEvents === undefined) return;
    deps.terminalRuns.delete(executionId);
    deps.derivedOutcomes.delete(executionId);
    try {
      const events = await deps.opts.readExecutionEvents(executionId);
      if (deps.isClosed() || events === undefined) return;
      const observation = observeDshExecutionEvents(events, label);
      const reading = observation.kind === "completed"
        ? derivedOutcomeOfReading(readDshLastTurnDeclaration(events, label))
        : undefined;
      if (observation.kind === "completed") setBoundedMap(deps.terminalRuns, executionId, { stopReason: "completed" }, deps.maxRetainedExecutions);
      if (observation.kind === "failed") setBoundedMap(deps.terminalRuns, executionId, { failure: observation.reason }, deps.maxRetainedExecutions);
      if (reading !== undefined) setBoundedMap(deps.derivedOutcomes, executionId, reading, deps.maxRetainedExecutions);
    } catch (error) {
      deps.log.warn("dsh outcome dispatch: execution events unreadable", { executionId, error: errorText(error) });
    }
  };

  /**
   * THE PLATFORM EXECUTION QUERY PORT.
   *
   * `prime` reads confirmed child executions directly and lists parents only
   * for dispatches without a confirmed binding, so the answers are
   * ready before the run path asks. `lookup` then correlates a probe with a
   * child by the DURABLE LABEL the create carried
   * ({@link dispatchIdempotencyKeyOf}), which is the one string both sides
   * derive from the stable effect identity.
   *
   * WHAT IT ANSWERS, AND WHAT IT REFUSES TO. A child carrying that label IS the
   * execution: `created`, naming the child session id, which the dsh contract
   * makes equal to the subagent run id the delivery would have confirmed. Two
   * children with the label are AMBIGUOUS, and no child means `unknown` — never
   * `absent`. dsh's listing is live-preferred (without session persistence a
   * child that finished while no process was listening is not listed), so a
   * missing child cannot prove the execution never existed, and only a proof may
   * release a create right.
   */
  const executionQuery: OutcomeExecutionQuery = Object.freeze({
    lookup: (probe: OutcomeExecutionProbe): OutcomeExecutionLookup => {
      const listing = childListing();
      if (listing === undefined) {
        return unknownAnswer(
          "this dsh build exposes neither ctx.subagents.listChildren nor listDescendants, so a subagent run cannot " +
          "be correlated with the dispatch effect that created it",
        );
      }
      const parentSessionId = probe.invocation?.sessionId;
      if (parentSessionId === undefined || parentSessionId.length === 0) {
        return unknownAnswer(
          "the graph's declaring invocation is not recorded (or names no session), so there " +
          "is no parent whose children could be listed for effect " +
          JSON.stringify(probe.effect.effectId),
        );
      }
      const children = deps.childListings.get(parentSessionId);
      if (children === undefined) {
        return unknownAnswer(
          "no child listing has been read for the declaring invocation in this process — the " +
          "platform query port is primed by the host's own recovery window before the run " +
          "path asks, and an unprimed question is never answered on a guess",
        );
      }
      const label = dispatchIdempotencyKeyOf(probe.effect);
      const matches = children.filter(
        (child) => isGraphWorkerChild(child) && child.label === label,
      );
      if (matches.length === 1) {
        const child = matches[0];
        if (child !== undefined) {
          return Object.freeze({
            kind: "created" as const,
            execution: Object.freeze({ executionId: child.id }),
          });
        }
      }
      if (matches.length > 1) {
        return unknownAnswer(
          "more than one child of session " +
          JSON.stringify(parentSessionId) +
          " carries the stable label " +
          JSON.stringify(label) +
          " — an ambiguous correlation cannot say which execution belongs to effect " +
          JSON.stringify(probe.effect.effectId),
        );
      }
      return unknownAnswer(
        "no listed child of session " +
        JSON.stringify(parentSessionId) +
        " carries the stable label " +
        JSON.stringify(label) +
        " — dsh's listing is live-preferred (a child that finished while no process was " +
        "listening, or one in a profile without session persistence, is not listed), so " +
        "this is NOT a proof that no execution exists and the effect stays blocked",
      );
    },
    prime: async (probes: readonly OutcomeExecutionProbe[]): Promise<void> => {
      if (deps.isClosed()) return;
      const parents = new Set<string>();
      for (const probe of probes) {
        if (deps.isClosed()) return;
        if (probe.execution !== undefined) {
          await readExecutionObservation(probe.execution.executionId, dispatchIdempotencyKeyOf(probe.effect));
          continue;
        }
        const parentSessionId = probe.invocation?.sessionId;
        if (parentSessionId !== undefined && parentSessionId.length > 0) {
          parents.add(parentSessionId);
        }
      }
      const listing = childListing();
      if (listing === undefined) return;
      for (const parentSessionId of parents) {
        if (deps.isClosed()) return;
        try {
          const children = await listing.call(deps.opts.subagents, parentSessionId);
          if (deps.isClosed()) return;
          setBoundedMap(deps.childListings, parentSessionId, Object.freeze([...children]), deps.maxChildListings);
          const labels = new Set(probes
            .filter(probe => probe.execution === undefined && probe.invocation?.sessionId === parentSessionId)
            .map(probe => dispatchIdempotencyKeyOf(probe.effect)));
          for (const child of children) {
            if (!isGraphWorkerChild(child) || !child.label || !labels.has(child.label)) continue;
            await readExecutionObservation(child.id, child.label);
          }
        } catch (error) {
          // An unreadable listing is NOT an empty one: the parent's reading is
          // dropped, so its probes answer unknown and stay blocked.
          deps.childListings.delete(parentSessionId);
          deps.log.warn("dsh outcome dispatch: child listing failed", {
            parentSessionId,
            error: errorText(error),
          });
        }
      }
    },
  });

  /** Terminal reads come from execution events or local run results; missing evidence stays unknown. */
  const observeExecution: HostExecutionObservationPort = (execution) => {
    const observed = deps.terminalRuns.get(execution.executionId);
    if (observed !== undefined) {
      return observed.stopReason === "completed" ? { kind: "completed" } : {
        kind: "failed", reason: observed.failure ?? "dsh execution ended: " + observed.stopReason,
      };
    }
    if (deps.liveRuns.has(execution.executionId)) return { kind: "running" };
    return { kind: "unknown", reason: "The dsh runtime has no durable outcome read for this execution" };
  };

  /**
   * THE PLATFORM'S LAST-TURN READING PORT.
   *
   * The host's second question about a finished execution: what did the
   * WORKER'S OWN LAST TURN declare? This adapter answers from the readings it
   * has actually taken (`derivedOutcomes`) — the same events it read to
   * observe the end, run through the pure `readDshLastTurnDeclaration` reader —
   * and it answers `unavailable` when it has taken none for that execution in
   * this process. It NEVER fabricates a reading: no events, no declaration,
   * and no default outcome id exists here.
   *
   * The answer is a reading, not a settlement: the host hands a `declared` one
   * to the runtime, which authenticates it against the host's own confirmed
   * execution and lets the PLAN decide whether that outcome exists and passes
   * its declared gates.
   */
  const derivedOutcomeOf: HostDerivedOutcomePort = (execution) =>
    deps.derivedOutcomes.get(execution.executionId) ?? {
      kind: "unavailable",
      reason:
        "no last-turn reading has been taken for this execution in this process",
    };

  return Object.freeze({ executionQuery, observeExecution, derivedOutcomeOf });
}
