/**
 * Persistent parent-notification dedup set stored in the Pi sidecar directory
 * (`notify-dedup.json`), written atomically with private permissions.
 *
 * @module
 */

import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFile, atomicWriteFileSync } from "./sidecar-atomic.ts";
import {
  ensureSidecarDir,
  ensureSidecarDirSync,
  getNotifyDedupPath,
} from "./sidecar-paths.ts";

/**
 * Load the notification dedup set from disk.
 * Returns an empty Set if the file does not exist or is corrupt.
 */
export function loadNotifyDedup(): Set<string> {
  let filePath: string;
  try {
    filePath = getNotifyDedupPath();
  } catch {
    return new Set();
  }
  if (!existsSync(filePath)) return new Set();

  try {
    const raw = readFileSync(filePath, "utf-8");
    const data = JSON.parse(raw);
    if (Array.isArray(data)) {
      return new Set(data.filter((x): x is string => typeof x === "string"));
    }
  } catch {
    // Corrupt file — return empty Set.
  }
  return new Set();
}

/**
 * Persist the notification dedup set to disk.
 * Best-effort — never throws.
 */
export async function persistNotifyDedup(set: Set<string>): Promise<void> {
  try {
    await ensureSidecarDir();
    await atomicWriteFile(getNotifyDedupPath(), JSON.stringify([...set]));
  } catch {
    // Best-effort persistence.
  }
}

/**
 * Synchronously persist the notification dedup set to disk.
 * Used in process exit handlers where async operations may not complete.
 */
export function persistNotifyDedupSync(set: Set<string>): void {
  try {
    ensureSidecarDirSync();
    atomicWriteFileSync(getNotifyDedupPath(), JSON.stringify([...set]));
  } catch {
    // Best-effort persistence.
  }
}
