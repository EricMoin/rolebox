/**
 * Pure helpers for the two lock-entry source kinds.
 *
 * Kept free of filesystem/config imports so `config.ts`, discovery and
 * commands can share the same identity and display rules without cycles.
 *
 * @module
 */

import { resolve } from "node:path";
import { formatRoleSpec } from "./role-spec.ts";
import { toPosixPath } from "../utils/paths.ts";
import type {
  LocalLockEntry,
  LockEntry,
  RegistryLockEntry,
  RoleSourceKind,
} from "./types.ts";

/** Whether a lock entry points at a user-authored local role directory. */
export function isLocalLockEntry(entry: LockEntry): entry is LocalLockEntry {
  return entry.source === "local";
}

/** Whether a lock entry comes from a registry. */
export function isRegistryLockEntry(entry: LockEntry): entry is RegistryLockEntry {
  return entry.source !== "local";
}

/** The source kind of a lock entry. */
export function lockEntrySourceKind(entry: LockEntry): RoleSourceKind {
  return isLocalLockEntry(entry) ? "local" : "registry";
}

/** Short source label shown in messages: registry name or `local`. */
export function lockEntrySourceLabel(entry: LockEntry): string {
  return isLocalLockEntry(entry) ? "local" : entry.registry;
}

/**
 * A source-qualified selector for an entry. Registry entries keep the
 * historical `registry:role` form; local entries use `local:role`.
 */
export function formatLockEntrySelector(entry: LockEntry): string {
  return isLocalLockEntry(entry)
    ? `local:${entry.role}`
    : formatRoleSpec({ registry: entry.registry, roleId: entry.role });
}

/** Stable identity of one registered source copy. */
export function lockEntryIdentityKey(entry: LockEntry): string {
  return isLocalLockEntry(entry)
    ? `local\0${entry.role}`
    : `registry\0${entry.registry}\0${entry.role}`;
}

/** Normalize a local source path for equality checks. */
export function localPathKey(path: string): string {
  return toPosixPath(resolve(path));
}
