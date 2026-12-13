/**
 * Pi sidecar JSONL transcript operations: serialized append, bounded read,
 * cleanup, orphan scanning and retention pruning.
 *
 * Each child Pi process appends parsed JSON events to
 * `.rolebox/pi-sessions/{sessionId}.jsonl`; completed transcripts are retained
 * (bounded by mtime) for diagnosis and recovery rather than deleted at exit.
 *
 * @module
 */

import { appendFile, chmod, lstat, readFile, unlink } from "node:fs/promises";
import {
  existsSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import { createSubLogger } from "../../../../logger.ts";
import { isValidSessionId } from "./session-id.ts";
import {
  ensureSidecarDir,
  getSidecarPath,
  NOTIFY_DEDUP_FILE,
  resolveConfinedSidecarRoot,
} from "./sidecar-paths.ts";

const log = createSubLogger("pi-sidecar");

const MAX_SIDECAR_READ_BYTES = 64 * 1024 * 1024;

/**
 * Serial per-file append queues. Concurrent `appendFile` calls each open,
 * write and close independently on the libuv pool, so completion order — and
 * therefore JSONL line order — is not guaranteed without serialization.
 */
const appendQueues = new Map<string, Promise<void>>();

/**
 * Append a single JSON event to the session sidecar file.
 * Creates the directory and file if needed. Appends for the same file are
 * serialized in call order. Best-effort — never throws.
 */
export async function appendEvent(
  sessionId: string,
  event: unknown,
): Promise<boolean> {
  let filePath: string;
  let line: string;
  try {
    filePath = getSidecarPath(sessionId);
    line = JSON.stringify(event) + "\n";
  } catch (error) {
    log.warn("Failed to append Pi session sidecar event", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  const previous = appendQueues.get(filePath) ?? Promise.resolve();
  let succeeded = false;
  const current = previous
    .catch(() => {
      // A failed predecessor must not block subsequent appends.
    })
    .then(async () => {
      try {
        await ensureSidecarDir();
        let existing;
        try {
          existing = await lstat(filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (existing !== undefined) {
          if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new Error(`Pi sidecar path is not a regular file: ${filePath}`);
          }
          if (process.platform !== "win32" && (existing.mode & 0o077) !== 0) {
            try {
              await chmod(filePath, 0o600);
            } catch {
              // Best-effort permission tightening.
            }
          }
        }
        await appendFile(filePath, line, { encoding: "utf-8", mode: 0o600 });
        succeeded = true;
      } catch (error) {
        log.warn("Failed to append Pi session sidecar event", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  appendQueues.set(filePath, current);
  await current;
  if (appendQueues.get(filePath) === current) {
    appendQueues.delete(filePath);
  }
  return succeeded;
}

/**
 * Read all JSON lines from a session sidecar file.
 * Returns an array of parsed JSON objects, or null when the file is missing,
 * rejected (unsafe path, symlink/non-regular file, or larger than
 * {@link MAX_SIDECAR_READ_BYTES}), or cannot be read. Corrupt lines are
 * skipped; an unterminated trailing line is treated as an incomplete append
 * and dropped with a log entry.
 */
export async function readSession(
  sessionId: string,
): Promise<unknown[] | null> {
  const filePath = getSidecarPath(sessionId);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    log.warn("Failed to read Pi session sidecar", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    log.warn("Refusing to read Pi session sidecar that is not a regular file", {
      sessionId,
    });
    return null;
  }
  if (info.size > MAX_SIDECAR_READ_BYTES) {
    log.warn("Refusing to read oversized Pi session sidecar", {
      sessionId,
      size: info.size,
    });
    return null;
  }

  try {
    const raw = await readFile(filePath, "utf-8");
    const terminated = raw.endsWith("\n");
    const lines = raw.split("\n");
    const events: unknown[] = [];
    let corrupt = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.trim().length === 0) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        const isUnterminatedTail = !terminated && index === lines.length - 1;
        if (isUnterminatedTail) {
          log.debug("Ignoring incomplete trailing line in Pi session sidecar", {
            sessionId,
          });
        } else {
          corrupt++;
        }
      }
    }
    if (corrupt > 0) {
      log.warn("Skipped corrupt lines in Pi session sidecar", { sessionId, corrupt });
    }
    return events;
  } catch (error) {
    log.warn("Failed to read Pi session sidecar", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Delete the sidecar file for a session. Best-effort — never throws.
 *
 * NOTE: The process-session exit path no longer calls this — child
 * transcripts are retained for diagnosis/recovery and bounded by
 * {@link pruneSidecars}. This remains exported for explicit teardown
 * (e.g. tests, session deletion flows).
 */
export async function cleanup(sessionId: string): Promise<void> {
  try {
    await unlink(getSidecarPath(sessionId));
  } catch {
    // File may not exist or may already be cleaned up.
  }
}

// ── Orphan scanning ─────────────────────────────────────────────────────────

/**
 * List the retained sidecar session IDs found in the sidecar directory
 * (filename without `.jsonl`), excluding the notify-dedup file.
 *
 * Startup recovery treats every returned ID as an orphan candidate because
 * active child processes do not exist yet in that process. The directory is
 * confined to the sidecar root; scan failures return an empty list.
 */
export function scanOrphanedSessions(): string[] {
  let dir: string;
  try {
    dir = resolveConfinedSidecarRoot();
  } catch (error) {
    log.warn("Refusing to scan an unconfined Pi sidecar directory", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
  if (!existsSync(dir)) return [];

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    log.warn("Failed to scan Pi sidecar directory", {
      dir,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
  const sessions: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === NOTIFY_DEDUP_FILE) continue;
    if (extname(entry.name) !== ".jsonl") continue;
    const id = basename(entry.name, ".jsonl");
    if (isValidSessionId(id)) sessions.push(id);
  }
  return sessions;
}

// ── Retention ───────────────────────────────────────────────────────────────

/**
 * Maximum number of child-transcript sidecars (`{sessionId}.jsonl`)
 * retained in the sidecar directory. Older transcripts beyond this cap
 * are pruned by mtime. The just-finished transcript is never pruned —
 * `pruneSidecars()` is only invoked AFTER a child exits, so the most
 * recent file (by mtime) is always the one just written. This bounds
 * disk growth while keeping completed/failed children inspectable.
 */
export const MAX_RETAINED_SIDECARS = 50;

/**
 * Prune sidecar transcripts down to the most recent `keep` (by mtime).
 *
 * Only `{sessionId}.jsonl` transcripts are counted — `notify-dedup.json`
 * and `{sessionId}.systemprompt.txt` companions are never eligible.
 * System-prompt companions are removed in lockstep with their transcript:
 * when a `.jsonl` is pruned (or is missing entirely, leaving an orphaned
 * companion), the matching `.systemprompt.txt` is removed too.
 *
 * Best-effort — never throws. Returns the number of files removed.
 */
export function pruneSidecars(keep: number = MAX_RETAINED_SIDECARS): number {
  if (!Number.isInteger(keep) || keep < 0) {
    log.warn("Invalid Pi sidecar retention limit", { keep });
    return 0;
  }
  let dir: string;
  try {
    dir = resolveConfinedSidecarRoot();
  } catch (error) {
    log.warn("Refusing to prune an unconfined Pi sidecar directory", {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
  if (!existsSync(dir)) return 0;

  let entries: Array<{ name: string; mtimeMs: number }> = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl") && e.name !== NOTIFY_DEDUP_FILE)
      .map((e) => {
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(join(dir, e.name)).mtimeMs;
        } catch {
          // File vanished between readdir and stat — treat as oldest.
        }
        return { name: e.name, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  } catch {
    return 0;
  }

  // Beyond the retention cap — unlink the transcript and its companion.
  const removed = entries.slice(keep);
  let pruned = 0;
  for (const entry of removed) {
    const transcriptPath = join(dir, entry.name);
    const sessionId = entry.name.slice(0, -".jsonl".length);
    let transcriptRemoved = false;
    try {
      unlinkSync(transcriptPath);
      pruned++;
      transcriptRemoved = true;
    } catch {
      // Best-effort — file may already be gone.
    }
    if (!transcriptRemoved) continue;
    try {
      unlinkSync(join(dir, `${sessionId}.systemprompt.txt`));
      pruned++;
    } catch {
      // Companion may not exist.
    }
  }

  // Orphaned system-prompt companions (no matching transcript) — clean up.
  let allFiles: string[] = [];
  try {
    allFiles = readdirSync(dir);
  } catch {
    return pruned;
  }
  // Base the orphan check on the ACTUAL files present after pruning so a
  // failed transcript unlink never causes its companion to be dropped.
  const existingTranscripts = new Set(
    allFiles
      .filter((name) => name.endsWith(".jsonl") && name !== NOTIFY_DEDUP_FILE)
      .map((name) => name.slice(0, -".jsonl".length)),
  );
  for (const name of allFiles) {
    if (!name.endsWith(".systemprompt.txt")) continue;
    const sessionId = name.slice(0, -".systemprompt.txt".length);
    if (existingTranscripts.has(sessionId)) continue;
    try {
      unlinkSync(join(dir, name));
      pruned++;
    } catch {
      // Best-effort — file may already be gone.
    }
  }

  return pruned;
}
