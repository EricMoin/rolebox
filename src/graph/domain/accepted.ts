// ── Accepted results: the dependency-leaf vocabulary ─────────────────────────

/**
 * One artifact revision an acceptance RETAINED, named by its content.
 *
 * The validator primitive's `ArtifactEvidence`, the ledger port's
 * `RetainedArtifactRef` and the store's deposit-side `RetainedArtifact` are all
 * aliases of this type, so a field added here reaches every writer, reader and
 * deposit path at once.
 */
export interface AcceptedArtifact {
  readonly ref: string;
  readonly artifactId: string;
  readonly digest: string;
  readonly size: number;
}

/** One value that round-trips through JSON without loss. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Whether an accepted result carried DATA, and what it carried.
 *
 * A submission with no `data` is `absent`; JSON `null`, `{}` or `""` is a
 * `value`. The distinction is explicit since v7 of the store format.
 */
export type AcceptedData =
  | { readonly kind: "absent" }
  | { readonly kind: "value"; readonly value: JsonValue };

/** The accepted business payload of one settled attempt. */
export interface AcceptedResult {
  readonly graphId: string;
  readonly attemptId: string;
  readonly planRevision: string;
  readonly payload: AcceptedData;
  readonly artifacts?: readonly AcceptedArtifact[];
}

/** The accepted result as one durable row, plus its acceptance time. */
export type AcceptedResultRecord = AcceptedResult & {
  readonly acceptedAt: number;
};

/**
 * The largest accepted-data body this store keeps, in UTF-8 bytes.
 *
 * It bounds the ENCODED {@link AcceptedData} envelope. An over-limit payload is
 * refused by name, never truncated.
 */
export const ACCEPTED_DATA_MAX_BYTES = 262_144;

/**
 * The stored size of one accepted-data envelope, in UTF-8 bytes, by the same
 * encoding the row uses (`undefined` when JSON cannot represent it).
 */
export function acceptedDataBytes(payload: AcceptedData): number | undefined {
  try {
    return Buffer.byteLength(JSON.stringify(payload), "utf8");
  } catch {
    return undefined;
  }
}
