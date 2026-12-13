import {
  COMMAND_EXIT_VALIDATOR_ID,
  PRINCIPAL_APPROVAL_VALIDATOR_ID,
  SCHEMA_VALIDATOR_ID,
} from "../policy/acceptance-primitives.ts";
import {
  substantiatesCommandMapping,
  substantiatesSchema,
  type AcceptanceCapabilitySet,
} from "../outcome/validators.ts";
import { ignoreDeclarationFieldIssue, readV3AcceptanceRequirementField } from "./declaration-fields.ts";
import type { AcceptanceRequirementV3 } from "./declaration-v3.ts";
import type {
  CompileOptions,
  IssueLog,
  SupportedValidatorV3,
} from "./compile-types.ts";
import type {
  CompiledOutcomeData,
  CompiledUnresolvedRequirement,
} from "./plan.ts";
import { readValidatorVersion } from "./plan.ts";
import { describeValidator, issue } from "./compile-support.ts";

/** Everything one outcome's acceptance array is resolved against. */
export interface AcceptanceReadInput {
  readonly raw: unknown;
  readonly outcomePath: string;
  readonly graphId: string;
  readonly nodeId: string;
  readonly outcomeId: string;
  readonly data: CompiledOutcomeData | undefined;
  readonly options: CompileOptions | undefined;
  readonly log: IssueLog;
  readonly unresolved: CompiledUnresolvedRequirement[];
}

/**
 * WHY A PINNED VALIDATOR IDENTITY CAN STILL BE UNEXECUTABLE (A22).
 *
 * An installed identity is not an installed CAPABILITY. The schema primitive
 * resolves the plan's declared data contract against the schemas this host
 * actually registered, and the command primitive resolves the exact
 * `(graph, node, outcome)` mapping against the commands a trusted policy
 * authorized. Both answer a fail-closed `indeterminate` at acceptance, which is
 * correct but arrives TOO LATE: before this check a plan whose gates could never
 * pass still compiled `executable` and was refused submission by submission.
 *
 * Resolving the concrete identity here, from the SAME host capability
 * description the run path resolves against, turns that into a non-executable
 * draft — and a draft is refused at declaration, before dispatch.
 */
function missingConcreteCapability(
  where: {
    readonly validator: string;
    readonly graphId: string;
    readonly nodeId: string;
    readonly outcomeId: string;
    readonly data: CompiledOutcomeData | undefined;
  },
  capabilities: AcceptanceCapabilitySet | undefined,
): string | undefined {
  if (capabilities === undefined) return undefined;
  if (where.validator === PRINCIPAL_APPROVAL_VALIDATOR_ID && !capabilities.approvalMappings?.some(
    (mapping) => mapping.graphId === where.graphId && mapping.nodeId === where.nodeId,
  )) return "no installed approval policy authorizes approvers for this graph and node";
  if (where.validator === SCHEMA_VALIDATOR_ID) {
    if (where.data === undefined) {
      return "the outcome declares no data contract, so a schema requirement has nothing to check — an undeclared contract is not a passing one";
    }
    if (!substantiatesSchema(capabilities, where.data)) {
      return (
        "schema " +
        JSON.stringify(where.data.schema) +
        (where.data.version === undefined
          ? " is declared without an exact version"
          : "@" + String(where.data.version)) +
        " is not installed in this host"
      );
    }
    return undefined;
  }
  if (where.validator === COMMAND_EXIT_VALIDATOR_ID) {
    if (
      !substantiatesCommandMapping(capabilities, {
        graphId: where.graphId,
        nodeId: where.nodeId,
        outcome: where.outcomeId,
      })
    ) {
      return (
        "no trusted command policy authorizes a check for (" +
        where.graphId +
        ", " +
        where.nodeId +
        ", " +
        where.outcomeId +
        ")"
      );
    }
    return undefined;
  }
  return undefined;
}

/**
 * Read an outcome's acceptance requirements, preserving their declared order
 * (they are an ordered gate sequence), and RESOLVE each one against the
 * installed capability set.
 *
 * With a capability set, a requirement that does not resolve to an exact
 * installed version is an error and the plan is not produced. With NO capability
 * set, every requirement is recorded as unresolved: the compilation still
 * answers, as a non-executable draft that records what it could not check
 * rather than one that pretends the gates are satisfied.
 */
export function readAcceptance(input: AcceptanceReadInput): AcceptanceRequirementV3[] {
  const {
    raw,
    outcomePath,
    graphId,
    nodeId,
    outcomeId,
    data,
    options,
    log,
    unresolved,
  } = input;
  if (raw === undefined) return [];
  const base = `${outcomePath}.acceptance`;
  if (!Array.isArray(raw)) {
    log.errors.push(
      issue(
        "malformed-declaration",
        `acceptance at ${base} is not an array of { validator, version? }`,
        base,
      ),
    );
    return [];
  }
  const acceptance: AcceptanceRequirementV3[] = [];
  for (let index = 0; index < raw.length; index++) {
    const path = `${base}[${index}]`;
    const requirement = readAcceptanceRequirement(raw[index]);
    if (requirement === null) {
      log.errors.push(
        issue(
          "malformed-declaration",
          `acceptance requirement at ${path} is not { validator, version? } with a non-empty validator and a positive safe integer version`,
          path,
        ),
      );
      continue;
    }
    const supported = options?.supportedValidators;
    if (supported === undefined) {
      unresolved.push({
        nodeId,
        outcomeId,
        validator: requirement.validator,
        ...(requirement.version === undefined
          ? {}
          : { version: requirement.version }),
      });
      acceptance.push(requirement);
      continue;
    }
    const resolution = resolveValidatorCapability(requirement, supported);
    switch (resolution.kind) {
      case "resolved": {
        // The EXACT resolved version is written back, whether the declaration
        // named it or the installed capability supplied it: the plan records
        // what was checked, and a bare requirement never means "any version".
        acceptance.push({
          validator: requirement.validator,
          version: resolution.version,
        });
        // A22 — AN INSTALLED IDENTITY IS NOT AN INSTALLED CAPABILITY. Resolve
        // the CONCRETE capability against the SAME host description the run
        // path resolves against, and record an unresolved entry when it is
        // absent: that entry is what makes the whole compilation a DRAFT, and a
        // draft is refused at declaration, before anything can be dispatched.
        const missing = missingConcreteCapability(
          {
            validator: requirement.validator,
            graphId,
            nodeId,
            outcomeId,
            data,
          },
          options?.acceptanceCapabilities,
        );
        if (missing !== undefined) {
          unresolved.push({
            nodeId,
            outcomeId,
            validator: requirement.validator,
            version: resolution.version,
            reason: missing,
          });
        }
        break;
      }
      case "unpinned":
        log.errors.push(
          issue(
            "unpinned-validator-version",
            `validator ${describeValidator(requirement)} is covered only by an unversioned capability — an executable plan pins every requirement to an exact installed version`,
            path,
          ),
        );
        acceptance.push(requirement);
        break;
      case "unreadable":
        log.errors.push(
          issue(
            "unpinned-validator-version",
            `validator ${describeValidator(requirement)} is declared at a version that is not a positive safe integer — a version is an exact identity, so an unreadable one can never pin a requirement`,
            path,
          ),
        );
        acceptance.push(requirement);
        break;
      case "unsupported":
        log.errors.push(
          issue(
            "unsupported-validator",
            `validator ${describeValidator(requirement)} is not installed: no declared supported validator covers it`,
            path,
          ),
        );
        acceptance.push(requirement);
        break;
    }
  }
  return acceptance;
}

/** Read one acceptance requirement, or `null` when it is not one. */
function readAcceptanceRequirement(
  raw: unknown,
): AcceptanceRequirementV3 | null {
  return readV3AcceptanceRequirementField(raw, "$", ignoreDeclarationFieldIssue) ?? null;
}

/** What one acceptance requirement resolves to against the installed set. */
type ValidatorResolution =
  | { readonly kind: "resolved"; readonly version: number }
  | { readonly kind: "unpinned" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "unreadable" };

/**
 * Resolve one acceptance requirement to an EXACT installed capability version.
 *
 * Matching is identity, never ordering:
 * - a VERSIONED requirement is satisfied only by a capability declaring that
 *   exact version; an unversioned capability can only mark it COVERED without a
 *   version, which is `unpinned`;
 * - an UNVERSIONED requirement is pinned to the version of the FIRST matching
 *   versioned capability in the caller's declared order (deterministic for a
 *   given capability set, and never a numeric range);
 * - a capability declaring a version that is not a positive safe integer can
 *   pin nothing, so it is `unreadable` and the compilation is refused rather
 *   than copying a version the run path will reject (F-10);
 * - a name no capability declares is `unsupported`.
 */
function resolveValidatorCapability(
  requirement: AcceptanceRequirementV3,
  supported: readonly SupportedValidatorV3[],
): ValidatorResolution {
  let coveredWithoutVersion = false;
  for (const capability of supported) {
    if (capability.validator !== requirement.validator) continue;
    if (capability.version === undefined) {
      coveredWithoutVersion = true;
      continue;
    }
    // An unreadable version is REFUSED here rather than copied into the plan:
    // the executability marker and the run path disagree about this field
    // otherwise, learned submission by submission (F-10).
    const version = readValidatorVersion(capability.version);
    if (version === undefined) return { kind: "unreadable" };
    if (requirement.version === undefined || version === requirement.version) {
      return { kind: "resolved", version };
    }
  }
  return coveredWithoutVersion ? { kind: "unpinned" } : { kind: "unsupported" };
}
