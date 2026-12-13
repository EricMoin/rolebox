/**
 * Project-root resolution shared by the CLI, monitor and TUI.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeWorkspaceDir, roleMemoryDbPath, ROLEBOX_DIR } from "./state-paths.ts";

/**
 * Resolve the project root for every CLI surface (memory, checkpoint, monitor,
 * TUI): walk up from the normalized start to the nearest ancestor containing a
 * `.rolebox` marker (directory or file — `.rolebox/state`, memory.db or
 * config-only projects all count). The result is normalized (realpath) so the
 * same physical directory hashes identically everywhere.
 *
 * The user's home directory and the shared role memory directory are never
 * treated as a project root; when the marker is found there the normalized
 * start is returned (and the walk stops instead of continuing above home).
 */
/** Bound the ancestor walk so pathological path shapes terminate. */
const MAX_ANCESTOR_DEPTH = 64;

export function resolveProjectRoot(start: string): string {
  const normalizedStart = normalizeWorkspaceDir(start);
  const roleMemoryDir = normalizeWorkspaceDir(dirname(roleMemoryDbPath()));
  const userHome = normalizeWorkspaceDir(homedir());
  let dir = normalizedStart;
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    const marker = join(dir, ROLEBOX_DIR);
    if (existsSync(marker)) {
      // `dir` is already canonical (derived from the realpath start), so compare
      // it directly; also refuse when the marker itself is the shared role
      // memory directory.
      if (dir === userHome || dir === roleMemoryDir || normalizeWorkspaceDir(marker) === roleMemoryDir) {
        return normalizedStart;
      }
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return normalizedStart;
}
