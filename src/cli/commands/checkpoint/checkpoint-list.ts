/**
 * Checkpoint list subcommand.
 *
 * Lists all active checkpoints across all tasks from the filesystem.
 * Displays in a table sorted by created_at (most recent first).
 *
 * @module
 */

import { defineCommand } from "citty";
import { resolveProjectRoot } from "../../fs-utils.ts";
import { bold, dim } from "../../format.ts";
import { escapeForDisplay } from "../../display-safety.ts";
import { formatDuration, formatTimestamp, truncateText } from "../../../utils/text-format.ts";
import { writeJson, writeStdoutLine } from "../../support/output.ts";
import { FileSystemCheckpointStore } from "../../../dispatch/checkpoint/checkpoint-store.ts";
import { DEFAULT_CHECKPOINT_TTL_MS } from "../../../dispatch/config.ts";

/**
 * Epoch milliseconds for a row's `created_at`, or `null` when it is missing,
 * non-ISO or otherwise unparseable.
 *
 * `created_at` is copied unvalidated out of parsed JSON, so every consumer has
 * to tolerate a malformed value instead of letting an `Invalid Date` reach the
 * sort comparator or a `toISOString()` call.
 */
function createdAtMs(createdAt: string | null): number | null {
  if (createdAt === null) return null;
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Trust-boundary coercion for a field copied out of unvalidated checkpoint
 * JSON.
 *
 * The canonical display helpers are typed `string` on purpose, so a value that
 * is not a non-empty string is replaced here instead of deep in the renderer:
 * `"-"` for fields with no other source, the file-derived task id for
 * `task_id`. `Date.parse` already tolerates every malformed `created_at`.
 */
function textField(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * Format a duration in ms to a human-readable relative time string.
 *
 * `dim("unknown")` when `created_at` (or the derived remaining time) is
 * unparseable, `dim("expired")` for a non-positive remaining time; otherwise a
 * one-line delegation to `formatDuration(…, "largest")`.
 */
function formatExpiresIn(createdAt: string | null, ttlMs: number): string {
  const created = createdAtMs(createdAt);
  if (created === null) return dim("unknown");
  const remaining = created + ttlMs - Date.now();
  if (!Number.isFinite(remaining)) return dim("unknown");
  if (remaining <= 0) return dim("expired");
  return formatDuration(remaining, "largest");
}

export const listCommand = defineCommand({
  meta: {
    name: "list",
    description: "List active checkpoints across all tasks",
  },
  args: {
    task: {
      type: "string",
      alias: ["t"],
      description: "Filter to a specific task ID",
    },
    json: {
      type: "boolean",
      description: "Output checkpoints as JSON",
    },
  },
  async run({ args }) {
    const projectDir = resolveProjectRoot(process.cwd());
    const store = new FileSystemCheckpointStore(projectDir);
    const taskFilter = typeof args.task === "string" && args.task.length > 0 ? args.task : undefined;
    const jsonOutput = args.json === true;
    const listing = await store.listRawCheckpointFiles({ taskId: taskFilter });

    if (!listing.directoryExists) {
      if (jsonOutput) {
        writeJson({ directoryExists: false, checkpoints: [] });
        return;
      }
      writeStdoutLine("No checkpoint directory found. No checkpoints exist.");
      return;
    }

    // Collect all checkpoint entries from all task files
    interface CheckpointRow {
      task_id: string;
      checkpoint_id: string;
      phase: string;
      completed: number;
      remaining: number;
      created_at: string | null;
      ttl_ms: number;
    }

    const rows: CheckpointRow[] = [];

    for (const file of listing.files) {
      const taskId = file.taskId;
      try {
        const entries = file.entries as Array<{
          task_id: string;
          checkpoint_id: string;
          phase: string;
          completed_items?: string[];
          remaining_items?: string[];
          created_at: string;
          ttl_ms: number;
        }>;

        for (const entry of entries) {
          rows.push({
            task_id: textField(entry.task_id, taskId),
            checkpoint_id: textField(entry.checkpoint_id, "-"),
            phase: textField(entry.phase, "-"),
            completed: Array.isArray(entry.completed_items) ? entry.completed_items.length : 0,
            remaining: Array.isArray(entry.remaining_items) ? entry.remaining_items.length : 0,
            created_at: typeof entry.created_at === "string" ? entry.created_at : null,
            ttl_ms: typeof entry.ttl_ms === "number" && Number.isFinite(entry.ttl_ms)
              ? entry.ttl_ms
              : DEFAULT_CHECKPOINT_TTL_MS,
          });
        }
      } catch {
        // Skip corrupt files
        continue;
      }
    }

    // Sort by created_at descending (most recent first). Rows whose created_at
    // cannot be parsed have no position in time and sort last, so a malformed
    // value can never produce a NaN comparator.
    rows.sort((a, b) => {
      const aMs = createdAtMs(a.created_at);
      const bMs = createdAtMs(b.created_at);
      if (aMs === null || bMs === null) {
        if (aMs === bMs) return 0;
        return aMs === null ? 1 : -1;
      }
      return bMs - aMs;
    });

    if (jsonOutput) {
      writeJson({
        directoryExists: true,
        checkpoints: rows.map((row) => ({
          taskId: row.task_id,
          checkpointId: row.checkpoint_id,
          phase: row.phase,
          completed: row.completed,
          remaining: row.remaining,
          createdAt: row.created_at,
          ttlMs: row.ttl_ms,
        })),
      });
      return;
    }

    if (rows.length === 0) {
      writeStdoutLine("No checkpoints found.");
      return;
    }

    // Render table
    writeStdoutLine(
      `  ${bold("Task ID".padEnd(20))} ${bold("CP ID".padEnd(22))} ${bold("Phase".padEnd(16))} ${bold("Done".padEnd(6))} ${bold("Rem".padEnd(6))} ${bold("Created".padEnd(20))} ${bold("Expires")}`,
    );
    writeStdoutLine(dim("  " + "\u2500".repeat(98)));

    for (const row of rows) {
      // Canonical total timestamp: a malformed created_at renders "unknown"
      // instead of throwing RangeError from toISOString().
      const created = formatTimestamp(row.created_at === null ? NaN : Date.parse(row.created_at));
      const expires = formatExpiresIn(row.created_at, row.ttl_ms);
      const taskId = escapeForDisplay(row.task_id);
      const checkpointId = escapeForDisplay(row.checkpoint_id);
      const phase = escapeForDisplay(row.phase);
      writeStdoutLine(
        `  ${dim(truncateText(taskId, 20).padEnd(20))} ${dim(truncateText(checkpointId, 22).padEnd(22))} ${truncateText(phase, 16).padEnd(16)} ${String(row.completed).padEnd(6)} ${String(row.remaining).padEnd(6)} ${created} ${expires}`,
      );
    }
  },
});
