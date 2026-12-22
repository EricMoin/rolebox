import { defineCommand } from "citty";
import { loadConfig, loadLock } from "../config.ts";
import { fetchRegistryManifest } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay } from "../display-safety.ts";
import { installVerifiedRole } from "../install-role.ts";
import { isLocalLockEntry, isRegistryLockEntry } from "../lock-entries.ts";
import { displayRoleSpecPart, parseRoleSpec } from "../role-spec.ts";
import { effectiveRegistries } from "../sources.ts";
import type { ResolvedRegistry } from "../sources.ts";
import { DownloadProgress } from "../download-progress.ts";
import { compareVersions } from "../support/version.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import type { LockEntry, RegistryLockEntry, RegistryManifest } from "../types.ts";

export { compareVersions } from "../support/version.ts";

export interface UpdateOptions {
  quiet?: boolean;       // suppress non-error output
  verbose?: boolean;     // emit per-phase detail
  noProgress?: boolean;  // force degraded line-based progress
  json?: boolean;        // emit a machine-readable result document
}

interface UpdateRoleResult {
  role: string;
  source?: "local";
  registry?: string;
  from?: string;
  to?: string;
  sourcePath?: string;
  status: "updated" | "up-to-date" | "failed" | "skipped";
  reason?: string;
  error?: string;
  carriedOverModel?: { model: string; replacedModel?: string };
  oldVersionRemovalFailed?: string;
}

export async function update(specificRole: string | undefined, noCache: boolean, opts: UpdateOptions = {}): Promise<void> {
  const jsonOutput = opts.json === true;
  const progress = new DownloadProgress({
    quiet: opts.quiet || jsonOutput,
    verbose: opts.verbose,
    noProgress: opts.noProgress,
    ...(jsonOutput ? { write: () => {} } : {}),
  });
  const out = (msg: string) => { if (!opts.quiet && !jsonOutput) writeStdoutLine(msg); };
  const config = loadConfig();
  const lock = loadLock();
  const sources = new Map(effectiveRegistries(config).map((r) => [r.name, r]));

  let updated = 0;
  let upToDate = 0;
  let failures = 0;
  let skippedLocal = 0;
  const roleResults: UpdateRoleResult[] = [];

  type ManifestOutcome =
    | { ok: true; manifest: RegistryManifest }
    | { ok: false; error: unknown };
  const manifestCache = new Map<string, Promise<ManifestOutcome>>();
  const loadManifest = (registryName: string, registryConfig: ResolvedRegistry): Promise<ManifestOutcome> => {
    let pending = manifestCache.get(registryName);
    if (pending === undefined) {
      pending = (async (): Promise<ManifestOutcome> => {
        try {
          return {
            ok: true,
            manifest: await fetchRegistryManifest(registryConfig, registryConfig.ref, { noCache }),
          };
        } catch (error) {
          return { ok: false, error };
        }
      })();
      manifestCache.set(registryName, pending);
    }
    return pending;
  };

  // A `registry:role` spec selects that source's copy; a bare role updates
  // EVERY installed copy, one source at a time. A version specifier is not
  // meaningful for an update; reject it explicitly instead of ignoring it.
  const parsed = specificRole ? parseRoleSpec(specificRole) : undefined;
  if (parsed?.version !== undefined) {
    throw new Error(
      `rolebox update does not accept a version specifier ('${escapeForDisplay(parsed.version)}'). Update installs the latest version; use 'rolebox install <role>@<version>' to install a specific version.`,
    );
  }
  let rolesToUpdate: LockEntry[];
  if (parsed) {
    const allForRole = lock.roles.filter((entry) => entry.role === parsed.roleId);
    if (parsed.registry === "local") {
      rolesToUpdate = allForRole.filter(isLocalLockEntry);
      if (rolesToUpdate.length === 0) {
        rolesToUpdate = allForRole.filter(
          (entry): entry is RegistryLockEntry =>
            isRegistryLockEntry(entry) && entry.registry === "local",
        );
      }
    } else if (parsed.registry !== undefined) {
      rolesToUpdate = allForRole.filter(
        (entry): entry is RegistryLockEntry =>
          isRegistryLockEntry(entry) && entry.registry === parsed.registry,
      );
    } else {
      rolesToUpdate = allForRole;
    }
  } else {
    rolesToUpdate = lock.roles;
  }

  if (rolesToUpdate.length === 0) {
    if (parsed && specificRole) {
      const label = displayRoleSpecPart(specificRole, parsed.roleId);
      out(`Role '${label}' is not installed.`);
      if (jsonOutput) {
        writeJson({
          updated: 0,
          upToDate: 0,
          failed: 0,
          roles: [],
          notInstalled: [label],
        });
      }
      process.exitCode = 1;
    } else {
      out("No roles installed. Nothing to update.");
      if (jsonOutput) {
        writeJson({ updated: 0, upToDate: 0, failed: 0, roles: [] });
      }
    }
    return;
  }

  for (const entry of rolesToUpdate) {
    if (isLocalLockEntry(entry)) {
      skippedLocal++;
      out(
        `Skipped local role '${escapeForDisplay(entry.role)}' (edited in place at ${escapeForDisplay(entry.sourcePath)}; registries do not update local roles)`,
      );
      roleResults.push({
        role: entry.role,
        source: "local",
        sourcePath: entry.sourcePath,
        status: "skipped",
        reason: "local",
      });
      continue;
    }

    const registryConfig = sources.get(entry.registry);
    if (!registryConfig) {
      failures++;
      writeWarningLine(
        `Warning: registry '${escapeForDisplay(entry.registry)}' not found in config, skipping '${escapeForDisplay(entry.role)}'`,
      );
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        status: "failed",
        error: `registry '${entry.registry}' not found in config`,
      });
      continue;
    }

    progress.phaseStart("resolving", escapeForDisplay(entry.role));
    const outcome = await loadManifest(entry.registry, registryConfig);
    if (!outcome.ok) {
      failures++;
      progress.phaseFail("resolving", {
        asset: `${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}`,
        reason: escapeErrorForDisplay(outcome.error),
        attempt: 1,
        maxAttempts: 1,
      });
      writeWarningLine(
        `Warning: could not fetch registry '${escapeForDisplay(entry.registry)}': ${escapeErrorForDisplay(outcome.error)}. Check your network connection, or verify the registry URL with: rolebox registry list`,
      );
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        status: "failed",
        error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      });
      continue;
    }
    progress.phaseComplete("resolving");

    const manifest = outcome.manifest;
    const roleInfo = manifest.roles[entry.role];
    if (!roleInfo) {
      failures++;
      writeWarningLine(
        `Warning: role '${escapeForDisplay(entry.role)}' not found in registry '${escapeForDisplay(entry.registry)}', skipping`,
      );
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        status: "failed",
        error: `role '${entry.role}' not found in registry '${entry.registry}'`,
      });
      continue;
    }

    const latestVersion = roleInfo.version;

    if (compareVersions(latestVersion, entry.version) <= 0) {
      upToDate++;
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        status: "up-to-date",
      });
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
        writeWarningLine(
          `Warning: could not remove the previous version directory ${escapeForDisplay(placed.oldVersionRemovalFailed)}; remove it manually.`,
        );
      }
      if (placed.carriedOverModel) {
        out(
          `✓ Carried over configured model ${escapeForDisplay(placed.carriedOverModel.model)} to ${escapeForDisplay(entry.role)}@${escapeForDisplay(latestVersion)}`,
        );
      }

      const doneLabel = `${escapeForDisplay(entry.role)}@${escapeForDisplay(latestVersion)}`;
      if (!jsonOutput) {
        progress.phaseStart("done", doneLabel);
        progress.phaseComplete("done", doneLabel);
      }
      out(
        `✓ Updated ${escapeForDisplay(entry.role)} (${escapeForDisplay(entry.registry)}) from ${escapeForDisplay(entry.version)} to ${escapeForDisplay(latestVersion)}`,
      );
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        to: latestVersion,
        status: "updated",
        ...(placed.carriedOverModel !== undefined ? { carriedOverModel: placed.carriedOverModel } : {}),
        ...(placed.oldVersionRemovalFailed !== undefined
          ? { oldVersionRemovalFailed: placed.oldVersionRemovalFailed }
          : {}),
      });
      updated++;
    } catch (err) {
      failures++;
      writeWarningLine(
        `Warning: failed to update '${escapeForDisplay(entry.role)}': ${escapeErrorForDisplay(err)}`,
      );
      roleResults.push({
        role: entry.role,
        registry: entry.registry,
        from: entry.version,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const parts: string[] = [];
  if (updated > 0) parts.push(`Updated ${updated} roles`);
  if (upToDate > 0) parts.push(`${upToDate} already up to date`);
  if (skippedLocal > 0) parts.push(`${skippedLocal} local role(s) skipped`);
  if (parts.length > 0) out(parts.join(". ") + ".");
  if (updated > 0) {
    out("Run `rolebox sync` to deploy changes");
  }
  if (jsonOutput) {
    writeJson({
      updated,
      upToDate,
      failed: failures,
      ...(skippedLocal > 0 ? { skippedLocal } : {}),
      roles: roleResults,
    });
  }
  if (failures > 0) {
    process.exitCode = 1;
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
    json: {
      type: "boolean",
      description: "Output update results as JSON",
    },
  },
  async run({ args }) {
    await update(args.role, args.noCache ?? false, {
      quiet: args.quiet,
      verbose: args.verbose,
      noProgress: args.noProgress,
      json: args.json,
    });
  },
});
