/**
 * Shared version comparison and registry-manifest version resolution.
 *
 * Kept dependency-light so `version-check.ts` (loaded on every CLI invocation)
 * never imports a command module such as `commands/update.ts`.
 *
 * @module
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeForDisplay } from "../display-safety.ts";
import type { RegistryManifest } from "../types.ts";

/** Package metadata read from the shipped package.json. */
export interface RoleboxPackageMetadata {
  readonly version: string;
  readonly repositoryUrl?: string;
}

interface RawPackageJson {
  version?: unknown;
  repository?: string | { url?: unknown };
}

let cachedPackageMetadata: RoleboxPackageMetadata | undefined;

function findPackageJsonPath(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Could not find package.json");
}

/**
 * Read the shipped package.json once, walking up from this module so the same
 * lookup works from source (`src/cli/support`) and built output
 * (`dist/cli/support`) without each caller duplicating path arithmetic.
 */
export function readRoleboxPackage(fallbackVersion?: string): RoleboxPackageMetadata {
  if (cachedPackageMetadata !== undefined) return cachedPackageMetadata;
  try {
    const raw = JSON.parse(readFileSync(findPackageJsonPath(), "utf-8")) as RawPackageJson;
    const version = typeof raw.version === "string" && raw.version.length > 0 ? raw.version : undefined;
    if (version === undefined && fallbackVersion === undefined) {
      throw new Error("package.json has no version");
    }
    const repository = raw.repository;
    const repositoryUrl = typeof repository === "string"
      ? repository
      : typeof repository?.url === "string"
        ? repository.url
        : undefined;
    const metadata: RoleboxPackageMetadata = {
      version: version ?? fallbackVersion!,
      ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    };
    if (version !== undefined) cachedPackageMetadata = metadata;
    return metadata;
  } catch (error) {
    if (fallbackVersion !== undefined) return { version: fallbackVersion };
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  }
}

/** Resolve the package version for CLI output, with an optional fallback. */
export function readPackageVersion(fallbackVersion?: string): string {
  return readRoleboxPackage(fallbackVersion).version;
}

interface ParsedVersion {
  core: bigint[];
  prerelease?: string[];
}

/**
 * Parse a semver-like version for precedence comparison. Tolerates an optional
 * leading `v`, ignores build metadata, and treats missing core segments as 0
 * (so legacy "1.0" compares equal to "1.0.0").
 */
function parseComparableVersion(input: string): ParsedVersion {
  let text = input.trim();
  if (/^[vV]\d/.test(text)) text = text.slice(1);
  const plusIndex = text.indexOf("+");
  if (plusIndex !== -1) text = text.slice(0, plusIndex);
  const dashIndex = text.indexOf("-");
  const coreText = dashIndex === -1 ? text : text.slice(0, dashIndex);
  const prereleaseText = dashIndex === -1 ? undefined : text.slice(dashIndex + 1);
  const core = coreText.split(".").map((segment) => {
    const digits = /^\d+/.exec(segment);
    return digits ? BigInt(digits[0]) : 0n;
  });
  const prerelease = prereleaseText === undefined ? undefined : prereleaseText.split(".");
  return { core, prerelease };
}

function compareCoreVersions(a: bigint[], b: bigint[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const av = a[i] ?? 0n;
    const bv = b[i] ?? 0n;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
}

function comparePrereleaseIdentifiers(a?: string[], b?: string[]): number {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1; // A release outranks any prerelease of it.
  if (b === undefined) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (i >= a.length) return -1; // Fewer identifiers lose when all prior match.
    if (i >= b.length) return 1;
    const left = a[i]!;
    const right = b[i]!;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const l = BigInt(left);
      const r = BigInt(right);
      if (l !== r) return l > r ? 1 : -1;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1; // Numeric < alphanumeric.
    if (left !== right) return left > right ? 1 : -1;
  }
  return 0;
}

/**
 * Full semver precedence comparison (numeric core + prerelease identifiers,
 * build metadata ignored, leading `v` tolerated, missing core segments = 0).
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareVersions(a: string, b: string): number {
  const parsedA = parseComparableVersion(a);
  const parsedB = parseComparableVersion(b);
  const coreDiff = compareCoreVersions(parsedA.core, parsedB.core);
  if (coreDiff !== 0) return coreDiff;
  return comparePrereleaseIdentifiers(parsedA.prerelease, parsedB.prerelease);
}

/** Resolve the version for a role from the registry manifest. */
export function resolveVersion(manifest: RegistryManifest, roleId: string): string {
  const role = manifest.roles[roleId];
  if (!role) {
    throw new Error(
      `role "${escapeForDisplay(roleId)}" not found in registry "${escapeForDisplay(manifest.name)}"`,
    );
  }
  return role.version;
}
