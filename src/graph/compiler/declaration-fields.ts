import { compareText, containsNul, describeValue, isPlainRecord } from "../domain/reading.ts";
import { NODE_BUDGET_KEYS, type NodeBudgetSpec } from "../domain/budget.ts";
import type { JoinConfig } from "../domain/join.ts";
import type { AcceptanceRequirementV3, OutcomeDataV3 } from "./declaration-v3.ts";

// ── Shared v3 field readers ─────────────────────────────────────────────────
//
// The authoring front-end (`parse-declaration-v3.ts`) and the compiler
// (`compile.ts`) read the same v3 fields twice: once to give the author a
// path-accurate `DeclarationV3Issue`, once to refuse a hand-authored value that
// reached `compileGraph` directly. Both passes now share the field-level rules
// below; only the diagnostic ADAPTER differs. The front-end turns each issue
// into its path-scoped vocabulary, while the compiler collapses any issue into
// its own `malformed-declaration` at the field's compile path. That keeps the
// two vocabularies distinct without keeping two copies of the rules.

/** The issue codes a shared field reader can report. */
export type DeclarationFieldIssueCode =
  | "missing-field"
  | "wrong-type"
  | "invalid-value"
  | "unknown-key";

/** One field-level reading failure, before a pass maps it into its own shape. */
export interface DeclarationFieldIssue {
  readonly code: DeclarationFieldIssueCode;
  readonly message: string;
  readonly path: string;
}

/** Where a field reader reports each failure it finds. */
export type DeclarationFieldReporter = (issue: DeclarationFieldIssue) => void;

/** A reporter that intentionally discards diagnostics (the compiler's adapter). */
export const ignoreDeclarationFieldIssue: DeclarationFieldReporter = () => {};

function report(
  reporter: DeclarationFieldReporter,
  code: DeclarationFieldIssueCode,
  message: string,
  path: string,
): undefined {
  reporter({ code, message, path });
  return undefined;
}

export function readV3Record(value: unknown, path: string, reporter: DeclarationFieldReporter): Record<string, unknown> | undefined {
  if (value === undefined) {
    return report(reporter, "missing-field", `${path} is required and must be a JSON object`, path);
  }
  if (!isPlainRecord(value)) {
    return report(
      reporter,
      "wrong-type",
      `${path} must be a JSON object, received ${describeValue(value)}`,
      path,
    );
  }
  return value;
}

export function readV3String(value: unknown, path: string, reporter: DeclarationFieldReporter): string | undefined {
  if (value === undefined) {
    return report(reporter, "missing-field", `${path} is required and must be a string`, path);
  }
  if (typeof value !== "string") {
    return report(
      reporter,
      "wrong-type",
      `${path} must be a string, received ${describeValue(value)}`,
      path,
    );
  }
  return value;
}

export function readV3NonEmptyString(value: unknown, path: string, reporter: DeclarationFieldReporter): string | undefined {
  const text = readV3String(value, path, reporter);
  if (text === undefined) return undefined;
  if (text.length === 0) {
    return report(reporter, "invalid-value", `${path} must be a non-empty string`, path);
  }
  if (containsNul(text)) {
    return report(
      reporter,
      "invalid-value",
      `${path} must not contain a NUL (\\u0000) character — identifiers are compared as exact identities`,
      path,
    );
  }
  return text;
}

export function readV3FiniteNumber(value: unknown, path: string, reporter: DeclarationFieldReporter): number | undefined {
  if (value === undefined) {
    return report(reporter, "missing-field", `${path} is required and must be a number`, path);
  }
  if (typeof value !== "number") {
    return report(
      reporter,
      "wrong-type",
      `${path} must be a number, received ${describeValue(value)}`,
      path,
    );
  }
  if (!Number.isFinite(value)) {
    return report(
      reporter,
      "invalid-value",
      `${path} must be a finite number, received ${describeValue(value)}`,
      path,
    );
  }
  return value;
}

export function readV3PositiveSafeInteger(value: unknown, path: string, reporter: DeclarationFieldReporter): number | undefined {
  const parsed = readV3FiniteNumber(value, path, reporter);
  if (parsed === undefined) return undefined;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return report(
      reporter,
      "invalid-value",
      `${path} must be a positive safe integer, received ${describeValue(value)}`,
      path,
    );
  }
  return parsed;
}

function readNonNegativeNumber(value: unknown, path: string, reporter: DeclarationFieldReporter): number | undefined {
  const parsed = readV3FiniteNumber(value, path, reporter);
  if (parsed === undefined) return undefined;
  if (parsed < 0) {
    return report(
      reporter,
      "invalid-value",
      `${path} must be a non-negative number, received ${describeValue(value)}`,
      path,
    );
  }
  return parsed;
}

export function rejectV3UnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  reporter: DeclarationFieldReporter,
): boolean {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key)).sort(compareText);
  for (const key of unknown) {
    reporter({
      code: "unknown-key",
      message: `${path} carries unknown key ${JSON.stringify(key)} — the v3 grammar is closed; allowed keys: ${allowed.join(", ")}`,
      path: path === "$" ? `$.${key}` : `${path}.${key}`,
    });
  }
  return unknown.length === 0;
}

/** Read one outcome's optional `{ schema, version? }` data contract. */
export function readV3OutcomeDataField(
  value: unknown,
  path: string,
  reporter: DeclarationFieldReporter,
): OutcomeDataV3 | undefined {
  if (value === undefined) return undefined;
  const record = readV3Record(value, path, reporter);
  if (record === undefined) return undefined;
  const schema = readV3NonEmptyString(record.schema, `${path}.schema`, reporter);
  const version =
    record.version === undefined
      ? undefined
      : readV3FiniteNumber(record.version, `${path}.version`, reporter);
  if (schema === undefined || (record.version !== undefined && version === undefined)) {
    return undefined;
  }
  return {
    schema,
    ...(version === undefined ? {} : { version }),
  };
}

/** Read one acceptance requirement (`{ validator, version? }`). */
export function readV3AcceptanceRequirementField(
  value: unknown,
  path: string,
  reporter: DeclarationFieldReporter,
): AcceptanceRequirementV3 | undefined {
  const record = readV3Record(value, path, reporter);
  if (record === undefined) return undefined;
  const validator = readV3NonEmptyString(record.validator, `${path}.validator`, reporter);
  const version =
    record.version === undefined
      ? undefined
      : readV3PositiveSafeInteger(record.version, `${path}.version`, reporter);
  if (validator === undefined || (record.version !== undefined && version === undefined)) {
    return undefined;
  }
  return {
    validator,
    ...(version === undefined ? {} : { version }),
  };
}

/**
 * Options for reading a join strategy.
 *
 * The authoring front-end refuses a `quorum` on a non-quorum strategy; the
 * compiler's direct entry has always projected `{ strategy: "all", quorum }`
 * to `all` and drops the surplus field. That leniency is preserved with
 * `rejectQuorumOnSingle: false` rather than folding the declaration's direct
 * semantics into the authoring grammar (or vice versa).
 */
export interface V3JoinReadOptions {
  readonly rejectQuorumOnSingle: boolean;
}

/** Read one optional `JoinConfig`. */
export function readV3JoinField(
  value: unknown,
  path: string,
  reporter: DeclarationFieldReporter,
  options: V3JoinReadOptions,
): JoinConfig | undefined {
  if (value === undefined) return undefined;
  const record = readV3Record(value, path, reporter);
  if (record === undefined) return undefined;
  const strategy = record.strategy;
  if (strategy === "all" || strategy === "any") {
    if (record.quorum !== undefined && options.rejectQuorumOnSingle) {
      report(
        reporter,
        "invalid-value",
        `${path}.quorum is only meaningful for strategy "quorum", not "${strategy}"`,
        `${path}.quorum`,
      );
      return undefined;
    }
    return { strategy };
  }
  if (strategy === "quorum") {
    if (record.quorum === undefined) {
      return report(
        reporter,
        "missing-field",
        `${path}.quorum is required when strategy is "quorum" — a quorum without a count names no fan-in rule`,
        `${path}.quorum`,
      );
    }
    const quorum = readV3PositiveSafeInteger(record.quorum, `${path}.quorum`, reporter);
    if (quorum === undefined) return undefined;
    return { strategy: "quorum", quorum };
  }
  return report(
    reporter,
    "invalid-value",
    `${path}.strategy is ${describeValue(strategy)}, not "all", "any" or "quorum"`,
    `${path}.strategy`,
  );
}

/**
 * Budget fields in the runtime vocabulary's declaration order.
 *
 * Derived from the single list owned by `domain/budget.ts` so the grammar key
 * list cannot drift from the runtime model.
 */
export const V3_BUDGET_FIELDS = NODE_BUDGET_KEYS;

/**
 * Read one node's optional per-node budget.
 *
 * Absent (`undefined`) is distinguished from refused by the caller; a refused
 * budget returns `undefined` after reporting every field-level defect, matching
 * the front-end's whole-surface diagnostics.
 */
export function readV3BudgetField(
  value: unknown,
  path: string,
  reporter: DeclarationFieldReporter,
): NodeBudgetSpec | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    report(
      reporter,
      "wrong-type",
      `${path} must be a JSON object, received ${describeValue(value)}`,
      path,
    );
    return undefined;
  }
  const allowed: readonly string[] = V3_BUDGET_FIELDS;
  let ok = rejectV3UnknownKeys(value, allowed, path, reporter);
  const budget: NodeBudgetSpec = {};
  for (const field of V3_BUDGET_FIELDS) {
    if (field === "max_retries" && Object.hasOwn(value, field)) {
      reporter({
        code: "invalid-value",
        message: "max_retries is not supported: automatic retries are not implemented",
        path: `${path}.${field}`,
      });
      ok = false;
      continue;
    }
    if (value[field] === undefined) continue;
    const parsed = readNonNegativeNumber(value[field], `${path}.${field}`, reporter);
    if (parsed === undefined) {
      ok = false;
      continue;
    }
    budget[field] = parsed;
  }
  return ok ? budget : undefined;
}
