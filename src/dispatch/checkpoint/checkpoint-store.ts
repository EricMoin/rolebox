/**
 * FileSystemCheckpointStore — persistent checkpoint storage on disk.
 *
 * Stores checkpoint data as JSON arrays in `.rolebox/state/checkpoints/{task_id}.json`,
 * one array per task (supporting multiple checkpoints per task).
 *
 * Uses atomic unique-tmp writes (`uniqueTmpPath` + rename-over) and serializes
 * read-modify-write saves per task so concurrent saves never lose entries or
 * race on a shared temp path.
 *
 * NOTE: no built-in dispatch lifecycle path writes checkpoints today; this
 * store is the exported programmatic/CLI surface (`rolebox checkpoint list`,
 * `rolebox checkpoint clean`, monitor snapshots). `task_retry` therefore no
 * longer reads a checkpoint context it could never receive.
 */

import {
  mkdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renameWithReplacementSync, uniqueTmpPath } from "../../function/fs-util.ts";

import { logEvent } from "../../log/index.ts";
import { createSubLogger } from "../../logger.ts";
import type { CheckpointData, CheckpointStore } from "../types.checkpoint.ts";

/** Maximum checkpoints retained per task. Older entries are evicted (FIFO). */
export const MAX_CHECKPOINTS_PER_TASK = 100;

/** Options for a `FileSystemCheckpointStore.cleanupCheckpoints` pass. */
export interface CheckpointCleanupOptions {
  /**
   * Age threshold in milliseconds for expired cleanup. Ignored when `all` is
   * true; required otherwise.
   */
  readonly ttlMs?: number;
  /** Remove every checkpoint file regardless of age or validity. */
  readonly all?: boolean;
  /** Compute the result without making any filesystem changes. */
  readonly dryRun?: boolean;
}

/** Counts observed by a checkpoint cleanup pass. */
export interface CheckpointCleanupResult {
  /** Whether the checkpoints directory existed when the pass started. */
  readonly directoryExists: boolean;
  /** Number of `.json` checkpoint files found in the directory. */
  readonly filesScanned: number;
  /** Checkpoint entries selected for removal. */
  readonly matchedEntries: number;
  /** Checkpoint entries actually removed (would be removed for a dry run). */
  readonly removedEntries: number;
  /** Checkpoint files deleted entirely (would be deleted for a dry run). */
  readonly removedFiles: number;
  /** Checkpoint files rewritten to drop some entries. */
  readonly rewrittenFiles: number;
}

/** One checkpoint file's raw parsed entries for diagnostics/display listing. */
export interface RawCheckpointFile {
  /** Task id derived from the checkpoint file name. */
  readonly taskId: string;
  /** Parsed JSON array entries without structural filtering. */
  readonly entries: readonly unknown[];
}

/** Result of a lenient cross-task checkpoint file scan. */
export interface CheckpointFileListing {
  /** Whether the checkpoints directory existed. */
  readonly directoryExists: boolean;
  /** Readable `.json` files (corrupt/non-array files are skipped). */
  readonly files: readonly RawCheckpointFile[];
}

/** Serialize checkpoint file read-modify-write operations per task file. */
const checkpointLocks = new Map<string, Promise<void>>();
const log = createSubLogger("dispatch:checkpoint");

function withCheckpointLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const previous = checkpointLocks.get(filePath);
  let run: Promise<T>;
  if (previous === undefined) {
    // Run synchronously on the idle path so fire-and-forget deletes take
    // effect before an immediately following read.
    try {
      run = Promise.resolve(fn());
    } catch (error) {
      run = Promise.reject(error);
    }
  } else {
    run = previous.then(fn, fn);
  }
  const tail = run.then(() => {}, () => {});
  checkpointLocks.set(filePath, tail);
  void tail.finally(() => {
    if (checkpointLocks.get(filePath) === tail) checkpointLocks.delete(filePath);
  });
  return run;
}


function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Runtime validator for one checkpoint record read from disk. */
function isCheckpointData(value: unknown): value is CheckpointData {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.task_id !== "string" ||
    typeof record.checkpoint_id !== "string" ||
    typeof record.phase !== "string" ||
    !isStringArray(record.completed_items) ||
    !isStringArray(record.remaining_items) ||
    typeof record.created_at !== "string" ||
    Number.isNaN(new Date(record.created_at).getTime()) ||
    typeof record.ttl_ms !== "number" ||
    !Number.isFinite(record.ttl_ms)
  ) {
    return false;
  }
  if (record.metadata !== undefined) {
    if (typeof record.metadata !== "object" || record.metadata === null || Array.isArray(record.metadata)) {
      return false;
    }
  }
  return true;
}

type ParsedCheckpointFile =
  | { ok: true; entries: CheckpointData[]; rawCount: number; dropped: number }
  | { ok: false };

/** Parse a checkpoint JSON array, filtering entries with invalid structure. */
function parseCheckpointFile(raw: string): ParsedCheckpointFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(parsed)) return { ok: false };
  const entries: CheckpointData[] = [];
  for (const item of parsed) {
    if (isCheckpointData(item)) entries.push(item);
  }
  return {
    ok: true,
    entries,
    rawCount: parsed.length,
    dropped: parsed.length - entries.length,
  };
}

/** True for a synchronous Enoent error. */
function isEnoent(err: unknown): boolean {
  return isErrnoCode(err, "ENOENT");
}

// ── FileSystemCheckpointStore ──────────────────────────────────────────────

export class FileSystemCheckpointStore implements CheckpointStore {
  private directory: string;

  /**
   * @param directory  Base workspace directory (usually process.cwd()).
   *                   Checkpoints are stored under `.rolebox/state/checkpoints/`.
   */
  constructor(directory: string) {
    this.directory = directory;
  }

  // ── Public API ─────────────────────────────────────────────────────────

  /**
   * Append a checkpoint to the task's checkpoint array and persist to disk
   * atomically (tmp file + rename).
   */
  async saveCheckpoint(taskId: string, data: CheckpointData): Promise<void> {
    if (!isCheckpointData(data)) {
      throw new TypeError(`Invalid checkpoint data for task '${taskId}'`);
    }
    const dir = this.getCheckpointsDir();
    mkdirSync(dir, { recursive: true });

    const filePath = this.getCheckpointPath(taskId);
    await withCheckpointLock(filePath, async () => {
      let entries: CheckpointData[] = [];

      // Read existing entries. Only a missing file starts fresh; other IO
      // errors propagate instead of silently overwriting unknown data.
      try {
        const raw = await readFile(filePath, "utf-8");
        const parsed = parseCheckpointFile(raw);
        if (!parsed.ok) {
          // Isolate a structurally corrupt file instead of clobbering it.
          const quarantinePath = `${filePath}.corrupt-${Date.now()}`;
          try {
            renameSync(filePath, quarantinePath);
          } catch (err) {
            throw new Error(
              `Checkpoint file '${filePath}' is corrupt and could not be isolated: ${String(err)}`,
            );
          }
          log.warn("Isolated corrupt checkpoint file", { taskId, quarantinePath });
          entries = [];
        } else {
          entries = parsed.entries;
          if (parsed.dropped > 0) {
            log.warn("Dropped invalid checkpoint entries", {
              taskId,
              dropped: parsed.dropped,
              rawCount: parsed.rawCount,
            });
          }
        }
      } catch (err) {
        if (!isEnoent(err)) throw err;
        entries = [];
      }

      // Append the new checkpoint
      entries.push(data);
      // Evict oldest entries if over the cap (FIFO)
      if (entries.length > MAX_CHECKPOINTS_PER_TASK) {
        entries = entries.slice(-MAX_CHECKPOINTS_PER_TASK);
      }
      // Atomic unique-tmp write; rename replaces the target without a window.
      const tmp = uniqueTmpPath(filePath);
      try {
        await writeFile(tmp, JSON.stringify(entries, null, 2), { encoding: "utf-8", flag: "wx" });
        renameWithReplacementSync(tmp, filePath);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* best effort */ }
        throw err;
      }
    });
  }

  /**
   * Read all checkpoints for a task and return the most recent (by created_at),
   * or null if none exist.
   */
  async getLatestCheckpoint(taskId: string): Promise<CheckpointData | null> {
    const entries = await this._readAll(taskId);
    if (entries.length === 0) return null;

    // Sort descending by created_at
    entries.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );
    return entries[0];
  }

  /**
   * Read all checkpoints for a task, sorted by created_at (newest first).
   */
  async listCheckpoints(taskId: string): Promise<CheckpointData[]> {
    const entries = await this._readAll(taskId);
    entries.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );
    return entries;
  }

  /**
   * Scan checkpoint files leniently for the CLI list view: returns each file's
   * parsed array without validating entries, skips corrupt/non-array files,
   * filters by the file-derived task id, and never creates the directory.
   */
  async listRawCheckpointFiles(
    options: { taskId?: string } = {},
  ): Promise<CheckpointFileListing> {
    const dir = this.getCheckpointsDir();
    let files: string[];
    try {
      files = await readdir(dir);
    } catch (err) {
      return { directoryExists: !isEnoent(err), files: [] };
    }

    const records: RawCheckpointFile[] = [];
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      const taskId = file.slice(0, -".json".length);
      if (options.taskId !== undefined && taskId !== options.taskId) continue;
      try {
        const raw = await readFile(join(dir, file), "utf-8");
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) continue;
        records.push({ taskId, entries: parsed });
      } catch {
        // Skip corrupt or unreadable files.
      }
    }
    return { directoryExists: true, files: records };
  }

  /**
   * Delete the checkpoint file for a task.
   * No-op if the file does not exist; other filesystem failures propagate.
   */
  async deleteCheckpoint(taskId: string): Promise<void> {
    const filePath = this.getCheckpointPath(taskId);
    await withCheckpointLock(filePath, async () => {
      try {
        unlinkSync(filePath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
        // File does not exist — ignore
      }
    });
  }

  /**
   * Scan all checkpoint files, remove entries whose `created_at` is older
   * than `now - ttlMs` (the per-entry `ttl_ms` field is not consulted),
   * rewrite files that have remaining entries, and delete files that become
   * empty.
   *
   * @param ttlMs  Time-to-live in milliseconds. Entries older than
   *               (now - ttlMs) are removed. When ttlMs <= 0, all are expired.
   */
  async cleanupExpired(ttlMs: number): Promise<void> {
    await this.cleanupCheckpoints({ ttlMs });
  }

  /**
   * Run a checkpoint cleanup pass and report exactly what it removed. This is
   * the single owner of checkpoint parsing, expiry evaluation, file rewriting
   * and deletion; `cleanupExpired(ttlMs)` is the compatibility wrapper.
   *
   * With `all: true`, every `.json` checkpoint file is deleted regardless of
   * age or validity. With `dryRun: true`, no files or directory entries are
   * created, rewritten or removed.
   */
  async cleanupCheckpoints(
    options: CheckpointCleanupOptions = {},
  ): Promise<CheckpointCleanupResult> {
    const all = options.all === true;
    const dryRun = options.dryRun === true;
    const ttlMs = options.ttlMs;
    if (!all && ttlMs === undefined) {
      throw new TypeError("cleanupCheckpoints requires ttlMs when all is not true");
    }

    const dir = this.getCheckpointsDir();
    let taskFiles: string[];
    try {
      taskFiles = await readdir(dir);
    } catch {
      return {
        directoryExists: false,
        filesScanned: 0,
        matchedEntries: 0,
        removedEntries: 0,
        removedFiles: 0,
        rewrittenFiles: 0,
      };
    }

    const now = Date.now();
    const checkpointFiles = taskFiles.filter((f) => f.endsWith(".json"));
    let matchedEntries = 0;
    let removedEntries = 0;
    let removedFiles = 0;
    let rewrittenFiles = 0;

    for (const file of checkpointFiles) {
      const filePath = join(dir, file);
      const taskId = file.slice(0, -".json".length);
      try {
        await withCheckpointLock(filePath, async () => {
          if (all) {
            let rawCount = 0;
            let readMissing = false;
            try {
              const raw = await readFile(filePath, "utf-8");
              const parsed = parseCheckpointFile(raw);
              if (parsed.ok) rawCount = parsed.rawCount;
            } catch (err) {
              if (isEnoent(err)) {
                readMissing = true;
              } else {
                log.warn("Checkpoint file read failed", { taskId, error: String(err) });
              }
            }
            if (readMissing) return;
            matchedEntries += rawCount;
            if (dryRun) {
              removedEntries += rawCount;
              removedFiles++;
              return;
            }
            try {
              unlinkSync(filePath);
              removedEntries += rawCount;
              removedFiles++;
            } catch {
              // Ignore individual file failures; the count stays truthful.
            }
            return;
          }

          let raw: string;
          try {
            raw = await readFile(filePath, "utf-8");
          } catch (err) {
            if (!isEnoent(err)) {
              log.warn("Checkpoint file read failed", { taskId, error: String(err) });
            }
            return;
          }
          const parsed = parseCheckpointFile(raw);
          if (!parsed.ok) {
            log.warn("Skipping corrupt checkpoint file", { taskId });
            return;
          }

          // Filter out expired entries (already structurally validated above)
          const valid = parsed.entries.filter((e) => {
            const createdAt = new Date(e.created_at).getTime();
            return now - createdAt < ttlMs!;
          });
          const entriesToRemove = parsed.rawCount - valid.length;

          if (valid.length === 0) {
            // File is now empty — delete it
            matchedEntries += parsed.rawCount;
            if (dryRun) {
              removedEntries += parsed.rawCount;
              removedFiles++;
              return;
            }
            try {
              unlinkSync(filePath);
              removedEntries += parsed.rawCount;
              removedFiles++;
            } catch {
              // Ignore
            }
          } else if (entriesToRemove > 0) {
            // Some entries were removed or invalid — rewrite atomically.
            matchedEntries += entriesToRemove;
            if (dryRun) {
              removedEntries += entriesToRemove;
              rewrittenFiles++;
              return;
            }
            const tmp = uniqueTmpPath(filePath);
            try {
              await writeFile(tmp, JSON.stringify(valid, null, 2), { encoding: "utf-8", flag: "wx" });
              renameWithReplacementSync(tmp, filePath);
              removedEntries += entriesToRemove;
              rewrittenFiles++;
            } catch (err) {
              try { unlinkSync(tmp); } catch { /* best effort */ }
              logEvent("checkpoint.rewrite-failed", {
                taskId,
                error: String(err),
              });
            }
          }
          // else: all entries are still valid — no-op
        });
      } catch (err) {
        // One broken file must never abort cleanup of the remaining tasks.
        log.warn("Checkpoint cleanup failed for one file", { taskId, error: String(err) });
      }
    }

    return {
      directoryExists: true,
      filesScanned: checkpointFiles.length,
      matchedEntries,
      removedEntries,
      removedFiles,
      rewrittenFiles,
    };
  }

  /**
   * Build a human-readable retry context string from the latest checkpoint.
   * Returns null when no checkpoint exists.
   */
  async buildRetryContext(taskId: string): Promise<string | null> {
    const latest = await this.getLatestCheckpoint(taskId);
    if (!latest) return null;

    const completedBullets = latest.completed_items
      .map((item) => `- ${item}`)
      .join("\n");
    const remainingBullets = latest.remaining_items
      .map((item) => `- ${item}`)
      .join("\n");
    const metadataBlock =
      latest.metadata && Object.keys(latest.metadata).length > 0
        ? `\n### Metadata\n${JSON.stringify(latest.metadata, null, 2)}\n`
        : "";

    return [
      "## Checkpoint Resume Context",
      "",
      `**Phase:** ${latest.phase}`,
      `**Checkpoint ID:** ${latest.checkpoint_id}`,
      `**Created:** ${latest.created_at}`,
      "",
      "### Completed Items",
      completedBullets || "_(none)_",
      "",
      "### Remaining Items",
      remainingBullets || "_(none)_",
      "",
      metadataBlock ? metadataBlock.trim() : "",
      "---",
      "Resume from this checkpoint. Do NOT redo completed items.",
    ]
      .filter((line) => line !== "")
      .join("\n");
  }

  /**
   * Check if at least one checkpoint exists for the given task.
   * Returns false when no checkpoint file exists, the file is corrupt, or the array is empty.
   * Lighter than getLatestCheckpoint when only existence matters.
   */
  async hasCheckpoint(taskId: string): Promise<boolean> {
    const entries = await this._readAll(taskId);
    return entries.length > 0;
  }

  // ── Private ───────────────────────────────────────────────────────────

  /** Get the absolute path to the checkpoints directory. */
  private getCheckpointsDir(): string {
    return join(this.directory, ".rolebox", "state", "checkpoints");
  }

  /** Get the absolute path to a task's checkpoint file. */
  private getCheckpointPath(taskId: string): string {
    return join(this.getCheckpointsDir(), `${taskId}.json`);
  }

  /**
   * Read all checkpoint entries for a task from disk.
   * Returns an empty array if the file does not exist or is corrupt.
   */
  private async _readAll(taskId: string): Promise<CheckpointData[]> {
    const filePath = this.getCheckpointPath(taskId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch (err) {
      if (!isEnoent(err)) {
        log.warn("Checkpoint file read failed", { taskId, error: String(err) });
      }
      return [];
    }
    const parsed = parseCheckpointFile(raw);
    if (!parsed.ok) {
      log.warn("Skipping corrupt checkpoint file", { taskId });
      return [];
    }
    if (parsed.dropped > 0) {
      log.warn("Dropped invalid checkpoint entries", {
        taskId,
        dropped: parsed.dropped,
        rawCount: parsed.rawCount,
      });
    }
    return parsed.entries;
  }
}
