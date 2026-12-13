import { errorText } from "../../utils/error-text.ts";
import { containsNul } from "../domain/reading.ts";
import {
  isContractRef,
  type ContractContentSnapshot,
  type ContractRef,
} from "../contracts/contract-definition.ts";
import { resolveContractRef } from "../contracts/resolve.ts";
import type { CompileOptions, IssueLog } from "./compile-types.ts";
import type { NodeDeclarationV3 } from "./declaration-v3.ts";
import { describeRef, issue, nodePath } from "./compile-support.ts";

/** The contract-registry and issue surface one node binding reads/writes. */
export interface ContractBindingContext {
  readonly options: CompileOptions | undefined;
  readonly log: IssueLog;
  readonly snapshots: Map<string, ContractContentSnapshot>;
  readonly identities: Map<string, Map<string, string>>;
}

/**
 * Resolve a node's `contractRef` through B4's resolver and record what the plan
 * pins, returning the binding the node carries.
 *
 * The compiler never looks a contract up itself and never re-hashes a body: it
 * asks `resolveContractRef` and maps its four-way verdict onto the two compile
 * codes. A node with no ref is legal in this slice and simply has no binding.
 *
 * A resolved contract is recorded in TWO places, and they are not the same
 * thing (B8):
 * - `snapshots[digest]` is CONTENT. Two identities whose bodies are
 *   byte-identical hash to the same digest and therefore share one entry: the
 *   first write wins and an existing entry is never replaced, so the plan
 *   cannot hold two different bodies under one content address.
 * - `identities[id][revision]` is IDENTITY. Every resolved identity gets its
 *   own entry, and an entry is never overwritten either: `resolveContractRef`
 *   only answers `resolved` when the registry body hashes to the ref's digest,
 *   and a registry admits at most one snapshot per `(id, revision)`, so one
 *   identity cannot be bound to two different digests by this compiler. A
 *   contradiction is reported as `contract-digest-mismatch` rather than
 *   silently rebinding the identity.
 */
export function bindContract(
  node: NodeDeclarationV3,
  context: ContractBindingContext,
): ContractRef | undefined {
  const { options, log, snapshots, identities } = context;
  const raw: unknown = node.contractRef;
  if (raw === undefined) return undefined;
  const path = `${nodePath(node.id)}.contractRef`;
  if (!isContractRef(raw)) {
    log.errors.push(
      issue(
        "malformed-declaration",
        `contractRef at ${path} is not { id, revision, digest } with non-empty strings`,
        path,
      ),
    );
    return undefined;
  }
  if (containsNul(raw.id) || containsNul(raw.revision) || containsNul(raw.digest)) {
    log.errors.push(
      issue(
        "malformed-declaration",
        `contractRef at ${path} must not contain a NUL (\\u0000) character — contract identities are compared as exact strings`,
        path,
      ),
    );
    return undefined;
  }
  const registry = options?.contracts;
  if (registry === undefined) {
    log.errors.push(
      issue(
        "unresolved-contract",
        `contract ${describeRef(raw)} cannot be resolved: no contract registry was supplied`,
        path,
      ),
    );
    return undefined;
  }

  let resolution;
  try {
    resolution = resolveContractRef(raw, registry);
  } catch (error) {
    log.errors.push(
      issue(
        "unresolved-contract",
        `contract ${describeRef(raw)} could not be resolved: ${errorText(error)}`,
        path,
      ),
    );
    return undefined;
  }

  switch (resolution.kind) {
    case "resolved": {
      // CONTENT: deduplicated by digest, first write wins. The body comes from
      // the registry's proven snapshot — never a re-derived copy.
      if (!snapshots.has(raw.digest)) {
        snapshots.set(raw.digest, { body: resolution.snapshot.body });
      }
      // IDENTITY: one entry per exact (id, revision); never overwriting.
      const revisions = identities.get(raw.id) ?? new Map<string, string>();
      const known = revisions.get(raw.revision);
      if (known !== undefined && known !== raw.digest) {
        log.errors.push(
          issue(
            "contract-digest-mismatch",
            `contract ${describeRef(raw)} would rebind identity to content digest ${raw.digest} from ${known} — one exact (id, revision) identity has exactly one content digest`,
            path,
          ),
        );
        return undefined;
      }
      revisions.set(raw.revision, raw.digest);
      identities.set(raw.id, revisions);
      return { id: raw.id, revision: raw.revision, digest: raw.digest };
    }
    case "unknown-contract":
      log.errors.push(
        issue(
          "unresolved-contract",
          `contract ${describeRef(raw)} is not installed: no contract with id ${JSON.stringify(resolution.id)}`,
          path,
        ),
      );
      return undefined;
    case "unknown-revision":
      log.errors.push(
        issue(
          "unresolved-contract",
          `contract ${describeRef(raw)} is not installed: id ${JSON.stringify(raw.id)} has no revision ${JSON.stringify(raw.revision)} — a revision is an exact identifier, never a range`,
          path,
        ),
      );
      return undefined;
    case "digest-mismatch":
      log.errors.push(
        issue(
          "contract-digest-mismatch",
          `contract ${JSON.stringify(raw.id)}@${JSON.stringify(raw.revision)} declares digest ${raw.digest} but the registered body hashes to ${resolution.actual}`,
          path,
        ),
      );
      return undefined;
  }
}
