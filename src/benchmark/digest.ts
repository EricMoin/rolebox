import { createHash } from "node:crypto";

/**
 * Canonical JSON used by every benchmark digest.
 *
 * Object keys are sorted, `undefined` members are dropped, and non-finite
 * numbers are rejected so two semantically identical values cannot produce two
 * digests (or a silently truncated `null`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) throw new Error("Canonical JSON cannot encode undefined at the top level");
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error("Canonical JSON cannot encode non-finite numbers");
  }
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    throw new Error("Canonical JSON cannot encode this value");
  }
  return JSON.stringify(value) as string;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Output/judge/evidence semantics version included in the suite digest.
 * Bumping it intentionally makes earlier baselines incompatible.
 */
export const BENCHMARK_SEMANTICS_VERSION = 2;

export interface BenchmarkRoleDigest {
  id: string;
  digest: string;
}

/**
 * Composite digest over the sorted per-role digests. This is
 * `BenchmarkRunRecord.roleDigest`; it changes when any participating role (or
 * teammate) changes.
 */
export function compositeRoleDigest(roles: readonly BenchmarkRoleDigest[]): string {
  const normalized = roles
    .map((role) => ({ id: role.id, digest: role.digest }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return sha256Hex(canonicalJson(normalized));
}
