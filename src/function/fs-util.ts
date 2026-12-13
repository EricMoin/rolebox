import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { uniqueTmpPath } from "../utils/tmp-path.ts";

// Compatibility re-export: the implementation now lives in utils so utils
// consumers do not depend upward on the function runtime.
export { uniqueTmpPath };

function isReplaceFallback(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EEXIST" || code === "EPERM";
}

/**
 * Rename a staged temp file over its target. POSIX rename replaces the target
 * atomically. Windows can refuse the replace with EEXIST/EPERM; only that
 * fallback unlinks the old target first, so POSIX never gets a missing-file
 * window.
 */
export function renameWithReplacementSync(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if (!isReplaceFallback(err)) throw err;
    try { rmSync(to, { force: true }); } catch { /* rename below surfaces the error */ }
    renameSync(from, to);
  }
}

/** Async variant of {@link renameWithReplacementSync}. */
export async function renameWithReplacement(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if (!isReplaceFallback(err)) throw err;
    await rm(to, { force: true }).catch(() => { /* rename below surfaces the error */ });
    await rename(from, to);
  }
}

/**
 * Atomically replace `target` with `content`: write a unique sibling `.tmp`
 * file and rename it over the target. Parent directories are created as
 * needed. Rename is atomic on POSIX, so readers never observe a partially
 * written file and the target never disappears between two syscalls.
 */
export function atomicWriteSync(target: string, content: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = uniqueTmpPath(target);
  try {
    writeFileSync(tmp, content, "utf-8");
    renameWithReplacementSync(tmp, target);
  } catch (err) {
    // Best-effort cleanup so a failed write never leaves an orphan `.tmp`
    try { rmSync(tmp, { force: true }); } catch { /* cleanup is best effort */ }
    throw err;
  }
}

/** Async variant of {@link atomicWriteSync}; filesystem calls stay async. */
export async function atomicWrite(target: string, content: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = uniqueTmpPath(target);
  try {
    await writeFile(tmp, content, "utf-8");
    await renameWithReplacement(tmp, target);
  } catch (err) {
    // Best-effort cleanup so a failed write never leaves an orphan `.tmp`
    await rm(tmp, { force: true }).catch(() => { /* cleanup is best effort */ });
    throw err;
  }
}
