// ── Untrusted-value readers shared by every graph layer ─────────────────────

/** Describe an arbitrary value for a diagnostic, without throwing on it. */
export function describeValue(value: unknown): string {
  try {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (typeof value === "bigint") return `${String(value)}n`;
    if (Array.isArray(value)) return "an array";
    if (typeof value === "object") return "an object";
    if (typeof value === "symbol") return "a symbol";
    if (typeof value === "function") return "a function";
    return typeof value;
  } catch {
    return "an undescribable value";
  }
}

/**
 * Whether a value is a non-null, non-array object ("object-like").
 *
 * LENIENT: class instances, Map, Date and other non-plain objects pass. Use
 * {@link isPlainRecord} at JSON/grammar boundaries where only plain records
 * (Object.prototype or null prototype) are valid documents.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a value is a plain record with Object.prototype or a null prototype.
 *
 * TOTAL: a hostile Proxy whose `Array.isArray`/`getPrototypeOf` throws is
 * treated as not a plain record rather than escaping the predicate.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  try {
    if (!isRecord(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/** The value when it is a non-empty string, otherwise `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Whether a value is a finite number (the canonical digest can represent it). */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Whether a value is a positive safe integer (an exact identity or cap). */
export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Whether a string contains a NUL (U+0000) code unit. */
export function containsNul(value: string): boolean {
  return value.includes("\u0000");
}

/**
 * Whether a value is a non-empty identifier string with no NUL code unit.
 *
 * Composite keys in the graph layer rely on NUL being unable to occur inside
 * an identifier, so the declaration/config boundaries refuse it instead of
 * trusting the assumption.
 */
export function isIdentifierString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !containsNul(value);
}

/**
 * The value when it is a non-empty identifier with no NUL code unit.
 *
 * `undefined` answers both an empty and a NUL-carrying string.
 */
export function identifierString(value: unknown): string | undefined {
  return isIdentifierString(value) ? value : undefined;
}

/**
 * Encode a tuple of strings as one collision-free composite key.
 *
 * Unlike joining with a separator (NUL or otherwise), this is injective for
 * every possible string tuple, whatever characters its parts contain.
 */
export function tupleKey(parts: readonly string[]): string {
  return JSON.stringify(parts);
}

/**
 * Whether a record carries exactly the named keys — no more, no fewer.
 *
 * TOTAL: a value whose key enumeration throws is not an exact-key record.
 */
export function hasExactKeys(
  record: Record<string, unknown>,
  names: readonly string[],
): boolean {
  try {
    const keys = Object.keys(record);
    return keys.length === names.length && keys.every((key) => names.includes(key));
  } catch {
    return false;
  }
}

/** Locale-independent lexicographic comparison used by canonical ordering. */
export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Recursively freeze a value in place, tolerating shared references and cycles.
 *
 * Freezing does not stop at an already-frozen object: a caller-supplied
 * container frozen only at its top level would otherwise leave its nested body
 * editable, and that body may be what a content digest claims.
 */
export function freezeDeep(value: unknown, seen: Set<object> = new Set()): void {
  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeDeep(item, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    freezeDeep((value as Record<string, unknown>)[key], seen);
  }
}
