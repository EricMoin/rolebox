/**
 * Pi native session-file catalog: directory layout, confined scanning,
 * session-file lookup by id and native file reading.
 *
 * Keeps the host v1.9 path contract in one place:
 *   {sessionsRoot}/--{cwd-with-[/\:]→- and one leading separator stripped}--/
 *     {ISO-timestamp-with-[:.]→-}_{sessionId}.jsonl
 *
 * Every yielded/returned candidate path is confined to the session root:
 * lexical root containment, no symlink ancestors/root, and at most one
 * workspace subdirectory level.
 *
 * @module
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import type { Logger, ILogObj } from "../../../../logger.ts";
import { piPlatformPaths } from "../../../paths.ts";
import { assertPathWithinRoot, isValidSessionId } from "./session-id.ts";
import {
  encodePiWorkspaceDirName,
  parsePiSessionFilename,
  readPiNativeSessionFile,
  type PiNativeSessionData,
  type PiNativeSessionHeader,
} from "./native-session.ts";
import { SessionHeaderCache } from "./session-header-cache.ts";

/** Resolve the default Pi session directory from `PlatformPaths`. */
export function defaultPiSessionDir(): string {
  return piPlatformPaths().sessionsDir ?? join(homedir(), ".pi", "agent", "sessions");
}

/** Safely expand a file path, handling the `~` prefix. */
export function expandPiSessionPath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) {
    return join(homedir(), p.slice(2));
  }
  if (p.startsWith("~")) {
    return join(homedir(), p.slice(1));
  }
  return p;
}

/**
 * Session-file lookup and read operations for one configured session root.
 * Logs and refusal messages match the previous adapter-private helpers.
 */
export class PiSessionCatalog {
  private readonly sessionDirInput?: string | (() => string | undefined);
  private readonly headerCache = new SessionHeaderCache();

  constructor(
    sessionDir: string | (() => string | undefined) | undefined,
    private readonly log: Logger<ILogObj>,
  ) {
    this.sessionDirInput = sessionDir;
  }

  /** Resolve the session directory, expanding `~` if present. */
  resolvedDir(): string {
    const raw =
      typeof this.sessionDirInput === "function"
        ? this.sessionDirInput()
        : this.sessionDirInput;
    const override =
      typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
    return expandPiSessionPath(override ?? defaultPiSessionDir());
  }

  /**
   * Get the workspace subdirectory path for a given working directory using
   * the host's path encoding. When directory is not provided, returns the
   * root session dir.
   */
  workspacePath(directory?: string): string {
    const base = this.resolvedDir();
    if (!directory) return base;
    const normalized = resolve(expandPiSessionPath(directory));
    return join(base, encodePiWorkspaceDirName(normalized));
  }

  /**
   * Candidate directories to scan for one workspace query.
   *
   * A default sessions root holds one encoded workspace subdirectory per
   * workspace. A host-provided session root (`ctx.sessionManager.getSessionDir()`,
   * including a custom `--session-dir`) may instead be the workspace's own
   * session directory with files directly inside it, so the base directory is
   * also a candidate. Callers still confine every returned file to the root.
   */
  candidateWorkspaceDirs(directory?: string): string[] {
    const base = this.resolvedDir();
    if (!directory) return [base];
    const normalized = resolve(expandPiSessionPath(directory));
    const encoded = join(base, encodePiWorkspaceDirName(normalized));
    return encoded === base ? [base] : [encoded, base];
  }

  /**
   * Scan JSONL session files in a directory. When `recurse` is true (root
   * dir), also scans one level of workspace subdirectories.
   */
  *scanSessionFilePaths(scanDir: string, recurse?: boolean): Generator<string> {
    if (!existsSync(scanDir)) return;
    let entries;
    try {
      entries = readdirSync(scanDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && extname(entry.name) === ".jsonl") {
        yield join(scanDir, entry.name);
      }
    }
    if (!recurse) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = join(scanDir, entry.name);
      let subEntries;
      try {
        subEntries = readdirSync(subDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const subEntry of subEntries) {
        if (subEntry.isFile() && extname(subEntry.name) === ".jsonl") {
          yield join(subDir, subEntry.name);
        }
      }
    }
  }

  /**
   * Confine a candidate session file to the session root and its one-level
   * layout: `<root>/<workspace>/<file>.jsonl` or `<root>/<file>.jsonl`.
   */
  confineSessionPath(candidate: string, root?: string): string | null {
    try {
      const confinedRoot = root ?? resolve(this.resolvedDir());
      const resolved = assertPathWithinRoot(confinedRoot, candidate);
      const rel = relative(confinedRoot, resolved);
      if (rel.length === 0 || rel.split(sep).length > 2) return null;
      return resolved;
    } catch {
      return null;
    }
  }

  async readSessionFile(filePath: string): Promise<PiNativeSessionData | null> {
    return readPiNativeSessionFile(filePath, this.log);
  }

  /**
   * Find a session file by ID across all workspace subdirectories
   * (or within a specific workspace directory if provided).
   *
   * IDs are read from the v3 header (or the host filename suffix as a
   * fallback). Rejects unsafe session ids and ensures every candidate path
   * stays inside the session root.
   */
  findSessionFile(id: string, directory?: string): string | null {
    if (!isValidSessionId(id)) {
      this.log.warn("Rejected unsafe session id", { id });
      return null;
    }
    const base = this.resolvedDir();
    if (!existsSync(base)) return null;
    const root = resolve(base);

    const confined = (candidate: string): string | null => {
      const resolved = this.confineSessionPath(candidate, root);
      if (!resolved) {
        this.log.warn("Rejected session file path outside session root", {
          id,
          candidate,
        });
      }
      return resolved;
    };

    const files: string[] = [];
    const seen = new Set<string>();
    const pushFile = (filePath: string): void => {
      if (seen.has(filePath)) return;
      seen.add(filePath);
      files.push(filePath);
    };
    if (directory) {
      for (const scanDir of this.candidateWorkspaceDirs(directory)) {
        for (const filePath of this.scanSessionFilePaths(scanDir, false)) {
          pushFile(filePath);
        }
      }
    } else {
      for (const filePath of this.scanSessionFilePaths(base, true)) {
        pushFile(filePath);
      }
    }

    const matches = (filePath: string, header: PiNativeSessionHeader): boolean => {
      const headerId =
        header.id !== undefined && header.id.length > 0 ? header.id : undefined;
      const fileId = parsePiSessionFilename(basename(filePath)).id;
      return (headerId ?? fileId) === id;
    };
    const verify = (filePath: string): string | null => {
      const resolved = confined(filePath);
      if (!resolved || !existsSync(resolved)) return null;
      const header = this.headerCache.read(resolved);
      if (!header) return null;
      if (!matches(resolved, header)) return null;
      return resolved;
    };

    // Fast path: host file names end with `_<sessionId>.jsonl`.
    for (const filePath of files) {
      if (parsePiSessionFilename(basename(filePath)).id !== id) continue;
      const found = verify(filePath);
      if (found) return found;
    }
    // Renamed/legacy file names still resolve through the header id.
    for (const filePath of files) {
      if (parsePiSessionFilename(basename(filePath)).id === id) continue;
      const found = verify(filePath);
      if (found) return found;
    }
    return null;
  }
}
