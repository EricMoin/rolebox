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

/**
 * Simple semver comparison: "1.0.0" < "1.1.0" < "2.0.0"
 * Returns positive if a > b, negative if a < b, 0 if equal.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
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
