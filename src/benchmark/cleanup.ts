/**
 * Safe, bounded removal of private benchmark temporary/control trees.
 *
 * Role, preset and model materialization can leave read-only files and
 * directories (0400/0500/0000) inside a trial or control root, which a plain
 * recursive `rm` fails to remove. This helper restores owner permissions before
 * descending, never follows symbolic links and retries a bounded number of
 * times. Error messages stay generic: no path or environment value is ever
 * embedded, so callers can persist the failure diagnostics safely.
 */

import { chmod, lstat, opendir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export const BENCHMARK_REMOVE_MAX_DEPTH = 64;
export const BENCHMARK_REMOVE_MAX_ATTEMPTS = 3;
export const BENCHMARK_REMOVE_RETRY_DELAY_MS = 25;

export type BenchmarkCleanupFailureCode = "depth_exceeded" | "permission" | "io";

export class BenchmarkCleanupError extends Error {
  constructor(
    readonly code: BenchmarkCleanupFailureCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "BenchmarkCleanupError";
  }
}

export interface BenchmarkRemoveOptions {
  maxDepth?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}

const RETRYABLE_ERRNO = new Set(["EACCES", "EPERM", "EBUSY", "ENOTEMPTY", "EEXIST"]);
const PERMISSION_ERRNO = new Set(["EACCES", "EPERM"]);

function errnoOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function isMissing(error: unknown): boolean {
  return errnoOf(error) === "ENOENT";
}

function depthError(): BenchmarkCleanupError {
  return new BenchmarkCleanupError("depth_exceeded", "Benchmark cleanup exceeded its directory depth limit.");
}

/** Remove one entry without following links; missing entries already satisfy the outcome. */
async function removeEntry(path: string, maxDepth: number, depth: number): Promise<void> {
  if (depth > maxDepth) throw depthError();
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    try { await unlink(path); } catch (error) { if (!isMissing(error)) throw error; }
    return;
  }
  if (info.isDirectory()) {
    try { await chmod(path, 0o700); } catch (error) { if (!isMissing(error)) throw error; }
    let names: string[] = [];
    try {
      const handle = await opendir(path);
      try {
        for await (const entry of handle) names.push(entry.name);
      } finally {
        await handle.close().catch(() => {});
      }
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    names = names.sort();
    for (const name of names) await removeEntry(join(path, name), maxDepth, depth + 1);
    try {
      // A child's permission change or a racing writer may have re-locked the
      // directory; restore owner access once more before the final removal.
      await chmod(path, 0o700);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    try { await rmdir(path); } catch (error) { if (!isMissing(error)) throw error; }
    return;
  }
  if (info.isFile()) {
    try { await chmod(path, 0o600); } catch (error) { if (!isMissing(error)) throw error; }
  }
  try { await unlink(path); } catch (error) { if (!isMissing(error)) throw error; }
}

function normalizeLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => { setTimeout(resolve, milliseconds); });
}

function classifyFailure(error: unknown): BenchmarkCleanupError {
  if (error instanceof BenchmarkCleanupError) return error;
  const errno = errnoOf(error);
  if (errno !== undefined && PERMISSION_ERRNO.has(errno)) {
    return new BenchmarkCleanupError("permission", "Benchmark cleanup failed to remove a read-only entry.", { cause: error });
  }
  return new BenchmarkCleanupError("io", "Benchmark cleanup failed to remove a temporary tree.", { cause: error });
}

/**
 * Remove a private benchmark tree or file. Idempotent: a missing root is
 * success. Throws `BenchmarkCleanupError` on unrecoverable failure; the original
 * filesystem error is retained only as `cause`.
 */
export async function removeBenchmarkTree(root: string, options: BenchmarkRemoveOptions = {}): Promise<void> {
  const maxDepth = normalizeLimit(options.maxDepth, BENCHMARK_REMOVE_MAX_DEPTH, 0);
  const maxAttempts = normalizeLimit(options.maxAttempts, BENCHMARK_REMOVE_MAX_ATTEMPTS, 1);
  const retryDelayMs = normalizeLimit(options.retryDelayMs, BENCHMARK_REMOVE_RETRY_DELAY_MS, 0);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await removeEntry(root, maxDepth, 0);
      return;
    } catch (error) {
      if (error instanceof BenchmarkCleanupError && error.code === "depth_exceeded") throw error;
      if (isMissing(error)) return;
      const errno = errnoOf(error);
      if (errno !== undefined && !RETRYABLE_ERRNO.has(errno)) throw classifyFailure(error);
      lastError = error;
      if (attempt < maxAttempts) await delay(retryDelayMs);
    }
  }
  throw classifyFailure(lastError);
}
