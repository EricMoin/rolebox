/**
 * Read-only discovery of local roles in runtime-active rolebox locations.
 *
 * Two locations are active for a harness process:
 *   - each registered harness target's `rolebox/` directory, and
 *   - the current workspace's `rolebox/` directory (runtime prefers it).
 *
 * Directories with a `role.yaml` that are not registered as local lock entries
 * are reported as unmanaged local roles, except rolebox-generated
 * `<role>.backup-<timestamp>` `sync --relink` backups. Discovery never writes
 * to disk and never registers or mutates a discovered role.
 *
 * @module
 */

import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { getSyncTarget } from "./paths.ts";
import { loadLock } from "./config.ts";
import { isLocalLockEntry, localPathKey } from "./lock-entries.ts";
import { platformPathIds } from "../utils/platform-paths.ts";
import { isRoleboxSyncBackupName } from "../sync/role-links.ts";
import { isRealPathContained, isValidRoleId } from "../loader/validation.ts";
import { ROLE_YAML } from "../constants.ts";
import { samePath } from "../utils/paths.ts";
import type { LockFile } from "./types.ts";

export type RuntimeRoleRootKind = "harness" | "workspace";

export interface RuntimeRoleRoot {
  /** Harness target id, or "workspace". */
  readonly location: string;
  readonly locationKind: RuntimeRoleRootKind;
  /** Absolute rolebox directory (contains one directory per role). */
  readonly dir: string;
}

export interface DiscoveredLocalRole {
  readonly role: string;
  readonly source: "local";
  /** Absolute path to the authored role directory. */
  readonly sourcePath: string;
  /** Harness target id, or "workspace". */
  readonly location: string;
  readonly locationKind: RuntimeRoleRootKind;
  readonly managed: false;
}

function safeRealPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Whether two filesystem paths refer to the same existing location. */
export function pathsReferToSameLocation(a: string, b: string): boolean {
  const resolvedA = resolve(a);
  const resolvedB = resolve(b);
  if (samePath(resolvedA, resolvedB)) return true;
  const realA = safeRealPath(resolvedA);
  const realB = safeRealPath(resolvedB);
  return realA !== undefined && realB !== undefined && samePath(realA, realB);
}

/**
 * Canonical entry path that resolves symlinked parent directories (for example
 * `/tmp` on macOS) without following a symlink at the final path component.
 * Used for active-role detection, where a deployed symlink must not look like
 * the authored directory it points to.
 */
function canonicalEntryPath(path: string): string {
  const resolved = resolve(path);
  const parent = dirname(resolved);
  const realParent = safeRealPath(parent) ?? parent;
  return join(realParent, basename(resolved));
}

/** Whether two role-directory paths are the same entry, treating symlinks as distinct. */
export function rolePathsEqual(a: string, b: string): boolean {
  return samePath(canonicalEntryPath(a), canonicalEntryPath(b));
}

/** Whether `dir` is one of the configured harness sync-target rolebox roots. */
export function isHarnessRoleboxRoot(dir: string): boolean {
  return listRuntimeRoleRoots().some(
    (root) => root.locationKind === "harness" && pathsReferToSameLocation(root.dir, dir),
  );
}

/** The rolebox roots a harness process can load roles from for this cwd. */
export function listRuntimeRoleRoots(cwd: string = process.cwd()): RuntimeRoleRoot[] {
  const roots: RuntimeRoleRoot[] = [];
  const seen = new Set<string>();
  const add = (root: RuntimeRoleRoot): void => {
    const resolved = resolve(root.dir);
    const key = localPathKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ ...root, dir: resolved });
  };

  for (const id of platformPathIds()) {
    try {
      add({ location: id, locationKind: "harness", dir: getSyncTarget(id) });
    } catch {
      // Unknown/mocked target: nothing to discover for it.
    }
  }
  add({ location: "workspace", locationKind: "workspace", dir: join(cwd, "rolebox") });
  return roots;
}

function isRegularAuthoredRoleDir(roleDir: string): boolean {
  try {
    const stat = lstatSync(roleDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const yamlPath = join(roleDir, ROLE_YAML);
    return statSync(yamlPath).isFile() && isRealPathContained(roleDir, yamlPath);
  } catch {
    return false;
  }
}

/**
 * Discover unmanaged local roles in runtime-active locations.
 *
 * Registered local entries (matched by absolute source path) and deployed
 * symlinks are excluded. The result is deterministic: harness targets in
 * canonical order, then the workspace tree, each sorted by role ID.
 */
export function discoverUnmanagedLocalRoles(options: {
  lock?: LockFile;
  cwd?: string;
} = {}): DiscoveredLocalRole[] {
  const lock = options.lock ?? loadLock();
  const registeredPathKeys = new Set<string>();
  for (const entry of lock.roles) {
    if (!isLocalLockEntry(entry)) continue;
    registeredPathKeys.add(localPathKey(entry.sourcePath));
    const real = safeRealPath(entry.sourcePath);
    if (real !== undefined) registeredPathKeys.add(localPathKey(real));
  }

  const discovered: DiscoveredLocalRole[] = [];
  const seenPaths = new Set<string>();
  for (const root of listRuntimeRoleRoots(options.cwd)) {
    let names: string[];
    try {
      names = readdirSync(root.dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      // `sync --relink` backups are rolebox-owned copies beside the target, not
      // authored unmanaged roles; never report them as local roles.
      if (isRoleboxSyncBackupName(name) || !isValidRoleId(name)) continue;
      const sourcePath = resolve(join(root.dir, name));
      const pathKey = localPathKey(sourcePath);
      if (seenPaths.has(pathKey) || registeredPathKeys.has(pathKey)) continue;
      const real = safeRealPath(sourcePath);
      const realKey = real === undefined ? undefined : localPathKey(real);
      if (
        (realKey !== undefined && seenPaths.has(realKey)) ||
        (realKey !== undefined && registeredPathKeys.has(realKey))
      ) {
        continue;
      }
      if (!isRegularAuthoredRoleDir(sourcePath)) continue;
      seenPaths.add(pathKey);
      if (realKey !== undefined) seenPaths.add(realKey);
      discovered.push({
        role: name,
        source: "local",
        sourcePath,
        location: root.location,
        locationKind: root.locationKind,
        managed: false,
      });
    }
  }
  return discovered;
}

/** Discovered unmanaged copies of one role ID. */
export function findDiscoveredLocalRoles(
  roleId: string,
  options: { lock?: LockFile; cwd?: string } = {},
): DiscoveredLocalRole[] {
  return discoverUnmanagedLocalRoles(options).filter((role) => role.role === roleId);
}

/**
 * When `roleDir` is a direct child of a runtime-active rolebox directory,
 * return that active root. Harness targets are preferred over the generic
 * workspace shape when both describe the same path.
 */
export function findActiveRoleboxParent(
  roleDir: string,
  cwd: string = process.cwd(),
): RuntimeRoleRoot | undefined {
  const parent = resolve(dirname(resolve(roleDir)));
  for (const root of listRuntimeRoleRoots(cwd)) {
    if (root.locationKind !== "harness") continue;
    if (pathsReferToSameLocation(parent, root.dir)) return root;
  }
  if (basename(parent) === "rolebox" && existsSync(parent)) {
    return { location: "workspace", locationKind: "workspace", dir: parent };
  }
  return undefined;
}
