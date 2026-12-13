import { isIdentifierString, isPlainRecord } from "../domain/reading.ts";
import {
  decideCompletion,
  describeCompletionPolicy,
  resolveCompletionPolicy,
  type CompletionAuthorizationIssueCode,
  type CompletionPolicySnapshot,
} from "../policy/completion-policy.ts";
import type {
  CompileOptions,
  IssueLog,
} from "./compile-types.ts";
import type {
  CompletionPolicyRequestV3,
  GraphDeclarationV3,
} from "./declaration-v3.ts";
import { issue } from "./compile-support.ts";
import type {
  CompiledCompletionAuthorization,
  CompiledCompletionPolicy,
  CompiledUnauthorizedCompletion,
} from "./plan.ts";

// ── Completion policy reading ───────────────────────────────────────────────

/** What the completion policy of one node declares. */
export type CompletionReading =
  | { readonly kind: "absent" }
  | { readonly kind: "explicit" }
  | { readonly kind: "natural"; readonly outcome: string }
  | { readonly kind: "duplicate-natural" }
  | { readonly kind: "invalid" };

/**
 * Read a node's completion policy.
 *
 * The grammar admits ONE policy object. An array is not one, but it is the only
 * shape in which a second natural claim can reach the compiler (the structural
 * guard checks the container, not the policy), so an array of natural claims is
 * named as `duplicate-natural-completion` and any other malformed container as
 * a plain malformation.
 */
export function readCompletionPolicy(raw: unknown): CompletionReading {
  if (raw === undefined) return { kind: "absent" };
  if (Array.isArray(raw)) {
    let naturalClaims = 0;
    for (const candidate of raw) {
      if (!isPlainRecord(candidate)) return { kind: "invalid" };
      if (candidate.mode === "explicit") continue;
      if (candidate.mode === "natural" && isIdentifierString(candidate.outcome)) {
        naturalClaims += 1;
        continue;
      }
      return { kind: "invalid" };
    }
    return naturalClaims > 1
      ? { kind: "duplicate-natural" }
      : { kind: "invalid" };
  }
  if (!isPlainRecord(raw)) return { kind: "invalid" };
  if (raw.mode === "explicit") return { kind: "explicit" };
  const outcome = raw.outcome;
  if (raw.mode === "natural" && isIdentifierString(outcome)) {
    return { kind: "natural", outcome };
  }
  return { kind: "invalid" };
}

/**
 * Project a valid completion reading into the plan's policy.
 *
 * EVERY member is named, and the last arm consumes `never`: a reading added to
 * the union fails to compile here instead of falling into a swallowing
 * `default` and silently compiling a node with no completion policy.
 */
export function toPlanCompletion(
  reading: CompletionReading,
): CompiledCompletionPolicy | undefined {
  switch (reading.kind) {
    case "explicit":
      return { mode: "explicit" };
    case "natural":
      return { mode: "natural", outcome: reading.outcome };
    case "absent":
    case "invalid":
    case "duplicate-natural":
      // `absent` leaves the policy open; the two malformed readings are
      // already refused by `compileNode` and carry no plan policy.
      return undefined;
    default: {
      const unhandled: never = reading;
      return unhandled;
    }
  }
}

// ── Completion authorization (D6) ───────────────────────────────────────────

/** What the graph-level `completion_policy` REQUEST resolved to, if anything. */
type GraphCompletionPolicyReading =
  /** The declaration requests no policy revision. */
  | { readonly kind: "absent" }
  /** A policy was requested, but this compilation has no installed capability. */
  | { readonly kind: "unavailable" }
  /** The requested policy id is not installed. */
  | { readonly kind: "unknown" }
  /** The id is installed, but not at the requested exact revision. */
  | { readonly kind: "unknown-revision" }
  | {
    readonly kind: "resolved";
    readonly snapshot: CompletionPolicySnapshot;
  };

/**
 * The per-compilation authorization state: the resolved policy reading, the
 * graph's request, and the two accumulators the plan body and its executability
 * marker are built from.
 *
 * The accumulators are MUTABLE during one compilation pass on purpose (the
 * compiler assembles a fresh body per compilation); the values pushed into them
 * are individually frozen, and the plan builder freezes the arrays it puts in
 * the body.
 */
export interface CompletionPolicyContext {
  /** The graph identity the policy rules are matched against. */
  readonly graphId: string;
  /** The revision the declaration requested, when it requested one. */
  readonly request: CompletionPolicyRequestV3 | undefined;
  /** What that request resolved to. */
  readonly reading: GraphCompletionPolicyReading;
  /** Every mapping that WAS authorized, in node compilation (id) order. */
  readonly authorizations: CompiledCompletionAuthorization[];
  /** Every mapping that was NOT authorized, with its stable reason. */
  readonly unauthorized: CompiledUnauthorizedCompletion[];
  /** The exact policy content the authorizations pin, by digest. */
  readonly usedPolicies: Map<string, CompletionPolicySnapshot>;
}

/**
 * Read the graph's completion-policy request and resolve it ONCE against the
 * installed capability.
 *
 * The compiler never reads a policy file and never trusts a document because it
 * exists: the request is an identity, and only the registry the HOST installed
 * can resolve it. Every failure mode short of an explicit denial is carried as a
 * reading (never an error), so a node that asks for natural completion can
 * report it as a draft reason at its own path.
 */
export function createCompletionContext(input: {
  readonly graphId: string;
  readonly declaration: GraphDeclarationV3;
  readonly options: CompileOptions | undefined;
  readonly log: IssueLog;
}): CompletionPolicyContext {
  const { graphId, declaration, options, log } = input;
  const request = readGraphCompletionPolicyRequest(declaration, log);
  let reading: GraphCompletionPolicyReading = { kind: "absent" };
  if (request !== undefined) {
    const registry = options?.completionPolicies;
    if (registry === undefined) {
      reading = { kind: "unavailable" };
    } else {
      const resolved = resolveCompletionPolicy(request, registry);
      switch (resolved.kind) {
        case "resolved":
          reading = { kind: "resolved", snapshot: resolved.snapshot };
          break;
        case "unknown-policy":
          reading = { kind: "unknown" };
          break;
        case "unknown-revision":
          reading = { kind: "unknown-revision" };
          break;
      }
    }
  }
  return {
    graphId,
    request,
    reading,
    authorizations: [],
    unauthorized: [],
    usedPolicies: new Map(),
  };
}

/**
 * Read the root `completion_policy` request, or `undefined` when the field is
 * present and is not one.
 *
 * The typed grammar already requires `{ id, revision }`; this reader is the
 * compiler's own boundary for a raw declaration that reached it through the
 * shallow guard, so a malformed value is `malformed-declaration` at its own
 * path rather than a silently ignored field.
 */
function readGraphCompletionPolicyRequest(
  declaration: GraphDeclarationV3,
  log: IssueLog,
): CompletionPolicyRequestV3 | undefined {
  const raw: unknown = declaration.completion_policy;
  if (raw === undefined) return undefined;
  const path = "completion_policy";
  if (
    !isPlainRecord(raw) ||
    !isIdentifierString(raw.id) ||
    !isIdentifierString(raw.revision)
  ) {
    log.errors.push(
      issue(
        "malformed-declaration",
        "completion_policy is not { id, revision } of non-empty strings — a completion-policy request names an exact policy revision and carries no rules of its own",
        path,
      ),
    );
    return undefined;
  }
  return { id: raw.id, revision: raw.revision };
}

/**
 * Authorize one well-formed natural mapping.
 *
 * Exactly one of three things happens, and each is a distinct outcome:
 * - the mapping is GRANTED: the authorization is recorded and the policy body
 *   it resolved through is pinned for the plan;
 * - the mapping is explicitly DENIED (by a rule, or by a policy whose declared
 *   default is `"deny"`): a compile error, because the policy says no;
 * - the mapping is NOT AUTHORIZED (no request, no installed capability, an
 *   unknown id or revision, or a policy that is silent about it): a DRAFT
 *   reason, because "not granted (yet)" is not "forbidden", and the plan must
 *   never look executable without the authorization.
 */
export function authorizeCompletion(input: {
  readonly nodeId: string;
  readonly outcome: string;
  readonly base: string;
  readonly context: CompletionPolicyContext;
  readonly log: IssueLog;
}): void {
  const { nodeId, outcome, base, context, log } = input;
  const path = `${base}.completion`;
  const unauthorized = (code: CompletionAuthorizationIssueCode): void => {
    context.unauthorized.push(
      Object.freeze({
        nodeId,
        outcome,
        code,
        ...(context.request === undefined
          ? {}
          : {
            request: {
              id: context.request.id,
              revision: context.request.revision,
            },
          }),
      }),
    );
  };
  const reading = context.reading;
  switch (reading.kind) {
    case "absent":
    case "unavailable":
      unauthorized("completion-policy-unavailable");
      return;
    case "unknown":
      unauthorized("completion-policy-unknown");
      return;
    case "unknown-revision":
      unauthorized("completion-policy-unknown-revision");
      return;
    case "resolved":
      break;
  }
  const verdict = decideCompletion(reading.snapshot.body, {
    graphId: context.graphId,
    nodeId,
    outcome,
  });
  switch (verdict.kind) {
    case "allowed":
      context.authorizations.push(
        Object.freeze({ nodeId, outcome, policy: reading.snapshot.ref }),
      );
      context.usedPolicies.set(reading.snapshot.ref.digest, reading.snapshot);
      return;
    case "denied": {
      const policy = reading.snapshot.ref;
      const how =
        verdict.rule === undefined
          ? "its declared default denies every mapping it does not list"
          : `its rule for node ${JSON.stringify(nodeId)} / outcome ${JSON.stringify(outcome)} denies the mapping`;
      log.errors.push(
        issue(
          "completion-policy-denied",
          `natural completion of node ${JSON.stringify(nodeId)} maps to outcome ${JSON.stringify(outcome)}, but completion policy ${describeCompletionPolicy(policy)} (digest ${policy.digest}) explicitly forbids it: ${how}`,
          path,
        ),
      );
      return;
    }
    case "undecided":
      unauthorized("completion-policy-ungranted");
      return;
  }
}
