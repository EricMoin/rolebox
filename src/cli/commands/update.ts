import { defineCommand } from "citty";
import { loadConfig, loadLock, findInLock, findAllInLock } from "../config.ts";
import { fetchRegistryManifest } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay } from "../display-safety.ts";
import { installVerifiedRole } from "../install-role.ts";
import { displayRoleSpecPart, parseRoleSpec } from "../role-spec.ts";
import { effectiveRegistries } from "../sources.ts";
import { DownloadProgress } from "../download-progress.ts";
import type { LockEntry } from "../types.ts";

export interface UpdateOptions {
  quiet?: boolean;       // suppress non-error output
  verbose?: boolean;     // emit per-phase detail
  noProgress?: boolean;  // force degraded line-based progress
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
  const prerelease = prereleaseText === undefined
    ? undefined
    : prereleaseText.split(".");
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

export async function update(specificRole: string | undefined, noCache: boolean, opts: UpdateOptions = {}): Promise<void> {
  const progress = new DownloadProgress({
    quiet: opts.quiet,
    verbose: opts.verbose,
    noProgress: opts.noProgress,
  });
  const out = (msg: string) => { if (!opts.quiet) console.log(msg); };
  const config = loadConfig();
  const lock = loadLock();
  const sources = new Map(effectiveRegistries(config).map((r) => [r.name, r]));

  let updated = 0;
  let upToDate = 0;

  // A `registry:role` spec selects that source's copy; a bare role updates
  // EVERY installed copy, one source at a time.
  const parsed = specificRole ? parseRoleSpec(specificRole) : undefined;
  const rolesToUpdate: LockEntry[] = parsed
    ? (parsed.registry
        ? [findInLock(parsed.roleId, parsed.registry)].filter((e): e is LockEntry => e !== undefined)
        : findAllInLock(parsed.roleId))
    : lock.roles;

  if (rolesToUpdate.length === 0) {
    if (parsed && specificRole) {
      out(`Role '${displayRoleSpecPart(specificRole, parsed.roleId)}' is not installed.`);
    } else {
      out("No roles installed. Nothing to update.");
    }
    return;
  }

  for (const entry of rolesToUpdate) {
    const registryConfig = sources.get(entry.registry);
    if (!registryConfig) {
      console.warn(
        `Warning: registry '${escapeForDisplay(entry.registry)}' not found in config, skipping '${escapeForDisplay(entry.role)}'`,
      );
      continue;
    }

    let manifest;
    progress.phaseStart("resolving", escapeForDisplay(entry.role));
    try {
      manifest = await fetchRegistryManifest(registryConfig, registryConfig.ref, { noCache });
    } catch (err) {
      progress.phaseFail("resolving", {
        asset: `${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}`,
        reason: escapeErrorForDisplay(err),
        attempt: 1,
        maxAttempts: 1,
      });
      console.warn(
        `Warning: could not fetch registry '${escapeForDisplay(entry.registry)}': ${escapeErrorForDisplay(err)}. Check your network connection, or verify the registry URL with: rolebox registry list`,
      );
      continue;
    }
    progress.phaseComplete("resolving");

    const roleInfo = manifest.roles[entry.role];
    if (!roleInfo) {
      console.warn(
        `Warning: role '${escapeForDisplay(entry.role)}' not found in registry '${escapeForDisplay(entry.registry)}', skipping`,
      );
      continue;
    }

    const latestVersion = roleInfo.version;

    if (compareVersions(latestVersion, entry.version) <= 0) {
      upToDate++;
      continue;
    }

    try {
      // Download + verify + place through the shared transaction; the lock
      // entry is written by the helper and the old version directory is
      // cleaned after the swap succeeds.
      const placed = await installVerifiedRole({
        registry: registryConfig,
        registryName: entry.registry,
        roleId: entry.role,
        version: latestVersion,
        expectedIntegrity: roleInfo.integrity,
        archivePath: roleInfo.archive,
        existing: entry,
        progress,
        operation: "update",
      });
      if (opts.verbose && !roleInfo.integrity) {
        out(
          `Computed integrity for ${escapeForDisplay(entry.role)}@${escapeForDisplay(latestVersion)} (no expected value in manifest): ${escapeForDisplay(placed.integrity)}`,
        );
      }
      if (placed.oldVersionRemovalFailed) {
        console.warn(
          `Warning: could not remove the previous version directory ${escapeForDisplay(placed.oldVersionRemovalFailed)}; remove it manually.`,
        );
      }
      if (placed.carriedOverModel) {
        out(
          `✓ Carried over configured model ${escapeForDisplay(placed.carriedOverModel.model)} to ${escapeForDisplay(entry.role)}@${escapeForDisplay(latestVersion)}`,
        );
      }

      const doneLabel = `${escapeForDisplay(entry.role)}@${escapeForDisplay(latestVersion)}`;
      progress.phaseStart("done", doneLabel);
      progress.phaseComplete("done", doneLabel);
      out(
        `✓ Updated ${escapeForDisplay(entry.role)} (${escapeForDisplay(entry.registry)}) from ${escapeForDisplay(entry.version)} to ${escapeForDisplay(latestVersion)}`,
      );
      updated++;
    } catch (err) {
      console.warn(
        `Warning: failed to update '${escapeForDisplay(entry.role)}': ${escapeErrorForDisplay(err)}`,
      );
    }
  }

  const parts: string[] = [];
  if (updated > 0) parts.push(`Updated ${updated} roles`);
  if (upToDate > 0) parts.push(`${upToDate} already up to date`);
  out(parts.join(". ") + ".");
  if (updated > 0) {
    out("Run `rolebox sync` to deploy changes");
  }
}

export default defineCommand({
  meta: {
    name: "update",
    description: "Update installed roles to latest versions",
  },
  args: {
    role: {
      type: "positional",
      required: false,
      description: "Specific role to update (updates all if omitted)",
    },
    noCache: {
      type: "boolean",
      alias: ["no-cache"],
      description: "Bypass registry cache",
    },
    quiet: {
      type: "boolean",
      alias: ["q"],
      description: "Suppress non-error output",
    },
    verbose: {
      type: "boolean",
      alias: ["v"],
      description: "Show per-phase detail",
    },
    noProgress: {
      type: "boolean",
      alias: ["no-progress"],
      description: "Disable progress bars",
    },
  },
  async run({ args }) {
    await update(args.role, args.noCache ?? false, {
      quiet: args.quiet,
      verbose: args.verbose,
      noProgress: args.noProgress,
    });
  },
});
