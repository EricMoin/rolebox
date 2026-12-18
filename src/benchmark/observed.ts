/**
 * Allowlisted `observed` assertion selectors and query predicates.
 *
 * The grammar is dot-separated segments with optional `[n]` array indices.
 * Only own properties are read, prototype keys are rejected, and the root set
 * is fixed, so a selector can never walk outside the bounded observation tree.
 */

import type { JsonScalar, JsonValue } from "./json-schema.ts";
import type { BenchmarkObservations } from "./observations.ts";

export const OBSERVED_ROOTS: ReadonlySet<string> = new Set([
  "turns", "tools", "team", "graphs", "loops", "memory", "functions",
  "hooks", "subagents", "skills", "references", "interactions",
  "sessions", "fileEvents", "assetEvents", "trace",
]);

const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SELECTOR_LENGTH = 200;
const MAX_SEGMENTS = 12;
const GRAMMAR = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+|\[\d{1,2}\])*$/;
const MAX_FIELD_LENGTH = 120;
const MAX_FIELD_SEGMENTS = 8;
const MAX_CONDITIONS = 8;
const FIELD_GRAMMAR = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+|\[\d{1,2}\])*$/;

export type ObservedSegment = string | number;

/** Validate and split a selector; throws a bounded message on invalid input. */
export function parseObservedSelector(selector: string): ObservedSegment[] {
  if (typeof selector !== "string" || selector.length === 0 || selector.length > MAX_SELECTOR_LENGTH || !GRAMMAR.test(selector)) {
    throw new Error("The observed selector is invalid");
  }
  const segments: ObservedSegment[] = [];
  const pattern = /([A-Za-z0-9_-]+)|\[(\d{1,2})\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(selector)) !== null) {
    segments.push(match[1] !== undefined ? match[1] : Number(match[2]));
  }
  if (segments.length === 0 || segments.length > MAX_SEGMENTS) throw new Error("The observed selector is invalid");
  if (typeof segments[0] !== "string" || !OBSERVED_ROOTS.has(segments[0])) {
    throw new Error("The observed selector must start with a supported observation root");
  }
  for (const segment of segments) {
    if (typeof segment === "string" && RESERVED_SEGMENTS.has(segment)) {
      throw new Error("The observed selector contains a reserved segment");
    }
  }
  return segments;
}

function parseFieldPath(field: string): ObservedSegment[] {
  if (typeof field !== "string" || field.length === 0 || field.length > MAX_FIELD_LENGTH || !FIELD_GRAMMAR.test(field)) {
    throw new Error("The observed condition field is invalid");
  }
  const segments: ObservedSegment[] = [];
  const pattern = /([A-Za-z0-9_-]+)|\[(\d{1,2})\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(field)) !== null) {
    segments.push(match[1] !== undefined ? match[1] : Number(match[2]));
  }
  if (segments.length === 0 || segments.length > MAX_FIELD_SEGMENTS) {
    throw new Error("The observed condition field is invalid");
  }
  for (const segment of segments) {
    if (typeof segment === "string" && RESERVED_SEGMENTS.has(segment)) {
      throw new Error("The observed condition field contains a reserved segment");
    }
  }
  return segments;
}

export interface BenchmarkObservedCondition {
  /** Relative own-property path on the selected array element. */
  field: string;
  // Exactly one operator is required by load validation.
  equals?: JsonScalar;
  notEquals?: JsonScalar;
  prefix?: string;
  in?: JsonScalar[];
  gte?: number;
  lte?: number;
  exists?: boolean;
  equalsField?: string;
  notEqualsField?: string;
  equalsTarget?: "role" | "session" | "agent";
  notEqualsTarget?: "role" | "session" | "agent";
}

const CONDITION_OPERATORS = [
  "equals", "notEquals", "prefix", "in", "gte", "lte", "exists",
  "equalsField", "notEqualsField", "equalsTarget", "notEqualsTarget",
] as const;

function isScalar(value: unknown): value is JsonScalar {
  return value === null
    || typeof value === "string"
    || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value));
}

function isTarget(value: unknown): value is "role" | "session" | "agent" {
  return value === "role" || value === "session" || value === "agent";
}

/**
 * Validate one query condition and return its parsed field path. Throws a
 * bounded message without echoing field values or selector text.
 */
export function parseObservedCondition(condition: unknown): ObservedSegment[] {
  if (typeof condition !== "object" || condition === null || Array.isArray(condition)) {
    throw new Error("The observed condition is invalid");
  }
  const record = condition as Record<string, unknown>;
  const allowed = new Set<string>(["field", ...CONDITION_OPERATORS]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Error("The observed condition contains an unsupported field");
  }
  const present = CONDITION_OPERATORS.filter((operator) => record[operator] !== undefined);
  if (present.length !== 1) throw new Error("The observed condition requires exactly one operator");
  const field = parseFieldPath(record.field as string);
  const operator = present[0]!;
  const value = record[operator];
  switch (operator) {
    case "equals":
    case "notEquals":
      if (!isScalar(value)) throw new Error("The observed condition comparison value is invalid");
      break;
    case "prefix":
      if (typeof value !== "string" || value.length === 0 || value.length > 200) {
        throw new Error("The observed condition prefix is invalid");
      }
      break;
    case "in":
      if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONDITIONS || !value.every(isScalar)) {
        throw new Error("The observed condition membership list is invalid");
      }
      break;
    case "gte":
    case "lte":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error("The observed condition numeric bound is invalid");
      }
      break;
    case "exists":
      if (typeof value !== "boolean") throw new Error("The observed condition existence flag is invalid");
      break;
    case "equalsField":
    case "notEqualsField":
      parseFieldPath(value as string);
      break;
    case "equalsTarget":
    case "notEqualsTarget":
      if (!isTarget(value)) throw new Error("The observed condition target is invalid");
      break;
  }
  return field;
}

/** Validate a non-empty bounded list of query conditions at load time. */
export function validateObservedConditions(conditions: unknown): void {
  if (!Array.isArray(conditions) || conditions.length === 0 || conditions.length > MAX_CONDITIONS) {
    throw new Error("The observed conditions are invalid");
  }
  for (const condition of conditions) parseObservedCondition(condition);
}

export type ObservedResolution =
  | { readonly found: false }
  | { readonly found: true; readonly value: JsonValue };

function resolveSegments(root: unknown, segments: ObservedSegment[]): ObservedResolution {
  let current: unknown = root;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment >= current.length) return { found: false };
      current = current[segment];
      continue;
    }
    if (typeof current !== "object" || current === null || Array.isArray(current) || !Object.hasOwn(current, segment)) {
      return { found: false };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  if (current === undefined) return { found: false };
  return { found: true, value: current as JsonValue };
}

/** Resolve a relative own-property field path on one observation element. */
function resolveField(element: unknown, segments: ObservedSegment[]): ObservedResolution {
  return resolveSegments(element, segments);
}

/** Resolve a selector against observations using own properties only. */
export function resolveObservedValue(
  observations: BenchmarkObservations,
  selector: string,
): ObservedResolution {
  return resolveSegments(observations, parseObservedSelector(selector));
}

export interface ObservedAssertionInput {
  selector: string;
  equals?: JsonScalar;
  gte?: number;
  lte?: number;
  contains?: string;
  where?: BenchmarkObservedCondition[];
}

export interface ObservedEvaluation {
  passed: boolean;
  actual: JsonValue;
  truncated: boolean;
  detail: string;
}

const EVIDENCE_LIMIT = 4_096;

function deepEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => deepEqual(item, right[index], depth + 1));
  }
  if (typeof left !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length
    && keys.every((key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key], depth + 1));
}

function evidenceValue(value: JsonValue): { actual: JsonValue; truncated: boolean } {
  const serialized = JSON.stringify(value);
  if (serialized.length <= EVIDENCE_LIMIT) return { actual: value, truncated: false };
  // The serialized evidence must itself stay within the record bound: a raw
  // slice may grow again once quotes/backslashes are escaped as a JSON string.
  let limit = EVIDENCE_LIMIT;
  let candidate = `${serialized.slice(0, limit)}…`;
  while (limit > 0 && JSON.stringify(candidate).length > EVIDENCE_LIMIT) {
    limit -= 64;
    candidate = `${serialized.slice(0, Math.max(0, limit))}…`;
  }
  return { actual: candidate, truncated: true };
}

interface PrimaryTargets {
  readonly session: string | null;
  readonly roleId: string | null;
  readonly agent: string | null;
}

function primaryTargetsOf(observations: BenchmarkObservations): PrimaryTargets | undefined {
  const primary = observations.sessions.find((record) => record.primary);
  if (!primary) return undefined;
  return { session: primary.session, roleId: primary.roleId, agent: primary.agent };
}

function targetValue(targets: PrimaryTargets | undefined, kind: "role" | "session" | "agent"): string | null {
  if (!targets) return null;
  if (kind === "session") return targets.session;
  if (kind === "role") return targets.roleId;
  return targets.agent;
}

function matchesCondition(
  element: unknown,
  condition: BenchmarkObservedCondition,
  field: ObservedSegment[],
  targets: PrimaryTargets | undefined,
): boolean {
  const resolved = resolveField(element, field);
  const value = resolved.found ? resolved.value : undefined;
  if (condition.equals !== undefined) {
    return resolved.found && deepEqual(value, condition.equals);
  }
  if (condition.notEquals !== undefined) {
    // A missing field is not "not equal".
    return resolved.found && !deepEqual(value, condition.notEquals);
  }
  if (condition.prefix !== undefined) {
    return resolved.found && typeof value === "string" && value.startsWith(condition.prefix);
  }
  if (condition.in !== undefined) {
    return resolved.found && condition.in.some((expected) => deepEqual(value, expected));
  }
  if (condition.gte !== undefined) {
    return resolved.found && typeof value === "number" && Number.isFinite(value) && value >= condition.gte;
  }
  if (condition.lte !== undefined) {
    return resolved.found && typeof value === "number" && Number.isFinite(value) && value <= condition.lte;
  }
  if (condition.exists !== undefined) {
    const present = resolved.found && value !== null;
    return condition.exists ? present : !present;
  }
  if (condition.equalsField !== undefined || condition.notEqualsField !== undefined) {
    const otherField = condition.equalsField ?? condition.notEqualsField!;
    const other = resolveField(element, parseFieldPath(otherField));
    if (!resolved.found || !other.found) return false;
    const equal = deepEqual(value, other.value);
    return condition.equalsField !== undefined ? equal : !equal;
  }
  if (condition.equalsTarget !== undefined || condition.notEqualsTarget !== undefined) {
    if (!resolved.found || value === null) return false;
    const kind = condition.equalsTarget ?? condition.notEqualsTarget!;
    const expected = targetValue(targets, kind);
    if (expected === null) return false;
    const equal = deepEqual(value, expected);
    return condition.equalsTarget !== undefined ? equal : !equal;
  }
  return false;
}

function evaluateQuery(assertion: ObservedAssertionInput, observations: BenchmarkObservations): ObservedEvaluation {
  let resolution: ObservedResolution;
  try {
    resolution = resolveObservedValue(observations, assertion.selector);
  } catch {
    return { passed: false, actual: null, truncated: false, detail: "The observed selector is invalid." };
  }
  if (!resolution.found) {
    return { passed: false, actual: null, truncated: false, detail: `The observed selector "${assertion.selector}" did not resolve.` };
  }
  if (!Array.isArray(resolution.value)) {
    return {
      passed: false,
      actual: null,
      truncated: false,
      detail: `The observed selector "${assertion.selector}" did not resolve to an array.`,
    };
  }
  let parsedFields: ObservedSegment[][];
  try {
    validateObservedConditions(assertion.where);
    parsedFields = (assertion.where ?? []).map((condition) => parseObservedCondition(condition));
  } catch {
    return { passed: false, actual: null, truncated: false, detail: "The observed condition is invalid." };
  }
  const conditions = assertion.where ?? [];
  const targets = primaryTargetsOf(observations);
  let matched = 0;
  for (const element of resolution.value) {
    if (conditions.every((condition, index) => matchesCondition(element, condition, parsedFields[index]!, targets))) {
      matched += 1;
    }
  }
  // A count over a capped event stream is a lower bound: the stored array is
  // only the retained prefix, and trace.<root>.total counts every capture.
  let streamTruncated = false;
  try {
    const segments = parseObservedSelector(assertion.selector);
    const root = typeof segments[0] === "string" ? segments[0] : "";
    const counts = root === "fileEvents"
      ? observations.trace.fileEvents
      : root === "assetEvents"
        ? observations.trace.assetEvents
        : undefined;
    if (counts !== undefined && counts.total > counts.stored) streamTruncated = true;
  } catch { /* the selector already resolved above */ }
  const total = resolution.value.length;
  let passed = false;
  if (Object.hasOwn(assertion, "equals")) {
    if (typeof assertion.equals !== "number") {
      return { passed: false, actual: matched, truncated: false, detail: "The observed query comparator is invalid." };
    }
    passed = matched === assertion.equals;
  } else if (typeof assertion.gte === "number") {
    passed = matched >= assertion.gte;
  } else if (typeof assertion.lte === "number") {
    passed = matched <= assertion.lte;
  } else {
    return { passed: false, actual: matched, truncated: false, detail: "The observed query comparator is invalid." };
  }
  return {
    passed,
    actual: matched,
    truncated: streamTruncated,
    detail: `The observed query matched ${matched} of ${total} elements; the comparator ${passed ? "was satisfied" : "did not satisfy"}.`
      + (streamTruncated ? " The event stream was truncated, so this count is a lower bound over the retained prefix." : ""),
  };
}

/** Evaluate one assertion against the observation tree. */
export function evaluateObservedAssertion(
  assertion: ObservedAssertionInput,
  observations: BenchmarkObservations,
): ObservedEvaluation {
  if (assertion.where !== undefined) return evaluateQuery(assertion, observations);
  let resolution: ObservedResolution;
  try {
    resolution = resolveObservedValue(observations, assertion.selector);
  } catch {
    return { passed: false, actual: null, truncated: false, detail: "The observed selector is invalid." };
  }
  if (!resolution.found) {
    return { passed: false, actual: null, truncated: false, detail: `The observed selector "${assertion.selector}" did not resolve.` };
  }
  const evidence = evidenceValue(resolution.value);
  let passed = false;
  if (Object.hasOwn(assertion, "equals")) {
    passed = deepEqual(resolution.value, assertion.equals);
  } else if (typeof assertion.gte === "number") {
    passed = typeof resolution.value === "number" && resolution.value >= assertion.gte;
  } else if (typeof assertion.lte === "number") {
    passed = typeof resolution.value === "number" && resolution.value <= assertion.lte;
  } else if (typeof assertion.contains === "string") {
    if (typeof resolution.value === "string") passed = resolution.value.includes(assertion.contains);
    else if (Array.isArray(resolution.value)) passed = resolution.value.some((item) => deepEqual(item, assertion.contains));
  }
  return {
    passed,
    actual: evidence.actual,
    truncated: evidence.truncated,
    detail: `The observed value for "${assertion.selector}" ${passed ? "satisfied" : "did not satisfy"} the comparator.`,
  };
}
