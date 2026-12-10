import { defineCommand } from "citty";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLock, loadConfig, getConfigPath } from "../config.ts";
import {
  getSyncTarget,
  getRolePath,
  getTargetConfigDir,
  getTargetSkillsDir,
} from "../paths.ts";
import { fetchRegistryManifest } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay, redactUrlForDisplay, stringifyJsonForDisplay } from "../display-safety.ts";
import { linkPointsAtPath } from "../fs-utils.ts";
import { formatRoleSpec } from "../role-spec.ts";
import { effectiveRegistries } from "../sources.ts";
import type { ResolvedRegistry } from "../sources.ts";
import { compareVersions } from "./update.ts";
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

interface TargetStatus {
  target: string;
  label: string;
  present: boolean;
  syncTarget: string;
  roles: Array<{ role: string; registry: string; version: string; synced: boolean; symlinkValid: boolean }>;
  syncedCount: number;
  totalCount: number;
  skillSymlinks: Array<{ name: string; valid: boolean }>;
  /**
   * Host integration/registration status, as declared by the platform
   * descriptor. `null` when the platform has no detectable mechanism.
   */
  integration: PlatformIntegration | null;
}

interface StatusJson {
  version: string;
  config: { path: string; exists: boolean };
  registries: Array<{ name: string; url: string; ref?: string; default?: boolean; builtin?: boolean }>;
  roles: Array<{
    role: string;
    registry: string;
    version: string;
    installedAt: string;
    synced: boolean;
    symlinkValid: boolean;
    latestVersion?: string;
  }>;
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
): TargetStatus {
  const syncTarget = getSyncTarget(platform.id);
  const present = existsSync(getTargetConfigDir(platform.id));

  const roles = lock.roles.map((entry) => {
    const linkPath = join(syncTarget, entry.role);
    let rolePath: string | undefined;
    try {
      rolePath = getRolePath(entry.registry, entry.role, entry.version);
    } catch (err) {
      // A damaged lock can carry an unusable path segment; status still shows
      // the entry (escaped) instead of failing the whole report.
      rolePath = undefined;
      console.warn(
        `Warning: cannot resolve the installed path for ${escapeForDisplay(entry.registry)}:${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}: ${escapeErrorForDisplay(err)}`,
      );
    }
    const sym = checkSymlink(linkPath, entry.role);
    const pointsAtTarget = rolePath !== undefined && linkPointsAtPath(linkPath, rolePath);
    const isLink = sym.exists && sym.isSymlink;
    return {
      role: entry.role,
      registry: entry.registry,
      version: entry.version,
      synced: isLink && pointsAtTarget,
      symlinkValid: isLink && pointsAtTarget && sym.targetExists,
    };
  });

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
    syncedCount: roles.filter((r) => r.symlinkValid).length,
    totalCount: roles.length,
    skillSymlinks,
    integration: platform.detectIntegration(),
  };
}

export async function status(checkUpdates: boolean, jsonOutput: boolean): Promise<void> {

  const pkg = JSON.parse(
    readFileSync(findPackageJson(), "utf-8"),
  ) as { version: string };

  const config = loadConfig();
  const lock = loadLock();
  const configPath = getConfigPath();
  // Every source rolebox can resolve a role from: the built-in one plus whatever
  // the user added on top of it.
  const registries = effectiveRegistries(config);

  // Compute sync status for EVERY registered platform (opencode, pi, dsh, and
  // any future harness) — the CLI iterates the registry rather than naming
  // targets. A role is only "deployed" relative to a specific tool, so each
  // registered platform is reported.
  const targetStatuses: TargetStatus[] = PLATFORM_REGISTRY.map((p) =>
    computeTargetStatus(p, lock),
  );
  const opencodeStatus = targetStatuses.find((t) => t.target === "opencode");

  // Top-level role identity list (registry/version/installedAt), enriched with
  // host-neutral sync flags: a role counts as synced/valid when ANY registered
  // target reports it, not just opencode.
  const roleStatuses = lock.roles.map((entry) => {
    const perTarget = targetStatuses
      .map((t) => t.roles.find((r) => r.role === entry.role && r.registry === entry.registry))
      .filter((r): r is { role: string; registry: string; version: string; synced: boolean; symlinkValid: boolean } => r !== undefined);
    return {
      ...entry,
      synced: perTarget.some((r) => r.synced),
      symlinkValid: perTarget.some((r) => r.symlinkValid),
    };
  });

  let latestVersions: Record<string, string> = {};
  if (checkUpdates) {
    latestVersions = await fetchLatestVersions(registries, lock.roles.map((r) => ({ role: r.role, registry: r.registry })));
  }

  if (jsonOutput) {
    const output: StatusJson = {
      version: pkg.version,
      config: { path: configPath, exists: existsSync(configPath) },
      registries: registries.map((r) => ({ ...r, url: redactUrlForDisplay(r.url) })),
      roles: roleStatuses.map((r) => ({
        role: r.role,
        registry: r.registry,
        version: r.version,
        installedAt: r.installedAt,
        synced: r.synced,
        symlinkValid: r.symlinkValid,
        ...(latestVersions[roleIdentity(r.registry, r.role)]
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
    console.log(stringifyJsonForDisplay(output));
    return;
  }

  // Header
  console.log("");
  console.log(`${bold("Rolebox")} ${dim("v" + pkg.version)}`);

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

  if (lock.roles.length === 0) {
    console.log(`  ${dim("No roles installed. Run")} ${cyan("rolebox install <role>")} ${dim("to get started.")}`);
  } else {
    for (const role of roleStatuses) {
      const statusIcon = role.symlinkValid ? SYM_OK : role.synced ? SYM_WARN : SYM_FAIL;
      const syncLabel = role.symlinkValid
        ? green("synced")
        : role.synced
          ? yellow("broken link")
          : dim("not synced");

      const namePart = escapeForDisplay(role.role).padEnd(24);
      const versionPart = escapeForDisplay(role.version).padEnd(8);
      const registryPart = dim(`(${escapeForDisplay(role.registry)})`);

      let line = `  ${statusIcon} ${namePart} ${versionPart} ${registryPart}  ${SYM_ARROW} ${syncLabel}`;

      const latest = latestVersions[roleIdentity(role.registry, role.role)];
      if (checkUpdates && latest) {
        if (compareVersions(latest, role.version) > 0) {
          line += `  ${yellow("↑ " + escapeForDisplay(latest) + " available")}`;
        }
      }

      console.log(line);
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
          ? `${SYM_OK} ${escapeForDisplay(ts.integration.detail)}`
          : `${SYM_FAIL} ${red(escapeForDisplay(ts.integration.detail))}`,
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
      console.log(`  ${dim("Skill symlinks")} ${dim(`(${ts.skillSymlinks.length}):`)}`);
      if (broken.length === 0) {
        console.log(`    ${SYM_OK} ${green("all valid")}`);
      } else {
        console.log(`    ${SYM_OK} ${valid.length} valid`);
        for (const b of broken) {
          console.log(`    ${SYM_FAIL} ${escapeForDisplay(b.name)} ${red("(broken)")}`);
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
    console.log("");
    for (const hint of hints) {
      console.log(`  ${SYM_WARN} ${hint}`);
    }
  }

  console.log("");
}

// ── Helpers ──────────────────────────────────────────────────────

function findPackageJson(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("Could not find package.json");
}

function roleIdentity(registry: string, role: string): string {
  return formatRoleSpec({ registry, roleId: role });
}

async function fetchLatestVersions(
  registries: ResolvedRegistry[],
  roles: Array<{ role: string; registry: string }>,
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const registryMap = new Map(registries.map((r) => [r.name, r]));

  const registriesToFetch = new Set(roles.map((r) => r.registry));

  for (const registryName of registriesToFetch) {
    const reg = registryMap.get(registryName);
    if (!reg) continue;

    try {
      const manifest = await fetchRegistryManifest(reg, reg.ref);
      for (const role of roles) {
        if (role.registry !== registryName) continue;
        const roleManifest = manifest.roles[role.role];
        if (roleManifest) {
          result[roleIdentity(role.registry, role.role)] = roleManifest.version;
        }
      }
    } catch (err) {
      // Non-fatal for the report, but the skipped check must be diagnosable.
      console.warn(`Warning: could not check ${escapeForDisplay(registryName)} for role updates: ${escapeErrorForDisplay(err)}`);
    }
  }

  return result;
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
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
  },
  async run({ args }) {
    await status(args.checkUpdates ?? false, args.json ?? false);
  },
});
