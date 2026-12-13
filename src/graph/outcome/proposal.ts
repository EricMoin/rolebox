import { compareText, describeValue } from "../domain/reading.ts";
import { readClosedEnvelope } from "./closed-envelope.ts";
import { contractDigest } from "../contracts/contract-definition.ts";

// ── The proposal ────────────────────────────────────────────────────────────

/**
 * The ONLY shape a worker may supply.
 *
 * There is deliberately no graph, attempt, submission or plan-revision field:
 * those are runtime provenance, bound from the authenticated context by the
 * acceptance core, never accepted from the worker. A submission therefore
 * cannot impersonate another execution even if the payload claims to.
 */
export interface OutcomeProposal {
  /** The node whose outcome is claimed. */
  readonly nodeId: string;
  /** The outcome being claimed; it must be declared by that node. */
  readonly outcomeId: string;
  /**
   * The attempt credential the runtime issued to this worker when it was
   * dispatched. OPTIONAL at this boundary because a missing one is a
   * repairable submission refusal (`credential-missing` with
   * `$.credential`), not a shape this module can judge: whether a credential
   * is well-formed for the attempt it claims is the run path's question, and it
   * is answered against the persisted binding, never against the proposal.
   */
  readonly credential?: string;
  /** The outcome's payload, opaque here and checked by the outcome's gates. */
  readonly data?: unknown;
  /**
   * References to the artifacts this submission claims as evidence, in any
   * order. Order carries no meaning: normalization treats the list as a set.
   */
  readonly evidenceRefs?: readonly string[];
}

/**
 * The canonical form of a proposal: fixed key order, `data` present exactly
 * when supplied, `evidenceRefs` always present as a sorted, de-duplicated
 * list. Deeply frozen by {@link normalizeProposal}.
 */
export interface NormalizedOutcomeProposal {
  readonly nodeId: string;
  readonly outcomeId: string;
  /** Present exactly when the proposal carried one. */
  readonly credential?: string;
  readonly data?: unknown;
  readonly evidenceRefs: readonly string[];
}

/**
 * The keys a proposal may carry, as CLOSED LITERALS — the source the widened
 * view below and the completeness assertion under it are derived from.
 *
 * It is kept apart from the view because the reader asks `includes(key)` with a
 * plain string, which a literal tuple would narrow to these members.
 */
const PROPOSAL_KEY_LITERALS = [
  "nodeId",
  "outcomeId",
  "credential",
  "data",
  "evidenceRefs",
] as const satisfies readonly (keyof OutcomeProposal)[];

type AssertNever<T extends never> = T;
type _EveryProposalFieldIsRead = AssertNever<
  Exclude<keyof OutcomeProposal, (typeof PROPOSAL_KEY_LITERALS)[number]>
>;

/** The keys a proposal may carry; anything else is an unknown key. */
const PROPOSAL_KEYS: readonly string[] = PROPOSAL_KEY_LITERALS;

/** One shape violation of a raw proposal value. */
export interface ProposalShapeIssue {
  /** Stable code; the acceptance core reports it as `malformed-proposal`. */
  readonly code: "malformed-proposal";
  /** Location, e.g. `$.evidenceRefs[1]`. */
  readonly path: string;
  /** Human-readable explanation. Wording is not part of the contract. */
  readonly message: string;
}

/** The shape gate's verdict over an untrusted value. */
export type OutcomeProposalReading =
  | { readonly kind: "ok"; readonly proposal: OutcomeProposal }
  | { readonly kind: "malformed"; readonly issues: readonly ProposalShapeIssue[] };

/**
 * Read an untrusted value as an {@link OutcomeProposal}.
 *
 * TOTAL: every rejection is a structured issue, and a property read that
 * throws (an accessor, a hostile Proxy) is contained as one more malformed
 * issue rather than escaping — this is the model-facing boundary, so an
 * exception here would be a bug in the boundary itself.
 *
 * The shape is CLOSED. `nodeId` and `outcomeId` must be non-empty strings,
 * `credential` — when supplied — must be a non-empty string (its VALUE is
 * opaque here; the run path decides whether it names a recorded attempt),
 * `evidenceRefs` must be an array of non-empty strings, and `data` is
 * deliberately unconstrained: representability is the digest's question, not
 * the shape gate's, so a payload JSON cannot carry is refused by
 * `unrepresentable-proposal` with the digest's own diagnostic.
 */
export function readOutcomeProposal(value: unknown): OutcomeProposalReading {
  const reading = readClosedEnvelope<"malformed-proposal", OutcomeProposal>(value, {
    code: "malformed-proposal",
    keys: PROPOSAL_KEYS,
    rootMessage: (raw) =>
      `a proposal is a record of { nodeId, outcomeId, credential?, data?, evidenceRefs? }, received ${describeValue(raw)}`,
    unknownKeyMessage: (key) =>
      `unknown key ${JSON.stringify(key)} — a proposal carries only nodeId, outcomeId, credential, data and evidenceRefs, and an unrecognized field is refused rather than dropped`,
    catchSubject: "proposal",
    read: (envelope) => {
      // Read each field EXACTLY ONCE into a local, so an accessor-backed record
      // cannot answer one value to the check and another to the construction.
      const nodeId = envelope.requiredText(
        "nodeId",
        (raw) => `nodeId is ${describeValue(raw)}, not a non-empty node id`,
      );
      const outcomeId = envelope.requiredText(
        "outcomeId",
        (raw) => `outcomeId is ${describeValue(raw)}, not a non-empty outcome id`,
      );
      const credential = envelope.optionalText(
        "credential",
        (raw) =>
          `credential is ${describeValue(raw)}, not the non-empty attempt credential the runtime issued`,
      );
      const refs = envelope.stringList("evidenceRefs", {
        notArray: (raw) =>
          `evidenceRefs is ${describeValue(raw)}, not an array of references`,
        element: (_index, raw) =>
          `an evidence reference is ${describeValue(raw)}, not a non-empty string`,
      });
      if (envelope.hasIssues) return { ok: false };
      // `data` is read only once the rest of the envelope passed, carried by
      // reference and deliberately unconstrained — representability is the
      // digest's question, not this gate's.
      const data = envelope.readField("data");
      return {
        ok: true,
        value: {
          nodeId,
          outcomeId,
          ...(credential === undefined ? {} : { credential }),
          ...(data === undefined ? {} : { data }),
          ...(refs.present ? { evidenceRefs: refs.values } : {}),
        },
      };
    },
  });
  if (reading.kind === "malformed") {
    return { kind: "malformed", issues: reading.issues };
  }
  return { kind: "ok", proposal: reading.value };
}

// ── Canonical form and digest ───────────────────────────────────────────────

/**
 * Canonicalize a proposal: a fresh envelope with a fixed key order, the
 * `credential` present exactly when the proposal carried one, a frozen DEEP
 * COPY of `data`, and `evidenceRefs` as a sorted, de-duplicated frozen list.
 *
 * THE CALLER'S `data` IS NEVER TOUCHED. Freezing the input tree in place would
 * turn a pure normalization/digest call into a hidden mutation of shared caller
 * state, so the canonical form owns a deep clone instead: representable plain
 * objects and arrays are copied structurally (own descriptors preserved, so a
 * getter or exotic value is still rejected by `contractDigest` rather than
 * silently flattened) and the copy is frozen; non-plain containers are left by
 * reference because `contractDigest` refuses them as unrepresentable.
 *
 * IDEMPOTENT: normalizing the canonical form returns an equal canonical form,
 * so a caller may normalize before or after handing a proposal on.
 * `undefined` data is dropped rather than carried as a key, because
 * `contractDigest` refuses `undefined` and "no payload" is one thing, not two.
 */
export function normalizeProposal(
  proposal: OutcomeProposal,
): NormalizedOutcomeProposal {
  const evidenceRefs =
    proposal.evidenceRefs === undefined
      ? []
      : [...new Set(proposal.evidenceRefs)].sort(compareText);
  const normalized: NormalizedOutcomeProposal = {
    nodeId: proposal.nodeId,
    outcomeId: proposal.outcomeId,
    ...(proposal.credential === undefined
      ? {}
      : { credential: proposal.credential }),
    ...(proposal.data === undefined
      ? {}
      : { data: cloneAndFreezeData(proposal.data, new WeakMap()) }),
    evidenceRefs,
  };
  Object.freeze(evidenceRefs);
  return Object.freeze(normalized);
}

/**
 * Deep-clone a JSON-shaped data tree while freezing the clone. Own property
 * descriptors are preserved (including accessors and array holes) so the
 * representability checks downstream still see exactly what the caller passed;
 * accessor getters are never invoked and shared references are memoized so a
 * diamond keeps its shape instead of expanding.
 */
function cloneAndFreezeData(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value !== "object" || value === null) return value;
  const previous = seen.get(value);
  if (previous !== undefined) return previous;
  if (Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    const clone: unknown[] = new Array(value.length);
    if (prototype !== Array.prototype) Object.setPrototypeOf(clone, prototype);
    seen.set(value, clone);
    copyOwnDescriptors(value, clone, seen, "length");
    return Object.freeze(clone);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const clone: Record<PropertyKey, unknown> = Object.create(prototype);
  seen.set(value, clone);
  copyOwnDescriptors(value, clone, seen);
  return Object.freeze(clone);
}

function copyOwnDescriptors(
  from: object,
  to: object,
  seen: WeakMap<object, unknown>,
  skip?: string,
): void {
  for (const key of Reflect.ownKeys(from)) {
    if (skip !== undefined && key === skip) continue;
    const descriptor = Object.getOwnPropertyDescriptor(from, key);
    if (descriptor === undefined) continue;
    if ("value" in descriptor) {
      Object.defineProperty(to, key, {
        ...descriptor,
        value: cloneAndFreezeData(descriptor.value, seen),
      });
    } else {
      Object.defineProperty(to, key, descriptor);
    }
  }
}

/**
 * The digest of a proposal's canonical form, through the ONE canonical digest
 * the protocol owns ({@link contractDigest}).
 *
 * Two proposals that differ only in property order or in evidence-reference
 * order therefore share a digest, and any content difference yields a
 * different one. Throws exactly where `contractDigest` throws: a payload the
 * canonical form cannot represent is refused BEFORE hashing, so a digest is
 * never taken over a truncated submission.
 */
export function proposalDigest(
  proposal: OutcomeProposal | NormalizedOutcomeProposal,
): string {
  return contractDigest(normalizeProposal(proposal));
}
