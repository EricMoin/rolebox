import { createLogger, withLogScope } from "../../log/index.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStore } from "../store/graph-store.ts";
import { loadGraphStoreSync } from "../store/load.ts";
import { describeStoreVerdict } from "../persistence/declared-record.ts";
import {
  decodeStoredDefinition,
  readStoredRunStateOf,
  type StoredDeclaredGraph,
  type StoredRunStateReading,
} from "../persistence/declared-record.ts";
import { readDispatchRequest } from "../outcome/runtime-readings.ts";
import { dispatchEffectIdOf, dispatchEffectKeyOf } from "../outcome/dispatch-effects.ts";
import type { HostAttemptBinding } from "./dispatch-host.ts";
import type { HostCompletionAttempt } from "./completion-bridge.ts";
import type { HostExecutionIdentity, HostExecutionIndex } from "./execution-index.ts";
import type {
  HostExecutionObservation,
  HostExecutionObservationPort,
  OutcomeHostDurability,
} from "./outcome-host-types.ts";

const log = createLogger("graph:host");

export interface HostExecutionReaderOptions {
  readonly storeRoot: string;
  readonly sharedStore: GraphStore | undefined;
  readonly durability: OutcomeHostDurability;
  readonly executions: HostExecutionIndex;
  /** Ask the platform's execution query through the host's dispatch adapter. */
  readonly platformNamedExecution: (
    graphId: string,
    attemptId: string,
  ) => HostExecutionIdentity | undefined;
  /** The platform port the observation cache consults. */
  readonly observeExecution: HostExecutionObservationPort | undefined;
  readonly clock: () => number;
}

/**
 * Read-side collaborator for {@link OutcomeHost}: resolves a confirmed
 * execution binding, reconstructs the durable completion binding, and consults
 * the platform observation port with the store cache.
 *
 * Kept separate from the host facade so execution/observation reads are
 * testable without assembling dispatch, recovery or cancellation.
 */
export class HostExecutionReader {
  constructor(private readonly options: HostExecutionReaderOptions) {}

  /**
   * The execution binding for one attempt: the host's confirmed execution row,
   * or the platform's own answer for the same stable effect id when the row
   * never received the confirmation. Only a `created` row is a host execution;
   * a `pending`/`creating` row alone is never proof about the platform.
   */
  executionBindingOf(attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }): HostExecutionIdentity | undefined {
    const key = dispatchEffectKeyOf(attempt.graphId, attempt.attemptId);
    const row = this.options.executions.read(key);
    if (row !== undefined && row.attemptId === attempt.attemptId) {
      if (row.state === "created") return row.execution;
    }
    return this.options.platformNamedExecution(attempt.graphId, attempt.attemptId);
  }

  /**
   * The binding of one attempt, read from the host's DURABLE record.
   *
   * A memory-mode host keeps its bindings in the bridge's own map — that IS its
   * durable record for the process — so it never reads the workspace file.
   * Every honest missing fact (absent store, no execution row, no dispatch or
   * recorded node) is `undefined`; no binding is guessed. An unreadable store or
   * stored definition THROWS instead of being rounded into "no binding", so the
   * completion bridge can report a lookup failure distinctly from an absent
   * delivery.
   */
  durableBindingOf(attempt: HostCompletionAttempt): HostAttemptBinding | undefined {
    if (this.options.durability === "memory") return undefined;
    let loaded: ReturnType<typeof loadGraphStoreSync>;
    try {
      loaded = loadGraphStoreSync(this.options.storeRoot);
    } catch (error) {
      throw new Error(
        "the workspace store could not be read while resolving a durable completion binding (" +
          errorText(error) +
          ")",
      );
    }
    if (loaded.kind === "absent") return undefined;
    if (loaded.kind !== "valid") {
      throw new Error(
        "the workspace store holding a durable completion binding is unreadable (" +
          describeStoreVerdict(loaded) +
          ")",
      );
    }
    const store = loaded.value;
    try {
      const effectId = dispatchEffectIdOf(attempt.attemptId);
      const row = store.readExecution({
        graphId: attempt.graphId,
        effectId,
        attemptId: attempt.attemptId,
      });
      if (row === undefined || row.attemptId !== attempt.attemptId) return undefined;
      const definition = store.readDefinition(attempt.graphId);
      if (definition === undefined) {
        throw new Error(
          "the stored definition of graph " +
            JSON.stringify(attempt.graphId) +
            " is absent while an execution row names attempt " +
            JSON.stringify(attempt.attemptId),
        );
      }
      const decoded = decodeStoredDefinition(definition);
      if (decoded.kind !== "ok") {
        throw new Error(
          "the stored definition of graph " +
            JSON.stringify(attempt.graphId) +
            " is unreadable (" +
            decoded.issues.map((issue) => issue.code + ": " + issue.message).join("; ") +
            ")",
        );
      }
      const declared = decoded.declared;
      // The node comes from the dispatch record while the effect is
      // outstanding, and from the recorded run state once it is terminal.
      const nodeId =
        dispatchNodeOf(store, declared, effectId, attempt.attemptId) ??
        recordedNodeOf(store, declared, attempt.attemptId);
      if (nodeId === undefined) return undefined;
      return Object.freeze({
        graphId: attempt.graphId,
        nodeId,
        attemptId: attempt.attemptId,
      });
    } finally {
      store.close();
    }
  }

  /**
   * Ask the platform about one CONFIRMED execution, consulting the store cache
   * first. A throwing port or cache failure never fabricates a completion; the
   * authoritative observation is returned even when caching it fails.
   */
  observeExecutionOf(execution: HostExecutionIdentity): HostExecutionObservation {
    const sharedStore = this.options.sharedStore;
    let store: GraphStore | undefined;
    let storeFailure: string | undefined;
    try {
      store = sharedStore ?? GraphStore.openFile(this.options.storeRoot);
    } catch (error) {
      storeFailure = errorText(error);
      log.warn("outcome-host: opening the observation cache failed", {
        executionId: execution.executionId,
        failure: storeFailure,
      });
    }
    let cacheReadFailure: string | undefined;
    try {
      if (store !== undefined) {
        try {
          const recorded = store.readExecutionObservation(execution.executionId);
          if (recorded !== undefined) {
            return recorded.kind === "completed"
              ? { kind: "completed" }
              : { kind: "failed", reason: recorded.reason };
          }
        } catch (error) {
          cacheReadFailure = errorText(error);
          log.warn("outcome-host: reading the cached execution observation failed", {
            executionId: execution.executionId,
            failure: cacheReadFailure,
          });
        }
      }
      let observation: HostExecutionObservation;
      const port = this.options.observeExecution;
      if (port === undefined) {
        const cacheNote =
          cacheReadFailure !== undefined
            ? " (the observation cache read failed: " + cacheReadFailure + ")"
            : storeFailure !== undefined
              ? " (the observation cache could not be opened: " + storeFailure + ")"
              : "";
        observation = {
          kind: "unknown",
          reason: "This host has no execution observation port" + cacheNote,
        };
      } else {
        try {
          observation = port(execution);
        } catch (error) {
          const cacheNote =
            cacheReadFailure !== undefined
              ? "; the observation cache read failed (" + cacheReadFailure + ")"
              : storeFailure !== undefined
                ? "; the observation cache could not be opened (" + storeFailure + ")"
                : "";
          return {
            kind: "unknown",
            reason:
              "The execution observation port failed: " + errorText(error) + cacheNote,
          };
        }
      }
      if (
        store !== undefined &&
        (observation.kind === "completed" || observation.kind === "failed")
      ) {
        try {
          store.rememberExecutionObservation(execution.executionId, {
            kind: observation.kind,
            reason: observation.kind === "failed" ? observation.reason : "",
            observedAt: this.options.clock(),
          });
        } catch (error) {
          // The observation is authoritative; failing to cache it must not
          // degrade it to unknown or strand a finished attempt.
          log.warn("outcome-host: caching the execution observation failed", {
            executionId: execution.executionId,
            failure: errorText(error),
          });
        }
      }
      return observation;
    } finally {
      if (store !== undefined && store !== sharedStore) {
        try {
          store.close();
        } catch (error) {
          log.warn("outcome-host: closing the observation cache failed", {
            executionId: execution.executionId,
            failure: errorText(error),
          });
        }
      }
    }
  }
}

/**
 * The node one dispatch effect names, read through the runtime's own total
 * payload reader. A refused/mismatched payload names no node.
 */
function dispatchNodeOf(
  store: GraphStore,
  declared: StoredDeclaredGraph,
  effectId: string,
  attemptId: string,
): string | undefined {
  for (const effect of store.pendingEffects(declared.graphId)) {
    if (effect.effectId !== effectId) continue;
    const reading = readDispatchRequest(effect.payload, {
      graphId: declared.graphId,
      planRevision: declared.plan.planRevision,
    });
    if (reading.kind !== "ok") return undefined;
    return reading.target.attemptId === attemptId ? reading.target.nodeId : undefined;
  }
  return undefined;
}

/**
 * The node the recorded run state attributes to one attempt, via the state codec.
 *
 * TWO NODES ON ONE ATTEMPT IS NOT A BINDING. The ambiguity is REPORTED as a
 * structured warning naming both node ids rather than resolved by list order;
 * the attempt stays unbound, exactly like an unreadable state, instead of
 * silently picking whichever row came first.
 */
export function recordedNodeOf(
  store: GraphStore,
  declared: StoredDeclaredGraph,
  attemptId: string,
  reading: StoredRunStateReading = readStoredRunStateOf(store, declared),
): string | undefined {
  if (reading.kind === "unstarted") return undefined;
  if (reading.kind === "unreadable") {
    withLogScope({ graphId: declared.graphId, attemptId }, () =>
      log.warn(
        "the recorded run state could not be read, so this attempt has no recorded node and " +
        "stays unbound instead of being settled at a guessed one",
        { reason: reading.reason },
      ),
    );
    return undefined;
  }
  const nodeIds = new Set<string>();
  for (const node of reading.state.nodes) {
    if (node.attemptId === attemptId) nodeIds.add(node.nodeId);
  }
  if (nodeIds.size > 1) {
    withLogScope({ graphId: declared.graphId, attemptId }, () =>
      log.warn(
        "the recorded run state attributes one attempt to more than one node, so this attempt " +
        "has no recorded node and stays unbound instead of being settled at a guessed one",
        { nodes: [...nodeIds] },
      ),
    );
    return undefined;
  }
  return nodeIds.values().next().value;
}

/**
 * The sweep's inventory: every graph id the workspace's store holds an
 * immutable definition for, plus why there is none when the store was refused.
 */
export function declaredGraphInventoryOf(storeRoot: string): {
  readonly graphIds: readonly string[];
  readonly blocked?: string;
} {
  let loaded: ReturnType<typeof loadGraphStoreSync>;
  try {
    loaded = loadGraphStoreSync(storeRoot);
  } catch (error) {
    return Object.freeze({
      graphIds: Object.freeze([]),
      blocked: "the workspace store could not be read (" + errorText(error) + ")",
    });
  }
  if (loaded.kind !== "valid") {
    return Object.freeze({
      graphIds: Object.freeze([]),
      ...(loaded.kind === "absent" ? {} : { blocked: describeStoreVerdict(loaded) }),
    });
  }
  try {
    return Object.freeze({
      graphIds: Object.freeze([...loaded.value.definitionGraphIds()]),
    });
  } catch (error) {
    return Object.freeze({
      graphIds: Object.freeze([]),
      blocked:
        "the workspace's declared graphs could not be listed (" + errorText(error) + ")",
    });
  } finally {
    try {
      loaded.value.close();
    } catch {
      // Closing is best effort; listing already produced its answer/refusal.
    }
  }
}
