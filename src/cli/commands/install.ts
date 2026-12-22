import { defineCommand } from "citty";
import { loadConfig, loadLock, addToLock, findInLock } from "../config.ts";
import { pickRegistryAndRole } from "../pick.ts";
import { fetchRegistryManifest, resolveVersion } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay, sanitizeErrorForDisplay } from "../display-safety.ts";
import { installVerifiedRole } from "../install-role.ts";
import { DownloadProgress } from "../download-progress.ts";
import { getRolePath } from "../paths.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import { findRegistry, effectiveRegistries, resolveRoleSource } from "../sources.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import {
  assertInteractiveContext,
  realPrompts,
  type PromptApi,
} from "../support/prompt.ts";
import type { ResolvedRegistry } from "../sources.ts";
import type { LockEntry, RegistryManifest } from "../types.ts";

export interface InstallOptions {
  registry?: string;     // registry name (defaults to first default registry)
  version?: string;      // specific version
  quiet?: boolean;       // suppress non-error output
  verbose?: boolean;     // emit per-phase detail
  noProgress?: boolean;  // force degraded line-based progress
  noCache?: boolean;     // bypass registry manifest cache
  json?: boolean;        // emit a machine-readable result document
}

function installedPathFor(registry: string, roleId: string, version: string): string | undefined {
  try {
    return getRolePath(registry, roleId, version);
  } catch {
    return undefined;
  }
}

// Specifier parsing lives in ../role-spec.ts so every command shares it; it is
// re-exported here for callers that import it from this module.
export { parseRoleSpec } from "../role-spec.ts";

/**
 * Interactive flow for `rolebox install` without a role specifier: pick a
 * registry and role, confirm, then install. Returns true when an install was
 * performed, false when the user cancelled (or nothing was installed).
 * `prompts` is injectable for tests; production callers use real clack.
 */
export async function installInteractive(prompts: PromptApi = realPrompts): Promise<boolean> {
  assertInteractiveContext(
    "install",
    "Pass a role specifier explicitly, e.g. `rolebox install software-architect`.",
  );

  prompts.intro("rolebox install");
  const picked = await pickRegistryAndRole(undefined, prompts);
  if (!picked) {
    prompts.cancel("Operation cancelled.");
    return false;
  }

  const spec = picked.registry ? `${picked.registry}:${picked.roleId}` : picked.roleId;
  const confirmed = await prompts.confirm({
    message: `Install ${escapeForDisplay(picked.roleId)}?`,
  });
  if (prompts.isCancel(confirmed) || !confirmed) {
    prompts.cancel("Operation cancelled.");
    return false;
  }

  prompts.outro("Installing…");
  await install(spec);
  return true;
}

/**
 * Install a role from a registry.
 */
export async function install(spec: string, opts: InstallOptions = {}): Promise<void> {
  const jsonOutput = opts.json === true;
  const progress = new DownloadProgress({
    quiet: opts.quiet || jsonOutput,
    verbose: opts.verbose,
    noProgress: opts.noProgress,
    ...(jsonOutput ? { write: () => {} } : {}),
  });
  const out = (msg: string) => { if (!opts.quiet && !jsonOutput) writeStdoutLine(msg); };

  // 1. Parse role spec
  const parsed = parseRoleSpec(spec);
  if (parsed.version !== undefined && parsed.version.trim() === "") {
    throw new Error("Version specifier after '@' cannot be empty.");
  }
  // Errors/progress show the user-provided spec in a display-safe form: a
  // URL-shaped spec is split by parseRoleSpec, and a fragment alone could no
  // longer be recognized as containing URL userinfo.
  const roleLabel = displayRoleSpecPart(spec, parsed.roleId);

  const flagRegistry = opts.registry?.trim();
  if (opts.registry !== undefined && flagRegistry === "") {
    throw new Error("Registry name cannot be empty");
  }
  if (flagRegistry && parsed.registry && flagRegistry !== parsed.registry) {
    throw new Error(
      `Conflicting registry selection: the role spec names '${displayRoleSpecPart(spec, parsed.registry)}' but --registry/--source selects '${escapeForDisplay(flagRegistry)}'.`,
    );
  }
  const selectedRegistry = parsed.registry ?? (flagRegistry || undefined);

  // 2. Load config to find the configured sources
  const config = loadConfig();

  // 3. Resolve the source and its manifest. An explicit `registry:role` spec or
  //    `--registry` pins one source; an unprefixed spec checks every configured
  //    source in resolution order and refuses to guess when several publish the
  //    role.
  progress.phaseStart("resolving", roleLabel);

  let source: ResolvedRegistry;
  let manifest: RegistryManifest;

  if (selectedRegistry) {
    const found = findRegistry(config, selectedRegistry);
    if (!found) {
      const configured = effectiveRegistries(config).map((r) => escapeForDisplay(r.name)).join(", ") || "(none)";
      const registryLabel = parsed.registry
        ? displayRoleSpecPart(spec, parsed.registry)
        : escapeForDisplay(selectedRegistry);
      throw new Error(`Registry '${registryLabel}' not found. Configured registries: ${configured}`);
    }
    source = found;
    try {
      manifest = await fetchRegistryManifest(
        source,
        source.ref,
        opts.noCache ? { noCache: true } : undefined,
      );
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
  } else {
    if (effectiveRegistries(config).length === 0) {
      throw new Error("No registries configured. Run 'rolebox registry add' to add one.");
    }

    const lookup = await resolveRoleSource(parsed.roleId, config, {
      fetchManifest: fetchRegistryManifest,
      noCache: opts.noCache,
    });

    if (lookup.matches.length === 0) {
      if (lookup.failures.length > 0 && lookup.searched.length === 0) {
        // Every source failed: the role is unknown, not absent.
        throw new Error(
          `role "${roleLabel}" not found: no configured registry could be reached (${lookup.failures.map((f) => `${escapeForDisplay(f.registry.name)}: ${escapeForDisplay(f.message)}`).join(", ")})`,
        );
      }
      const unreachable = lookup.failures
        .map((f) => `${escapeForDisplay(f.registry.name)} (${escapeForDisplay(f.message)})`)
        .join(", ");
      const suffix = unreachable ? `; could not reach: ${unreachable}` : "";
      throw new Error(
        `role "${roleLabel}" not found in any configured registry (searched: ${lookup.searched.map(escapeForDisplay).join(", ")})${suffix}`,
      );
    }

    if (lookup.matches.length > 1) {
      const candidates = lookup.matches.map(({ registry, manifest: candidateManifest }) => {
        const info = candidateManifest.roles[parsed.roleId];
        const versionPart = info?.version ? `@${escapeForDisplay(info.version)}` : "";
        return `${escapeForDisplay(registry.name)}:${escapeForDisplay(parsed.roleId)}${versionPart}`;
      });
      const example = formatRoleSpec({
        registry: lookup.matches[0]!.registry.name,
        roleId: parsed.roleId,
      });
      const unreachable = lookup.failures
        .map((f) => `${escapeForDisplay(f.registry.name)} (${escapeForDisplay(f.message)})`)
        .join(", ");
      const suffix = unreachable ? `; sources that could not be checked: ${unreachable}` : "";
      throw new Error(
        `Role '${roleLabel}' is published by multiple sources: ${candidates.join(", ")}. Choose one explicitly, for example 'rolebox install ${escapeForDisplay(example)}' or pass --registry <source>${suffix}.`,
      );
    }

    // A source that could not be reached is skipped, never silently: another
    // source may answer, but the reason the earlier one did not belongs in the
    // output. The no-match path above names the same sources in its error.
    for (const failure of lookup.failures) {
      writeWarningLine(
        `Warning: could not fetch registry "${escapeForDisplay(failure.registry.name)}": ${escapeForDisplay(failure.message)}`,
      );
    }

    source = lookup.matches[0]!.registry;
    manifest = lookup.matches[0]!.manifest;
  }

  const registryName = source.name;

  // 4. Resolve version. The manifest that proved the role exists is reused —
  //    the source is never fetched twice.
  let version: string;
  if (parsed.version) {
    version = parsed.version;
    // Verify the role exists in manifest
    if (!manifest.roles[parsed.roleId]) {
      throw new Error(`role "${roleLabel}" not found in registry "${escapeForDisplay(registryName)}"`);
    }
  } else {
    try {
      version = resolveVersion(manifest, parsed.roleId);
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
  }
  progress.phaseComplete("resolving");

  // 5. Check lock file — if this source already provides the same version,
  //    print and exit. A copy installed from another source is a different
  //    install and is not treated as satisfying this request.
  const existing = findInLock(parsed.roleId, registryName);
  if (existing && existing.version === version) {
    if (jsonOutput) {
      const installedPath = installedPathFor(registryName, parsed.roleId, version);
      writeJson({
        role: parsed.roleId,
        registry: registryName,
        version,
        ...(installedPath !== undefined ? { path: installedPath } : {}),
        status: "already-installed",
        integrity: existing.integrity,
      });
      return;
    }
    out(`Role "${roleLabel}@${escapeForDisplay(version)}" is already installed from ${escapeForDisplay(existing.registry)}`);
    return;
  }

  // 6. Download + verify + place through the shared install transaction. The
  //    previously-installed version is not touched until the new artifact is
  //    verified, then swapped with rollback; the old version directory is
  //    removed only after success.
  const roleInfo = manifest.roles[parsed.roleId];
  const placed = await installVerifiedRole({
    registry: source,
    registryName,
    roleId: parsed.roleId,
    version,
    expectedIntegrity: roleInfo?.integrity,
    archivePath: roleInfo?.archive,
    existing,
    progress,
    operation: "install",
  });

  if (opts.verbose && !roleInfo?.integrity && !jsonOutput) {
    out(
      `Computed integrity for ${roleLabel}@${escapeForDisplay(version)} (no expected value in manifest): ${escapeForDisplay(placed.integrity)}`,
    );
  }
  if (placed.oldVersionRemovalFailed) {
    writeWarningLine(
      `Warning: could not remove the previous version directory ${escapeForDisplay(placed.oldVersionRemovalFailed)}; remove it manually.`,
    );
  }

  // 7. Print success
  const installedLabel = `${roleLabel}@${escapeForDisplay(version)}`;
  if (!jsonOutput) {
    progress.phaseStart("done", installedLabel);
    progress.phaseComplete("done", installedLabel);
    out(`✓ Installed ${roleLabel}@${escapeForDisplay(version)} from ${escapeForDisplay(registryName)}`);
  }

  if (jsonOutput) {
    writeJson({
      role: parsed.roleId,
      registry: registryName,
      version,
      path: placed.targetDir,
      status: "installed",
      integrity: placed.integrity,
      ...(roleInfo?.integrity !== undefined ? { expectedIntegrity: roleInfo.integrity } : {}),
      ...(placed.carriedOverModel !== undefined ? { carriedOverModel: placed.carriedOverModel } : {}),
      ...(placed.oldVersionRemovalFailed !== undefined
        ? { oldVersionRemovalFailed: placed.oldVersionRemovalFailed }
        : {}),
    });
    return;
  }

  // 8. Print hint
  out(`Run \`rolebox sync\` to deploy`);

}

export default defineCommand({
  meta: {
    name: "install",
    description: "Install a role from a registry",
  },
  args: {
    role: {
      type: "positional",
      description: "Role specifier (e.g. software-architect, my-reg:role@2.0.0). Omit for interactive selection",
      required: false,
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
    noCache: {
      type: "boolean",
      alias: ["no-cache"],
      description: "Bypass registry cache",
    },
    registry: {
      type: "string",
      alias: ["source"],
      description: "Select the source registry explicitly (same as registry:role)",
    },
    json: {
      type: "boolean",
      description: "Output the installed role result as JSON",
    },
  },
  async run({ args }) {
    const argsRecord = args as Record<string, unknown>;
    const registryArg =
      typeof argsRecord.registry === "string"
        ? argsRecord.registry
        : typeof argsRecord.source === "string"
          ? argsRecord.source
          : undefined;
    if (!args.role) {
      if (args.json) {
        throw new Error(
          "`rolebox install --json` requires an explicit role specifier so the JSON output stays machine-readable. Use `rolebox install <role> --json`.",
        );
      }
      if (registryArg !== undefined) {
        throw new Error("`--registry`/`--source` requires a role specifier.");
      }
      await installInteractive();
      return;
    }
    await install(args.role, {
      quiet: args.quiet,
      verbose: args.verbose,
      noProgress: args.noProgress,
      noCache: args.noCache,
      json: args.json,
      registry: registryArg,
    });
  },
});
