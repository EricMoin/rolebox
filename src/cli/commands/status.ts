import { defineCommand } from "citty";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadLock, loadConfig, getConfigPath } from "../config.ts";
import {
  getSyncTarget,
  getRolePath,
  getTargetConfigDir,
  getTargetSkillsDir,
} from "../paths.ts";
import { fetchRegistryManifest } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay, redactUrlForDisplay } from "../display-safety.ts";
import { linkPointsAtPath } from "../fs-utils.ts";
import { formatRoleSpec } from "../role-spec.ts";
import {
  isLocalLockEntry,
  isRegistryLockEntry,
  localPathKey,
} from "../lock-entries.ts";
import {
  discoverUnmanagedLocalRoles,
  rolePathsEqual,
  type DiscoveredLocalRole,
} from "../local-roles.ts";
import { effectiveRegistries } from "../sources.ts";
import type { ResolvedRegistry } from "../sources.ts";
import { compareVersions, readPackageVersion } from "../support/version.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import {
  PLATFORM_REGISTRY,
  type PlatformDescriptor,
  type PlatformIntegration,
} from "../../platform/registry.ts";
import {
  bold,
  dim,
  green,
  yellow,
  red,
  cyan,
  SYM_OK,
  SYM_FAIL,
  SYM_WARN,
  SYM_ARROW,
  printHeader,
  printField,
  checkSymlink,
  listSymlinks,
  shortenPath,
} from "../format.ts";

interface TargetRoleStatus {
  role: string;
  source: "registry" | "local";
  managed: boolean;
  registry?: string;
  version?: string;
  sourcePath?: string;
  synced: boolean;
  symlinkValid: boolean;
  active?: boolean;
}

interface TargetStatus {
  target: string;
  label: string;
  present: boolean;
  syncTarget: string;
  roles: TargetRoleStatus[];
  syncedCount: number;
  totalCount: number;
  skillSymlinks: Array<{ name: string; valid: boolean }>;
  /**
   * Host integration/registration status, as declared by the platform
   * descriptor. `null` when the platform has no detectable mechanism.
   */
  integration: PlatformIntegration | null;
}

interface StatusRoleStatus {
  role: string;
  source: "registry" | "local";
  managed: boolean;
  registry?: string;
  version?: string;
  installedAt?: string;
  integrity?: string;
  sourcePath?: string;
  location?: string;
  synced: boolean;
  symlinkValid: boolean;
  active?: boolean;
}

interface StatusJson {
  version: string;
  config: { path: string; exists: boolean };
  registries: Array<{ name: string; url: string; ref?: string; default?: boolean; builtin?: boolean }>;
  roles: Array<StatusRoleStatus & { latestVersion?: string }>;
  targets: TargetStatus[];
  /** @deprecated Retained for backward compatibility — use `targets` instead. */
  opencode: {
    syncTarget: string;
    pluginRegistered: boolean;
    skillSymlinks: Array<{ name: string; valid: boolean }>;
  };
}

/**
 * Compute sync status for a single platform across all installed roles.
 * Purely descriptor-driven — knows nothing platform-specific.
 */
function computeTargetStatus(
  platform: PlatformDescriptor,
  lock: ReturnType<typeof loadLock>,
  discovered: readonly DiscoveredLocalRole[],
): TargetStatus {
  const syncTarget = getSyncTarget(platform.id);
  const present = existsSync(getTargetConfigDir(platform.id));

  const roles: TargetRoleStatus[] = lock.roles.map((entry) => {
    const linkPath = join(syncTarget, entry.role);
    if (isLocalLockEntry(entry)) {
      const sourcePath = entry.sourcePath;
      const active = rolePathsEqual(sourcePath, linkPath);
      const sym = checkSymlink(linkPath, entry.role);
      const isLink = sym.exists && sym.isSymlink;
      const pointsAtTarget = isLink && linkPointsAtPath(linkPath, sourcePath);
      return {
        role: entry.role,
        source: "local",
        managed: true,
        sourcePath,
        synced: active || pointsAtTarget,
        symlinkValid: !active && pointsAtTarget && sym.targetExists,
        ...(active ? { active: true } : {}),
      };
    }

    let rolePath: string | undefined;
    try {
      rolePath = getRolePath(entry.registry, entry.role, entry.version);
    } catch (err) {
      // A damaged lock can carry an unusable path segment; status still shows
      // the entry (escaped) instead of failing the whole report.
      rolePath = undefined;
      writeWarningLine(
        `Warning: cannot resolve the installed path for ${escapeForDisplay(entry.registry)}:${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}: ${escapeErrorForDisplay(err)}`,
      );
    }
    const sym = checkSymlink(linkPath, entry.role);
    const pointsAtTarget = rolePath !== undefined && linkPointsAtPath(linkPath, rolePath);
    const isLink = sym.exists && sym.isSymlink;
    return {
      role: entry.role,
      source: "registry",
      managed: true,
      registry: entry.registry,
      version: entry.version,
      synced: isLink && pointsAtTarget,
      symlinkValid: isLink && pointsAtTarget && sym.targetExists,
    };
  });

  for (const local of discovered) {
    if (local.locationKind !== "harness" || local.location !== platform.id) continue;
    roles.push({
      role: local.role,
      source: "local",
      managed: false,
      sourcePath: local.sourcePath,
      synced: true,
      symlinkValid: false,
      active: true,
    });
  }

  const skillSymlinks = listSymlinks(getTargetSkillsDir(platform.id), "rolebox--").map((s) => ({
    name: s.name,
    valid: s.isSymlink && s.targetExists,
  }));

  return {
    target: platform.id,
    label: platform.label,
    present,
    syncTarget,
    roles,
    syncedCount: roles.filter((r) => r.symlinkValid || r.active === true).length,
    totalCount: roles.length,
    skillSymlinks,
    integration: platform.detectIntegration(),
  };
}

export async function status(
  checkUpdates: boolean,
  jsonOutput: boolean,
  noCache = false,
): Promise<void> {

  const version = readPackageVersion();

  const config = loadConfig();
  const lock = loadLock();
  const configPath = getConfigPath();
  // Every source rolebox can resolve a role from: the built-in one plus whatever
  // the user added on top of it.
  const registries = effectiveRegistries(config);

  const discovered = discoverUnmanagedLocalRoles({ lock });

  // Compute sync status for EVERY registered platform (opencode, pi, dsh, and
  // any future harness) — the CLI iterates the registry rather than naming
  // targets. A role is only "deployed" relative to a specific tool, so each
  // registered platform is reported.
  const targetStatuses: TargetStatus[] = PLATFORM_REGISTRY.map((p) =>
    computeTargetStatus(p, lock, discovered),
  );
  const opencodeStatus = targetStatuses.find((t) => t.target === "opencode");

  // Top-level role identity list (registry/version/installedAt or local
  // sourcePath), enriched with host-neutral sync flags: a role counts as
  // synced/valid when ANY registered target reports it, not just opencode.
  const roleStatuses: StatusRoleStatus[] = [];
  for (const entry of lock.roles) {
    const perTarget = targetStatuses
      .map((t) =>
        t.roles.find((r) => {
          if (isLocalLockEntry(entry)) {
            return (
              r.source === "local" &&
              r.managed &&
              r.role === entry.role &&
              r.sourcePath !== undefined &&
              localPathKey(r.sourcePath) === localPathKey(entry.sourcePath)
            );
          }
          return r.source === "registry" && r.role === entry.role && r.registry === entry.registry;
        }),
      )
      .filter((r): r is TargetRoleStatus => r !== undefined);

    const synced = perTarget.some((r) => r.synced);
    const symlinkValid = perTarget.some((r) => r.symlinkValid);
    const active = perTarget.some((r) => r.active === true);

    if (isLocalLockEntry(entry)) {
      roleStatuses.push({
        role: entry.role,
        source: "local",
        managed: true,
        sourcePath: entry.sourcePath,
        ...(entry.installedAt !== undefined ? { installedAt: entry.installedAt } : {}),
        synced,
        symlinkValid,
        ...(active ? { active: true } : {}),
      });
    } else {
      roleStatuses.push({
        role: entry.role,
        source: "registry",
        managed: true,
        registry: entry.registry,
        version: entry.version,
        installedAt: entry.installedAt,
        integrity: entry.integrity,
        synced,
        symlinkValid,
      });
    }
  }
  for (const local of discovered) {
    const perTarget = targetStatuses
      .map((t) =>
        t.roles.find(
          (r) =>
            r.source === "local" &&
            !r.managed &&
            r.role === local.role &&
            r.sourcePath !== undefined &&
            localPathKey(r.sourcePath) === localPathKey(local.sourcePath),
        ),
      )
      .filter((r): r is TargetRoleStatus => r !== undefined);
    roleStatuses.push({
      role: local.role,
      source: "local",
      managed: false,
      sourcePath: local.sourcePath,
      location: local.location,
      synced: perTarget.some((r) => r.synced),
      symlinkValid: perTarget.some((r) => r.symlinkValid),
      active: true,
    });
  }

  let latestVersions: Record<string, string> = {};
  let updateCheckFailures = 0;
  if (checkUpdates) {
    const result = await fetchLatestVersions(
      registries,
      lock.roles.filter(isRegistryLockEntry).map((r) => ({ role: r.role, registry: r.registry })),
      noCache,
    );
    latestVersions = result.versions;
    updateCheckFailures = result.failures;
  }

  if (jsonOutput) {
    const output: StatusJson = {
      version,
      config: { path: configPath, exists: existsSync(configPath) },
      registries: registries.map((r) => ({ ...r, url: redactUrlForDisplay(r.url) })),
      roles: roleStatuses.map((r) => ({
        role: r.role,
        source: r.source,
        managed: r.managed,
        ...(r.registry !== undefined ? { registry: r.registry } : {}),
        ...(r.version !== undefined ? { version: r.version } : {}),
        ...(r.installedAt !== undefined ? { installedAt: r.installedAt } : {}),
        ...(r.integrity !== undefined ? { integrity: r.integrity } : {}),
        ...(r.sourcePath !== undefined ? { sourcePath: r.sourcePath } : {}),
        ...(r.location !== undefined ? { location: r.location } : {}),
        synced: r.synced,
        symlinkValid: r.symlinkValid,
        ...(r.active !== undefined ? { active: r.active } : {}),
        ...(r.source === "registry" && r.registry && latestVersions[roleIdentity(r.registry, r.role)]
          ? { latestVersion: latestVersions[roleIdentity(r.registry, r.role)] }
          : {}),
      })),
      targets: targetStatuses,
      opencode: {
        syncTarget: opencodeStatus?.syncTarget ?? "",
        pluginRegistered: opencodeStatus?.integration?.registered ?? false,
        skillSymlinks: opencodeStatus?.skillSymlinks ?? [],
      },
    };
    writeJson(output);
    if (checkUpdates && updateCheckFailures > 0) {
      process.exitCode = 1;
    }
    return;
  }

  // Header
  writeStdoutLine("");
  writeStdoutLine(`${bold("Rolebox")} ${dim("v" + version)}`);

  // Configuration
  printHeader("Configuration");
  printField("Config", escapeForDisplay(shortenPath(configPath)));
  printField(
    "Registries",
    registries
      .map((r) => escapeForDisplay(r.name) + (r.default ? dim(" (default)") : ""))
      .join(", "),
  );

  // Installed Roles
  printHeader("Installed Roles");

  if (roleStatuses.length === 0) {
    writeStdoutLine(`  ${dim("No roles installed. Run")} ${cyan("rolebox install <role>")} ${dim("to get started.")}`);
  } else {
    for (const role of roleStatuses) {
      const active = role.active === true;
      const statusIcon = role.symlinkValid || active
        ? green(SYM_OK)
        : role.synced
          ? yellow(SYM_WARN)
          : red(SYM_FAIL);
      const syncLabel = active
        ? green("active")
        : role.symlinkValid
          ? green("synced")
          : role.synced
            ? yellow("broken link")
            : dim("not synced");

      const namePart = escapeForDisplay(role.role).padEnd(24);
      if (role.source === "local") {
        const versionPart = escapeForDisplay("local").padEnd(8);
        const sourcePart = role.managed
          ? dim("(local)")
          : dim(`(local, unmanaged: ${escapeForDisplay(role.location ?? "local")})`);
        let line = `  ${statusIcon} ${namePart} ${versionPart} ${sourcePart}  ${dim(SYM_ARROW)} ${syncLabel}`;
        if (role.sourcePath !== undefined) {
          line += `  ${dim(escapeForDisplay(shortenPath(role.sourcePath)))}`;
        }
        writeStdoutLine(line);
        continue;
      }

      const versionPart = escapeForDisplay(role.version ?? "").padEnd(8);
      const registryPart = dim(`(${escapeForDisplay(role.registry ?? "")})`);

      let line = `  ${statusIcon} ${namePart} ${versionPart} ${registryPart}  ${dim(SYM_ARROW)} ${syncLabel}`;

      const latest =
        role.registry !== undefined
          ? latestVersions[roleIdentity(role.registry, role.role)]
          : undefined;
      if (checkUpdates && latest && role.version) {
        if (compareVersions(latest, role.version) > 0) {
          line += `  ${yellow("↑ " + escapeForDisplay(latest) + " available")}`;
        }
      }

      writeStdoutLine(line);
    }
  }

  // Sync Targets — one section per registered platform. Fully registry-driven:
  // a new harness appears here automatically, with its own integration line.
  for (const ts of targetStatuses) {
    printHeader(`${ts.label} Integration${ts.present ? "" : dim(" (not detected)")}`);

    // Integration/registration line — rendered generically from whatever the
    // platform descriptor reports. Platforms with no detectable mechanism
    // (integration === null) simply omit this line rather than guessing.
    if (ts.integration) {
      printField(
        escapeForDisplay(ts.integration.mechanism),
        ts.integration.registered
          ? `${green(SYM_OK)} ${escapeForDisplay(ts.integration.detail)}`
          : `${red(SYM_FAIL)} ${red(escapeForDisplay(ts.integration.detail))}`,
      );
    }

    printField("Sync target", escapeForDisplay(shortenPath(ts.syncTarget)));

    if (ts.totalCount > 0) {
      const syncSummary = ts.syncedCount === ts.totalCount
        ? green(`${ts.syncedCount}/${ts.totalCount} roles`)
        : (ts.syncedCount === 0 ? dim(`${ts.syncedCount}/${ts.totalCount} roles`) : yellow(`${ts.syncedCount}/${ts.totalCount} roles`));
      printField("Synced", syncSummary);
    }

    // Skill Symlinks for this target
    if (ts.skillSymlinks.length > 0) {
      const broken = ts.skillSymlinks.filter((s) => !s.valid);
      const valid = ts.skillSymlinks.filter((s) => s.valid);
      writeStdoutLine(`  ${dim("Skill symlinks")} ${dim(`(${ts.skillSymlinks.length}):`)}`);
      if (broken.length === 0) {
        writeStdoutLine(`    ${green(SYM_OK)} ${green("all valid")}`);
      } else {
        writeStdoutLine(`    ${green(SYM_OK)} ${valid.length} valid`);
        for (const b of broken) {
          writeStdoutLine(`    ${red(SYM_FAIL)} ${escapeForDisplay(b.name)} ${red("(broken)")}`);
        }
      }
    }
  }

  // Hints — also registry-driven.
  const hints: string[] = [];
  for (const ts of targetStatuses) {
    // Only nag about targets that are actually in use: the tool is detected, or
    // at least one role is already synced to it.
    const relevant = ts.present || ts.syncedCount > 0;
    if (!relevant) continue;
    const unsyncedCount = ts.roles.filter((r) => !r.synced).length;
    if (unsyncedCount > 0) {
      hints.push(`Run ${cyan(`rolebox sync ${ts.target}`)} to sync ${unsyncedCount} unsynced role(s) to ${ts.label}.`);
    }
    // Surface the platform's own registration hint when detected but unregistered.
    if (ts.present && ts.integration && !ts.integration.registered && ts.integration.hint) {
      hints.push(escapeForDisplay(ts.integration.hint));
    }
  }

  if (hints.length > 0) {
    writeStdoutLine("");
    for (const hint of hints) {
      writeStdoutLine(`  ${yellow(SYM_WARN)} ${hint}`);
    }
  }

  writeStdoutLine("");
  if (checkUpdates && updateCheckFailures > 0) {
    process.exitCode = 1;
  }
}

// ── Helpers ──────────────────────────────────────────────────────

function roleIdentity(registry: string, role: string): string {
  return formatRoleSpec({ registry, roleId: role });
}

async function fetchLatestVersions(
  registries: ResolvedRegistry[],
  roles: Array<{ role: string; registry: string }>,
  noCache: boolean,
): Promise<{ versions: Record<string, string>; failures: number }> {
  const versions: Record<string, string> = {};
  const registryMap = new Map(registries.map((r) => [r.name, r]));
  let failures = 0;

  const registryNames = [...new Set(roles.map((r) => r.registry))];

  // Fetch configured registries concurrently, then consume the results in
  // deterministic first-appearance order for warnings and failure counts.
  type RegistryOutcome =
    | { ok: true; manifest: Awaited<ReturnType<typeof fetchRegistryManifest>> }
    | { ok: false; missing: true }
    | { ok: false; missing: false; error: unknown };
  const pending = registryNames.map(async (registryName): Promise<RegistryOutcome> => {
    const reg = registryMap.get(registryName);
    if (!reg) return { ok: false, missing: true };
    try {
      return {
        ok: true,
        manifest: await fetchRegistryManifest(
          reg,
          reg.ref,
          noCache ? { noCache: true } : undefined,
        ),
      };
    } catch (error) {
      return { ok: false, missing: false, error };
    }
  });

  for (let index = 0; index < registryNames.length; index++) {
    const registryName = registryNames[index]!;
    const outcome = await pending[index]!;
    if (!outcome.ok) {
      failures++;
      if (outcome.missing) {
        writeWarningLine(
          `Warning: could not check registry '${escapeForDisplay(registryName)}' for role updates: source is not configured`,
        );
      } else {
        // The report is still printed, but the skipped check must be diagnosable
        // and the command exits non-zero.
        writeWarningLine(
          `Warning: could not check ${escapeForDisplay(registryName)} for role updates: ${escapeErrorForDisplay(outcome.error)}`,
        );
      }
      continue;
    }

    for (const role of roles) {
      if (role.registry !== registryName) continue;
      const roleManifest = outcome.manifest.roles[role.role];
      if (roleManifest) {
        versions[roleIdentity(role.registry, role.role)] = roleManifest.version;
      }
    }
  }

  return { versions, failures };
}

export default defineCommand({
  meta: {
    name: "status",
    description: "Show overall health and agent harness integration",
  },
  args: {
    checkUpdates: {
      type: "boolean",
      alias: ["u", "check-updates"],
      description: "Check for available updates",
    },
    noCache: {
      type: "boolean",
      alias: ["no-cache"],
      description: "Bypass registry cache when checking for updates",
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
  },
  async run({ args }) {
    await status(args.checkUpdates ?? false, args.json ?? false, args.noCache ?? false);
  },
});
