/**
 * Discovery and scoped removal of saved benchmark run directories.
 *
 * A saved run directory is an immediate real (non-symlink) child of the
 * configured output directory containing a regular `benchmark.sqlite` file.
 * The baseline catalog (`baselines/`), hidden entries, files and symlinks are
 * never considered runs, so cleanup cannot remove unrelated content.
 *
 * @module
 */

import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { removeBenchmarkTree } from "./cleanup.ts";
import { summarizeBenchmarkRun, type BenchmarkRunSummary } from "./report.ts";
import { readBenchmarkRun } from "./store.ts";
import type { BenchmarkRunRecord } from "./types.ts";

export interface SavedBenchmarkRunValid {
  readonly id: string;
  readonly directory: string;
  readonly readable: true;
  readonly status: BenchmarkRunRecord["status"];
  readonly suiteId: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly plannedTrials: number;
  readonly recordedTrials: number;
  readonly candidateIds?: string[];
  readonly summary: BenchmarkRunSummary;
}

export interface SavedBenchmarkRunUnreadable {
  readonly id: string;
  readonly directory: string;
  readonly readable: false;
  readonly status: "unreadable";
  readonly error: string;
}

export type SavedBenchmarkRun = SavedBenchmarkRunValid | SavedBenchmarkRunUnreadable;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function compareIds(left: SavedBenchmarkRun, right: SavedBenchmarkRun): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function startedAtMs(entry: SavedBenchmarkRun): number {
  if (!entry.readable) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(entry.startedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareRuns(left: SavedBenchmarkRun, right: SavedBenchmarkRun): number {
  const leftTime = startedAtMs(left);
  const rightTime = startedAtMs(right);
  if (leftTime !== rightTime) return rightTime - leftTime;
  return compareIds(left, right);
}

async function readSavedRun(id: string, directory: string): Promise<SavedBenchmarkRun> {
  try {
    const record = readBenchmarkRun(directory);
    return {
      id,
      directory,
      readable: true,
      status: record.status,
      suiteId: record.suiteId,
      startedAt: record.startedAt,
      completedAt: record.completedAt ?? null,
      plannedTrials: record.plannedTrials,
      recordedTrials: record.trials.length,
      ...(record.candidates !== undefined
        ? { candidateIds: record.candidates.map((candidate) => candidate.id).sort() }
        : {}),
      summary: summarizeBenchmarkRun(record),
    };
  } catch (error) {
    return {
      id,
      directory,
      readable: false,
      status: "unreadable",
      error: errorMessage(error),
    };
  }
}

/**
 * List saved benchmark run directories under `outputDirectory`.
 *
 * A missing output directory is an empty list; a path that exists but is not a
 * directory is rejected instead of being treated as empty. The output root
 * itself may be a symlink to a directory, while child entries are still
 * required to be real directories.
 */
export async function listSavedBenchmarkRuns(outputDirectory: string): Promise<SavedBenchmarkRun[]> {
  const root = resolve(outputDirectory);
  let rootInfo;
  try {
    const entryInfo = await lstat(root);
    if (entryInfo.isSymbolicLink()) {
      try {
        rootInfo = await stat(root);
      } catch {
        throw new Error("Benchmark output path is not a directory");
      }
    } else {
      rootInfo = entryInfo;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!rootInfo.isDirectory()) {
    throw new Error("Benchmark output path is not a directory");
  }
  const entries = await readdir(root, { withFileTypes: true });
  const runs: SavedBenchmarkRun[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "baselines" || entry.name.startsWith(".")) continue;
    const directory = join(root, entry.name);
    if (!(await isRealDirectory(directory))) continue;
    if (!(await isRegularFile(join(directory, "benchmark.sqlite")))) continue;
    runs.push(await readSavedRun(entry.name, directory));
  }
  return runs.sort(compareRuns);
}

/**
 * Remove one saved run directory after re-checking that it is an immediate
 * real child of the output directory containing `benchmark.sqlite`.
 */
export async function removeSavedBenchmarkRun(
  outputDirectory: string,
  runDirectory: string,
): Promise<void> {
  const root = resolve(outputDirectory);
  const directory = resolve(runDirectory);
  const name = basename(directory);
  if (dirname(directory) !== root || name === "baselines" || name.startsWith(".")) {
    throw new Error("Refusing to remove a path outside the benchmark output directory");
  }
  if (!(await isRealDirectory(directory))) {
    throw new Error("Refusing to remove a path that is not a saved benchmark run directory");
  }
  if (!(await isRegularFile(join(directory, "benchmark.sqlite")))) {
    throw new Error("Refusing to remove a path that is not a saved benchmark run directory");
  }
  await removeBenchmarkTree(directory);
}
