/**
 * Pi sidecar path layout and confinement.
 *
 * The sidecar root lives at `<cwd>/.rolebox/pi-sessions`, is owner-private
 * (0700) and must be a real directory: symlinks in the root, in its ancestors
 * from cwd, or in the intermediate `.rolebox` directory are refused.
 *
 * @module
 */

import { chmod, lstat, mkdir } from "node:fs/promises";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  assertPathWithinRoot,
  assertSafeSessionId,
} from "./session-id.ts";

export const SIDECAR_DIR_NAME = ".rolebox/pi-sessions";
export const NOTIFY_DEDUP_FILE = "notify-dedup.json";

/**
 * Resolve the sidecar directory path.
 * Uses process.cwd()/.rolebox/pi-sessions by default.
 */
export function getSidecarDir(): string {
  return join(process.cwd(), SIDECAR_DIR_NAME);
}

/** Resolve the sidecar root and refuse symlinks in it or its path from cwd. */
export function resolveConfinedSidecarRoot(): string {
  const workspace = process.cwd();
  const root = assertPathWithinRoot(workspace, getSidecarDir());
  try {
    if (lstatSync(root).isSymbolicLink()) {
      throw new RangeError(
        `Path root ${JSON.stringify(root)} must not be a symbolic link`,
      );
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return root;
}

/**
 * Resolve the sidecar file path for a given session ID.
 *
 * Rejects ids containing path separators, `..`, or absolute-path syntax with
 * {@link InvalidSessionIdError}, and asserts the resolved path stays directly
 * inside the sidecar directory.
 */
export function getSidecarPath(sessionId: string): string {
  const safeId = assertSafeSessionId(sessionId);
  const root = resolveConfinedSidecarRoot();
  return assertPathWithinRoot(root, join(root, `${safeId}.jsonl`));
}

/**
 * Resolve the notify-dedup file path.
 */
export function getNotifyDedupPath(): string {
  const root = resolveConfinedSidecarRoot();
  return assertPathWithinRoot(root, join(root, NOTIFY_DEDUP_FILE));
}

/**
 * Resolve the system-prompt companion path for a session.
 * The effective system prompt (delivered via `--append-system-prompt`)
 * is persisted next to the child transcript so completed/failed children
 * can be inspected after the fact.
 */
export function getSystemPromptPath(sessionId: string): string {
  const safeId = assertSafeSessionId(sessionId);
  const root = resolveConfinedSidecarRoot();
  return assertPathWithinRoot(root, join(root, `${safeId}.systemprompt.txt`));
}

/**
 * Ensure the sidecar directory exists, is a real directory (never a symlink)
 * and is private to the owner.
 */
export async function ensureSidecarDir(): Promise<void> {
  const dir = resolveConfinedSidecarRoot();
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Pi sidecar directory is not a real directory: ${dir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      await chmod(dir, 0o700);
    } catch {
      // Best-effort permission tightening.
    }
  }
}

/**
 * Ensure the sidecar directory exists synchronously.
 */
export function ensureSidecarDirSync(): void {
  const dir = resolveConfinedSidecarRoot();
  try {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Pi sidecar directory is not a real directory: ${dir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission tightening.
    }
  }
}
