import { errorText } from "../../utils/error-text.ts";
import { GraphStoreWriteError, type GraphStoreWriteProblem } from "./errors.ts";
import { GRAPH_STATE_MAX_BYTES } from "../ledger/types.ts";
import { ACCEPTED_DATA_MAX_BYTES, type AcceptedData } from "../domain/accepted.ts";
export { acceptedDataBytes } from "../domain/accepted.ts";

/** Encode one JSON body for its TEXT column, or refuse it by name. */
export function encodeJsonBody(
  value: unknown,
  subject: string,
  problem: GraphStoreWriteProblem,
): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value, (_key: string, entry: unknown) => {
      if (
        entry === undefined ||
        typeof entry === "function" ||
        typeof entry === "symbol" ||
        typeof entry === "bigint"
      ) {
        throw new GraphStoreWriteError(
          problem,
          `acceptance-ledger: ${subject} contains ${entry === undefined ? "an undefined value" : `a ${typeof entry} value`
          }, which JSON cannot represent — nothing from this transaction was committed`,
        );
      }
      if (typeof entry === "number" && !Number.isFinite(entry)) {
        throw new GraphStoreWriteError(
          problem,
          `acceptance-ledger: ${subject} contains ${String(entry)}, which JSON cannot represent — nothing from this transaction was committed`,
        );
      }
      return entry;
    });
  } catch (error) {
    if (error instanceof GraphStoreWriteError) throw error;
    throw new GraphStoreWriteError(
      problem,
      `acceptance-ledger: ${subject} cannot be serialized as JSON (${errorText(error)}) — nothing from this transaction was committed`,
    );
  }
  if (typeof text !== "string") {
    throw new GraphStoreWriteError(
      problem,
      `acceptance-ledger: ${subject} has no JSON text — nothing from this transaction was committed`,
    );
  }
  return text;
}

/** Encode one effect payload for its TEXT column. */
export function encodePayload(payload: unknown, effectId: string): string {
  return encodeJsonBody(
    payload,
    `the payload of effect ${effectId}`,
    "unrepresentable-payload",
  );
}

/**
 * Encode one JSON body and enforce its byte ceiling before the row is written.
 *
 * The byte length of the ENCODED text is what the ceiling limits, so the check
 * measures exactly what would be stored; an oversized body is refused with its
 * actual size and the ceiling, never truncated, and the caller's transaction
 * rolls back with it.
 */
function encodeBoundedJsonBody(input: {
  readonly value: unknown;
  readonly subject: string;
  readonly problem: GraphStoreWriteProblem;
  readonly maxBytes: number;
  readonly oversizedProblem: GraphStoreWriteProblem;
  readonly limitPhrase: string;
}): string {
  const text = encodeJsonBody(input.value, input.subject, input.problem);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > input.maxBytes) {
    throw new GraphStoreWriteError(
      input.oversizedProblem,
      `acceptance-ledger: ${input.subject} is ${bytes} bytes, beyond the ${input.maxBytes}-byte limit ${input.limitPhrase} — nothing from this transaction was committed`,
    );
  }
  return text;
}

/**
 * Encode one graph-state body for its TEXT column, enforcing the size bound.
 *
 * The byte length of the ENCODED text is what `GRAPH_STATE_MAX_BYTES` limits,
 * so the check measures exactly what would be stored; an oversized body is
 * refused before the row is written, and the caller's transaction rolls back
 * with it.
 */
export function encodeStateBody(body: unknown, graphId: string): string {
  return encodeBoundedJsonBody({
    value: body,
    subject: `the state body of graph ${graphId}`,
    problem: "unrepresentable-state",
    maxBytes: GRAPH_STATE_MAX_BYTES,
    oversizedProblem: "oversized-state",
    limitPhrase: "this ledger stores",
  });
}

/**
 * Encode one accepted-data envelope for its TEXT column, enforcing the
 * accepted-data ceiling.
 *
 * The byte length of the ENCODED envelope is what `ACCEPTED_DATA_MAX_BYTES`
 * limits, so the check measures exactly what the row would hold — the
 * `{"kind":"absent"}` / `{"kind":"value","value":…}` wrapper included. An
 * over-limit payload is refused with its actual size and the ceiling, never
 * truncated and never accepted, and the transaction that carried it rolls back.
 */
export function encodeAcceptedData(
  payload: AcceptedData,
  attemptId: string,
): string {
  return encodeBoundedJsonBody({
    value: payload,
    subject: `the accepted data of attempt ${attemptId}`,
    problem: "unrepresentable-record",
    maxBytes: ACCEPTED_DATA_MAX_BYTES,
    oversizedProblem: "oversized-accepted-data",
    limitPhrase: "this store holds",
  });
}
