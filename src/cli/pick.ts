import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, loadLock } from "./config.ts";
import { isLocalLockEntry } from "./lock-entries.ts";
import { discoverUnmanagedLocalRoles } from "./local-roles.ts";
import { defaultRegistry, effectiveRegistries } from "./sources.ts";
import { fetchRegistryManifest } from "./registry-client.ts";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  formatUrlForDisplay,
  sanitizeErrorForDisplay,
} from "./display-safety.ts";
import { formatRoleSpec } from "./role-spec.ts";
import { getSyncTarget } from "./paths.ts";
import { PLATFORM_REGISTRY } from "../platform/registry.ts";
import { realPrompts } from "./support/prompt.ts";
import type { PromptApi } from "./support/prompt.ts";

export { assertInteractiveContext, realPrompts } from "./support/prompt.ts";
export type { PromptApi } from "./support/prompt.ts";

function isCancelled(value: unknown, prompts: PromptApi): value is symbol {
  return prompts.isCancel(value);
}

/**
 * Pick an installed role from the lock file.
 * Returns a composite `registry:roleId` spec, or null when the user cancels.
 */
export async function pickInstalledRole(
  message: string,
  prompts: PromptApi = realPrompts,
): Promise<string | null> {
  const lock = loadLock();
  const roles = lock.roles;

  if (roles.length === 0) {
    prompts.log.error("No roles installed. Run `rolebox install` first.");
    return null;
  }

  const picked = await prompts.select({
    message: escapeForDisplay(message),
    options: roles.map((entry) =>
      isLocalLockEntry(entry)
        ? {
            value: `local:${entry.role}`,
            label: `${escapeForDisplay(entry.role)} (local)`,
            hint: escapeForDisplay(entry.sourcePath),
          }
        : {
            value: formatRoleSpec({ registry: entry.registry, roleId: entry.role }),
            label: `${escapeForDisplay(entry.role)} (${escapeForDisplay(entry.registry)})`,
            hint: `${escapeForDisplay(entry.version)}`,
          },
    ),
    maxItems: 12,
  });

  return isCancelled(picked, prompts) ? null : (picked as string);
}

/**
 * Pick a role that is synced into a target harness directory (a symlink to an
 * installed role). Broken symlinks are skipped.
 * Returns the chosen roleId, or null when the user cancels.
 */
export async function pickSyncedRole(
  target: string,
  message: string,
  prompts: PromptApi = realPrompts,
): Promise<string | null> {
  const syncDir = getSyncTarget(target);
  const roles = new Set<string>();

  if (existsSync(syncDir)) {
    for (const entry of readdirSync(syncDir, { withFileTypes: true })) {
      const full = join(syncDir, entry.name);
      try {
        if (statSync(full).isDirectory()) roles.add(entry.name);
      } catch {
        // Broken symlink — skip it rather than offering a dead role.
      }
    }
  }

  const lock = loadLock();
  for (const entry of lock.roles) {
    if (!isLocalLockEntry(entry)) continue;
    if (existsSync(entry.sourcePath)) roles.add(entry.role);
  }
  for (const local of discoverUnmanagedLocalRoles({ lock })) {
    if (local.locationKind !== "workspace") continue;
    roles.add(local.role);
  }

  const offered = [...roles].sort();
  if (offered.length === 0) {
    prompts.log.error(
      `No roles synced to "${escapeForDisplay(target)}". Run \`rolebox sync ${escapeForDisplay(target)}\` first.`,
    );
    return null;
  }

  const picked = await prompts.select({
    message: escapeForDisplay(message),
    options: offered.map((role) => ({ value: role, label: escapeForDisplay(role) })),
    maxItems: 12,
  });

  return isCancelled(picked, prompts) ? null : (picked as string);
}

/**
 * Pick a sync target (host platform) from the platform registry.
 *
 * Choices are registry-driven (`PLATFORM_REGISTRY`) — never a hardcoded list,
 * so a newly registered harness appears automatically. When `role` is known,
 * targets where that role is already synced are surfaced first, so the user is
 * not led to a target where the caller would immediately fail with "no roles
 * synced"; if no target has the role (or no role was given), every valid
 * target is listed so the flow still works before the first sync.
 *
 * Returns the chosen target id, or null when the user cancels.
 */
export async function pickTarget(
  role: string | undefined,
  message: string,
  prompts: PromptApi = realPrompts,
): Promise<string | null> {
  const syncedIds = new Set(
    role
      ? PLATFORM_REGISTRY.filter((p) => existsSync(join(getSyncTarget(p.id), role))).map((p) => p.id)
      : [],
  );
  const candidates =
    syncedIds.size > 0
      ? PLATFORM_REGISTRY.filter((p) => syncedIds.has(p.id))
      : [...PLATFORM_REGISTRY];

  const picked = await prompts.select({
    message: escapeForDisplay(message),
    options: candidates.map((p) => ({
      value: p.id,
      label: escapeForDisplay(p.label),
      hint: role ? (syncedIds.has(p.id) ? "synced" : "not synced") : undefined,
    })),
    maxItems: PLATFORM_REGISTRY.length,
  });

  return isCancelled(picked, prompts) ? null : (picked as string);
}

/**
 * Interactive flow for `rolebox install` without a role spec: choose a
 * registry (only when more than one is configured) and then a role from that
 * registry's manifest.
 *
 * Returns a `{ registry?, roleId }` pair. With more than one effective source
 * the chosen registry is always included — even when it is the default — so
 * the explicit selection survives into a source-qualified install spec instead
 * of being re-resolved as an ambiguous bare role. Only a single effective
 * source omits `registry` so the resulting spec stays short (`roleId`).
 * Returns null when the user cancels.
 */
export async function pickRegistryAndRole(
  message = "Select a role to install:",
  prompts: PromptApi = realPrompts,
): Promise<{ registry?: string; roleId: string } | null> {
  const config = loadConfig();
  const registries = effectiveRegistries(config);
  if (registries.length === 0) {
    throw new Error("No registries configured. Run 'rolebox registry add' to add one.");
  }

  const defaultSource = defaultRegistry(config) ?? registries[0];

  let registry = defaultSource;
  if (registries.length > 1) {
    const picked = await prompts.select({
      message: "Select a registry:",
      options: registries.map((r) => ({
        value: r.name,
        label: escapeForDisplay(r.name),
        hint: formatUrlForDisplay(r.url),
      })),
      initialValue: registry.name,
      maxItems: 12,
    });
    if (isCancelled(picked, prompts)) return null;
    registry = registries.find((r) => r.name === picked) ?? registry;
  }

  const spinner = prompts.spinner();
  spinner.start(`Fetching roles from ${escapeForDisplay(registry.name)}…`);
  let manifest;
  try {
    manifest = await fetchRegistryManifest(registry, registry.ref);
  } catch (error) {
    spinner.stop("Fetch failed");
    throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
  }
  spinner.stop("Done");

  const entries = Object.entries(manifest.roles);
  if (entries.length === 0) {
    prompts.log.error(`Registry "${escapeForDisplay(registry.name)}" has no roles.`);
    return null;
  }

  const picked = await prompts.select({
    message: escapeForDisplay(message),
    options: entries.map(([roleId, info]) => ({
      value: roleId,
      label: escapeForDisplay(roleId),
      hint: [info.version, info.description].filter(Boolean).map(escapeForDisplay).join(" · ") || undefined,
    })),
    maxItems: 12,
  });
  if (isCancelled(picked, prompts)) return null;

  const roleId = picked as string;
  // With several effective sources, always qualify the registry — including
  // the default source — so install uses the source the user selected rather
  // than re-resolving a bare role that other sources may also publish.
  const registryNeeded = registries.length > 1;

  return { registry: registryNeeded ? registry.name : undefined, roleId };
}
