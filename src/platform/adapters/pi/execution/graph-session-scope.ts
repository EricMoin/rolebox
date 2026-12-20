/**
 * Pi-owned graph scope.
 *
 * The graph store is shared by every host running in one workspace. Pi collects
 * the session ids it owns from its active Pi session directory (filename/header
 * ids), workspace sidecars, native child transcripts, team peer descriptors and
 * the current session id, then uses that set to filter boot recovery and graph
 * notification capture/delivery so foreign (e.g. DSH) graphs are ignored.
 *
 * @module
 */

import { readFileSync, readdirSync, type Dirent } from "node:fs";
import { basename, extname, join } from "node:path";
import { isValidSessionId } from "../session/session-id.ts";
import {
  parsePiSessionFilename,
  readPiSessionHeader,
} from "../session/native-session.ts";

const MAX_SCANNED_FILES = 2_000;

export interface PiSessionScopeInput {
  readonly workspace?: string;
  readonly additionalWorkspaces?: readonly string[];
  /** Active Pi session directory (ctx.sessionManager.getSessionDir()). */
  readonly activeSessionDir?: string;
  /** Current Pi session id. */
  readonly currentSessionId?: string;
}

export interface PiOwnedSessionScopeRefresh {
  readonly activeSessionDir?: string;
  readonly currentSessionId?: string;
}

export interface PiOwnedSessionScope {
  sessionIds(): ReadonlySet<string>;
  isOwned(sessionId: string): boolean;
  refresh(update?: PiOwnedSessionScopeRefresh): ReadonlySet<string>;
}

interface ScanState {
  readonly ids: Set<string>;
  files: number;
}

function addNativeJsonl(filePath: string, state: ScanState): void {
  const fromName = parsePiSessionFilename(basename(filePath)).id;
  if (fromName.length > 0 && isValidSessionId(fromName)) state.ids.add(fromName);
  try {
    const header = readPiSessionHeader(filePath);
    if (header?.id && isValidSessionId(header.id)) state.ids.add(header.id);
  } catch {
    // Unreadable/foreign files contribute only their filename id, if any.
  }
}

function scanDirectory(
  directory: string | undefined,
  depth: number,
  state: ScanState,
): void {
  if (directory === undefined || directory.length === 0 || depth < 0) return;
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.files >= MAX_SCANNED_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isFile() && extname(entry.name) === ".jsonl") {
      state.files += 1;
      addNativeJsonl(fullPath, state);
    } else if (entry.isDirectory() && depth > 0) {
      scanDirectory(fullPath, depth - 1, state);
    }
  }
}

function collectWorkspace(workspace: string, state: ScanState): void {
  const sidecarDir = join(workspace, ".rolebox", "pi-sessions");
  let sidecarEntries: Dirent[];
  try {
    sidecarEntries = readdirSync(sidecarDir, { withFileTypes: true });
  } catch {
    sidecarEntries = [];
  }
  for (const entry of sidecarEntries) {
    if (state.files >= MAX_SCANNED_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(sidecarDir, entry.name);
    if (entry.isFile() && extname(entry.name) === ".jsonl") {
      state.files += 1;
      const id = basename(entry.name, ".jsonl");
      if (isValidSessionId(id)) state.ids.add(id);
    } else if (entry.isDirectory() && entry.name === "native") {
      scanDirectory(fullPath, 1, state);
    }
  }

  const teamDir = join(workspace, ".rolebox", "pi-team-sessions");
  let teamEntries: Dirent[];
  try {
    teamEntries = readdirSync(teamDir, { withFileTypes: true });
  } catch {
    teamEntries = [];
  }
  for (const entry of teamEntries) {
    if (state.files >= MAX_SCANNED_FILES) return;
    if (entry.isSymbolicLink() || !entry.isFile() || extname(entry.name) !== ".json") continue;
    state.files += 1;
    const fromName = basename(entry.name, ".json");
    if (isValidSessionId(fromName)) state.ids.add(fromName);
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(teamDir, entry.name), "utf8"));
      if (typeof parsed === "object" && parsed !== null) {
        const sessionId = (parsed as { sessionId?: unknown }).sessionId;
        if (typeof sessionId === "string" && isValidSessionId(sessionId)) {
          state.ids.add(sessionId);
        }
      }
    } catch {
      // Malformed descriptor: keep the filename-derived id when valid.
    }
  }
}

/** Collect every Pi-owned session id for one workspace/session snapshot. */
export function collectPiOwnedSessionIds(
  input: PiSessionScopeInput = {},
): Set<string> {
  const state: ScanState = { ids: new Set(), files: 0 };
  const workspaces = new Set<string>([
    input.workspace ?? process.cwd(),
    ...(input.additionalWorkspaces ?? []),
  ]);
  for (const workspace of workspaces) collectWorkspace(workspace, state);
  scanDirectory(input.activeSessionDir, 2, state);
  if (typeof input.currentSessionId === "string" && input.currentSessionId.length > 0) {
    state.ids.add(input.currentSessionId);
  }
  return state.ids;
}

/** Create a refreshable Pi-owned session scope (refreshed on session_start). */
export function createPiOwnedSessionScope(
  initial: PiSessionScopeInput = {},
): PiOwnedSessionScope {
  const workspace = initial.workspace ?? process.cwd();
  const additionalWorkspaces = initial.additionalWorkspaces ?? [];
  let activeSessionDir = initial.activeSessionDir;
  let currentSessionId = initial.currentSessionId;
  let ids: ReadonlySet<string> = collectPiOwnedSessionIds({
    workspace,
    additionalWorkspaces,
    activeSessionDir,
    currentSessionId,
  });
  return {
    sessionIds: () => ids,
    isOwned: (sessionId: string) => ids.has(sessionId),
    refresh: (update?: PiOwnedSessionScopeRefresh) => {
      if (update !== undefined) {
        if ("activeSessionDir" in update) activeSessionDir = update.activeSessionDir;
        if ("currentSessionId" in update) currentSessionId = update.currentSessionId;
      }
      ids = collectPiOwnedSessionIds({
        workspace,
        additionalWorkspaces,
        activeSessionDir,
        currentSessionId,
      });
      return ids;
    },
  };
}
