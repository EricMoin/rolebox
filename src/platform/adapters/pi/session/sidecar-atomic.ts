/**
 * Private (0600) same-directory temp + rename atomic writes for Pi sidecar
 * files. Sidecar files carry transcripts, system prompts and notification
 * dedup state, so writes must never follow/truncate a pre-existing leaf and
 * must leave no temp file behind on failure.
 *
 * @module
 */

import { rename, unlink, writeFile } from "node:fs/promises";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

let tempFileCounter = 0;

function tempSiblingPath(filePath: string): string {
  tempFileCounter += 1;
  return join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${tempFileCounter}.tmp`,
  );
}

/** Write a private (0600) file atomically via same-directory temp + rename. */
export async function atomicWriteFile(filePath: string, contents: string): Promise<void> {
  const tempPath = tempSiblingPath(filePath);
  let created = false;
  try {
    await writeFile(tempPath, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    created = true;
    await rename(tempPath, filePath);
    created = false;
  } finally {
    if (created) {
      try {
        await unlink(tempPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

/** Synchronous atomic private write for shutdown paths. */
export function atomicWriteFileSync(filePath: string, contents: string): void {
  const tempPath = tempSiblingPath(filePath);
  let created = false;
  try {
    writeFileSync(tempPath, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    created = true;
    renameSync(tempPath, filePath);
    created = false;
  } finally {
    if (created) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}
