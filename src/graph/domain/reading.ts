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

/** Whether a value is a non-array object (records from JSON included). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a value is a plain record with Object.prototype or a null prototype. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The value when it is a non-empty string, otherwise `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Whether a record carries exactly the named keys — no more, no fewer. */
export function hasExactKeys(
  record: Record<string, unknown>,
  names: readonly string[],
): boolean {
  const keys = Object.keys(record);
  return keys.length === names.length && keys.every((key) => names.includes(key));
}

/** Locale-independent lexicographic comparison used by canonical ordering. */
export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Recursively freeze a value, tolerating shared references and cycles. */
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
