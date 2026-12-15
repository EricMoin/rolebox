/**
 * Allowlisted `observed` assertion selectors.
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
]);

const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SELECTOR_LENGTH = 200;
const MAX_SEGMENTS = 12;
const GRAMMAR = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+|\[\d{1,2}\])*$/;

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

export type ObservedResolution =
  | { readonly found: false }
  | { readonly found: true; readonly value: JsonValue };

/** Resolve a selector against observations using own properties only. */
export function resolveObservedValue(
  observations: BenchmarkObservations,
  selector: string,
): ObservedResolution {
  const segments = parseObservedSelector(selector);
  let current: unknown = observations;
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
  return { found: true, value: current as JsonValue };
}

export interface ObservedAssertionInput {
  selector: string;
  equals?: JsonScalar;
  gte?: number;
  lte?: number;
  contains?: string;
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

/** Evaluate one assertion against the observation tree. */
export function evaluateObservedAssertion(
  assertion: ObservedAssertionInput,
  observations: BenchmarkObservations,
): ObservedEvaluation {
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
