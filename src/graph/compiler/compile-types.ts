import type { ContractRegistry } from "../contracts/resolve.ts";
import type { AcceptanceCapabilitySet } from "../outcome/validators.ts";
import type { CompletionPolicyRegistry } from "../policy/completion-policy.ts";
import type {
  CompiledPlan,
  CompiledTopologyIssueCode,
  CompiledUnauthorizedCompletion,
  CompiledUnresolvedRequirement,
} from "./plan.ts";

// ── Issues ──────────────────────────────────────────────────────────────────

/**
 * Stable error codes. The later load/refusal slices branch on these strings, so
 * they are part of the contract; message wording is not.
 *
 * The PLAN-LEVEL half of this union is `CompiledTopologyIssueCode`, imported
 * from `plan.ts` rather than restated: the compiler reports the inspector's own
 * codes for a plan-level defect, and the load gate reports the same codes for
 * the same defect, so no rule can acquire two names.
 */
export type CompileErrorCode =
  | CompiledTopologyIssueCode
  | "malformed-declaration"
  | "duplicate-outcome-id"
  | "unknown-input-node"
  | "unknown-input-outcome"
  | "self-referential-input"
  | "duplicate-input"
  | "input-not-upstream"
  | "input-trigger-not-edge"
  | "missing-edge-outcome"
  | "natural-completion-unknown-outcome"
  | "duplicate-natural-completion"
  | "loop-continuation-outside-group"
  | "unresolved-contract"
  | "contract-digest-mismatch"
  | "unsupported-validator"
  | "completion-policy-denied"
  | "unsatisfiable-join";

/**
 * Stable non-blocking warning codes.
 *
 * RETIRED (B9): the one warning was `unused-outcome` — an outcome no edge binds
 * and that is not the natural-completion outcome. That is EXACTLY the case the
 * plan now states positively in `terminalOutcomes`, where an outcome with no
 * outbound edge is a declared EXIT rather than a suspected mistake, so the
 * warning was retired rather than renamed. No warning code is currently
 * defined; the `warnings` list stays in the result so the shape does not churn
 * and a future warning needs no new shape.
 */
export type CompileWarningCode = never;

/** Every code `compileGraph` can report. */
export type CompileCode = CompileErrorCode | CompileWarningCode;

/** Mutable issue accumulator carried through one compilation pass. */
export interface IssueLog {
  readonly errors: CompileIssue[];
  readonly warnings: CompileIssue[];
}

/** One machine-readable compilation issue. */
export interface CompileIssue {
  /** Stable code; see {@link compileGraph} for the rule each one names. */
  readonly code: CompileCode;
  /** Human-readable explanation. Wording is not part of the contract. */
  readonly message: string;
  /**
   * Diagnostic location. Declaration paths use the authoring grammar's spelling
   * (`nodes.<id>.outcomes[i]`, `edges[i]`, `loop_groups.<id>`,
   * `completion_policy`); synthetic locations use `$` (declaration root),
   * `$.name` (graph name), `$.budget` (run-level budget) and `$plan`
   * (post-compile plan topology inspection).
   */
  readonly path: string;
}

/**
 * A validator capability the caller declares this build has installed.
 *
 * A VERSIONED capability satisfies a versioned requirement only at that exact
 * version, and pins an unversioned requirement to it. An UNVERSIONED capability
 * can never complete a resolution: it can only cover an unversioned
 * requirement, and because an executable plan must pin an exact version,
 * covering without a version is `unpinned-validator-version`. Matching is
 * identity, never ordering — the same capability-not-membership rule as the
 * storage-format, execution-protocol and contract registries.
 */
export interface SupportedValidatorV3 {
  /** Validator name. */
  readonly validator: string;
  /** Exact validator version, when the capability is versioned. */
  readonly version?: number;
}

/** Inputs the compiler needs beyond the declaration itself. */
export interface CompileOptions {
  /**
   * The installed contract capability. A node's `contractRef` resolves against
   * it; with no registry supplied, a node that declares a ref fails as
   * `unresolved-contract`.
   */
  readonly contracts?: ContractRegistry;
  /**
   * The installed validator capability.
   *
   * PROVIDED: every acceptance requirement must resolve to an exact installed
   * version, or compilation fails — `unsupported-validator` when no capability
   * has the name, `unpinned-validator-version` when only an unversioned
   * capability has it. An empty array therefore declares "no validators
   * installed" and refuses every requirement.
   *
   * OMITTED: acceptance requirements cannot be resolved, so compilation answers
   * a structurally complete but NON-EXECUTABLE DRAFT (`kind: "draft"`)
   * carrying what is unresolved. It is never silently treated as executable.
   */
  readonly supportedValidators?: readonly SupportedValidatorV3[];
  /**
   * THE CONCRETE half of the host's acceptance capabilities (A22): the schemas
   * this host actually installed and the command mappings a trusted policy
   * actually authorizes.
   *
   * An installed validator IDENTITY is not an installed capability. Resolving
   * only `{ id, version }` let a plan compile `executable` while the schema its
   * outcome declared was not installed, or while no trusted command policy
   * authorized a check for its `(graph, node, outcome)` — the gate then answered
   * a fail-closed `indeterminate` at acceptance, so the plan could never settle
   * and the operator learned it submission by submission instead of at
   * declaration.
   *
   * This is the SAME description the run path holds (built once by
   * `assembleHostCapabilities`), not a second compile-time list that could
   * drift from it.
   *
   * OMITTED: no concrete capability is resolved, and the compile behaves exactly
   * as before (identity resolution only). The shipped tool path always supplies
   * one.
   */
  readonly acceptanceCapabilities?: AcceptanceCapabilitySet;
  /**
   * The HOST-INSTALLED completion-policy capability: the exact policy revisions
   * this process may authorize natural completion against (D6).
   *
   * The compiler never reads a policy file — it resolves a declaration's
   * `completion_policy` REQUEST against this registry, which the host built
   * from content-pinned authorizations (`loadCompletionPolicies`), so a
   * declaration that merely names a policy present in the repository (or in a
   * file a worker wrote) resolves to nothing.
   *
   * OMITTED: no request can be resolved, so every natural mapping compiles to a
   * NON-EXECUTABLE DRAFT naming `completion-policy-unavailable`, never to an
   * executable plan and never to a silent `explicit` downgrade. A declaration
   * with no natural completion is unaffected: nothing needed authorizing.
   */
  readonly completionPolicies?: CompletionPolicyRegistry;
}

/**
 * The compilation result: an executable plan, a non-executable DRAFT, or the
 * errors that prevented a plan (with the warnings that were already known).
 *
 * The two success shapes are DELIBERATELY distinct (B9): `kind` is the
 * discriminator, and only `"executable"` licenses persisting or running the
 * plan. A draft carries `unresolved` — the same frozen list the plan body
 * records — so a caller never has to infer executability from the presence of a
 * version somewhere; it carries `unauthorizedCompletions` beside it (D6) for
 * the natural-completion mappings that could not be authorized, so a caller
 * never has to infer an authorization from the absence of a record either.
 */
export type CompileResult =
  | {
    readonly ok: true;
    readonly kind: "executable";
    readonly plan: CompiledPlan;
    readonly warnings: readonly CompileIssue[];
  }
  | {
    readonly ok: true;
    readonly kind: "draft";
    readonly plan: CompiledPlan;
    readonly unresolved: readonly CompiledUnresolvedRequirement[];
    readonly unauthorizedCompletions: readonly CompiledUnauthorizedCompletion[];
    readonly warnings: readonly CompileIssue[];
  }
  | {
    readonly ok: false;
    readonly errors: readonly CompileIssue[];
    readonly warnings: readonly CompileIssue[];
  };

