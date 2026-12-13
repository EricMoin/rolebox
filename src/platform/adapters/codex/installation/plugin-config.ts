/**
 * Codex `config.toml` managed registration block.
 *
 * Owns TOML basic-string escaping, the marker-delimited region scanner
 * (comment/string-aware so marker text inside user strings is not mistaken for
 * a region), the atomic temp-file/fsync/rename replacement with bounded
 * concurrent-edit retries, and the register/unregister transforms. The public
 * plugin-bundle module re-exports register/unregister/escapeTomlString for its
 * existing callers.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

// ── Managed config block ────────────────────────────────────────────────────

const MANAGED_START =
  "# >>> rolebox (managed) — do not edit; `rolebox sync codex` rewrites this block >>>";
const MANAGED_END = "# <<< rolebox (managed) <<<";

// TOML basic strings have a fixed short-escape set; every other control
// character (C0 plus DEL) must be written as \uXXXX or the document is invalid.
const TOML_STRING_ESCAPES: Record<string, string> = {
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
  '"': '\\"',
  "\\": "\\\\",
};

/**
 * Escape a TOML basic-string value: the named short escapes (\b \t \n \f \r
 * \" \\) plus \uXXXX for every other control character. The marketplace root
 * comes from the user's home directory, so an embedded newline or tab must not
 * be able to produce an unparseable config.toml.
 */
export function escapeTomlString(value: string): string {
  return value.replace(/["\\\u0000-\u001f\u007f]/g, (char) => {
    const escape = TOML_STRING_ESCAPES[char];
    return escape ?? `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

/** The managed `config.toml` block for a marketplace root. */
function buildManagedBlock(marketplaceDir: string): string {
  return [
    MANAGED_START,
    "[marketplaces.rolebox]",
    'source_type = "local"',
    `source = "${escapeTomlString(marketplaceDir)}"`,
    '[plugins."rolebox@rolebox"]',
    "enabled = true",
    MANAGED_END,
  ].join("\n");
}

/** A managed block's byte range in a config file. */
interface ManagedRegion {
  /** First byte of the start-marker line (indentation included). */
  start: number;
  /** Exclusive end of the end-marker line; does NOT consume its newline. */
  end: number;
}

/** Delimiter that opened the multi-line TOML string the scanner is inside. */
type MultilineStringDelimiter = '"""' | "'''";

/** Index just past the single-line string starting at `start` (basic or literal). */
function skipSingleLineString(line: string, start: number): number {
  const quote = line[start];
  let index = start + 1;
  while (index < line.length) {
    if (quote === '"' && line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line[index] === quote) return index + 1;
    index++;
  }
  return index;
}

/**
 * Advance the multi-line string state across one physical line. Comments and
 * single-line strings are skipped, so a triple quote in either cannot swallow
 * the rest of the file. Multi-line basic strings honour backslash escapes,
 * literal strings do not, and content after a delimiter closed on the same
 * line is scanned normally.
 */
function advanceMultilineStringState(
  line: string,
  state: MultilineStringDelimiter | null,
): MultilineStringDelimiter | null {
  let index = 0;
  while (index < line.length) {
    if (state !== null) {
      if (state === '"""' && line[index] === "\\") {
        index += 2;
        continue;
      }
      if (line.startsWith(state, index)) {
        state = null;
        index += 3;
        continue;
      }
      index++;
      continue;
    }

    const char = line[index];
    if (char === "#") return null;
    if (char === '"' || char === "'") {
      const delimiter: MultilineStringDelimiter = char === '"' ? '"""' : "'''";
      if (line.startsWith(delimiter, index)) {
        state = delimiter;
        index += 3;
        continue;
      }
      index = skipSingleLineString(line, index);
      continue;
    }
    index++;
  }
  return state;
}

/**
 * Locate every managed block in an existing config.
 *
 * A region exists only when a whole line (after trimming) IS the start marker
 * and a later whole line IS the end marker. Marker text behind a comment, or
 * inside a single- or multi-line TOML string, is string content rather than a
 * region. A start marker with no closing end marker is refused loudly:
 * appending a second block there would leave a config.toml that no longer
 * parses (a duplicate marketplace table), so the user has to remove the stray
 * marker by hand.
 */
function findManagedRegions(configPath: string, content: string): ManagedRegion[] {
  const regions: ManagedRegion[] = [];
  let pendingStart: number | null = null;
  let multiline: MultilineStringDelimiter | null = null;
  let lineStart = 0;

  while (lineStart <= content.length) {
    const newline = content.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const rawLine = content.slice(lineStart, lineEnd);
    const line = rawLine.trim();

    if (multiline === null) {
      if (line === MANAGED_START && pendingStart === null) {
        pendingStart = lineStart;
      } else if (line === MANAGED_END && pendingStart !== null) {
        regions.push({ start: pendingStart, end: lineEnd });
        pendingStart = null;
      }
    }
    multiline = advanceMultilineStringState(rawLine, multiline);

    if (newline === -1) break;
    lineStart = newline + 1;
  }

  if (pendingStart !== null) {
    throw new Error(
      `The Codex config ${configPath} contains the rolebox start marker ` +
        `${MANAGED_START} without a matching end marker ${MANAGED_END}. ` +
        "Remove the stray start marker by hand, then re-run `rolebox sync codex`.",
    );
  }
  return regions;
}

// ── Atomic config replacement ───────────────────────────────────────────────

const MAX_CONFIG_UPDATE_ATTEMPTS = 4;

interface ConfigSnapshot {
  content: string | null;
  mode: number | undefined;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function readConfigSnapshot(configPath: string): ConfigSnapshot {
  try {
    const content = readFileSync(configPath, "utf-8");
    const mode = statSync(configPath).mode & 0o777;
    return { content, mode };
  } catch (error) {
    if (isNotFound(error)) return { content: null, mode: undefined };
    throw error;
  }
}

function syncDirectoryBestEffort(directory: string): void {
  try {
    const fd = openSync(directory, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* Directory fsync is best-effort and unsupported on some platforms. */ }
}

/**
 * Replace a user config file via a same-directory temp file, fsync and rename.
 * The original bytes stay intact on any failure; concurrent content changes
 * cause a bounded re-read/retry instead of overwriting another writer's edit.
 * `undefined` from `transform` means the operation is a no-op.
 */
function updateConfigAtomically(
  configPath: string,
  transform: (existing: string | null) => string | undefined,
): boolean {
  for (let attempt = 0; attempt < MAX_CONFIG_UPDATE_ATTEMPTS; attempt++) {
    const snapshot = readConfigSnapshot(configPath);
    const next = transform(snapshot.content);
    if (next === undefined || next === snapshot.content) return false;
    const mode = snapshot.mode ?? 0o600;
    if (snapshot.content === null) mkdirSync(dirname(configPath), { recursive: true });
    const temporary = `${configPath}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temporary, "wx", mode);
      if (process.platform !== "win32") fchmodSync(fd, mode);
      writeFileSync(fd, next, { encoding: "utf-8" });
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      if (readConfigSnapshot(configPath).content !== snapshot.content) {
        try { unlinkSync(temporary); } catch { /* Retry with fresh content. */ }
        continue;
      }
      try {
        renameSync(temporary, configPath);
      } catch (error) {
        try { unlinkSync(temporary); } catch { /* Preserve the rename failure. */ }
        throw error;
      }
      syncDirectoryBestEffort(dirname(configPath));
      return true;
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* Preserve the original failure. */ }
      }
      try { unlinkSync(temporary); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }
  throw new Error(
    `The Codex config ${configPath} changed concurrently and could not be updated safely after ${MAX_CONFIG_UPDATE_ATTEMPTS} attempts.`,
  );
}

// ── Public registration API ─────────────────────────────────────────────────

/**
 * Register the rolebox marketplace + plugin in a Codex `config.toml`.
 *
 * The registration is a comment-delimited managed block: when one is already
 * present it is replaced in place (so a second run with the same marketplace
 * root is byte-identical), otherwise it is appended after a single newline
 * separator (a blank line when the file already ends with one). Duplicate
 * blocks, left behind by a hand-edit, are repaired: the first is replaced with
 * the fresh block and every later one is removed. No other byte of the user's
 * file is touched. `changed` reports whether the file's bytes actually changed.
 */
export function registerCodexPlugin(
  configPath: string,
  marketplaceDir: string,
): { changed: boolean } {
  const block = buildManagedBlock(marketplaceDir);
  return {
    changed: updateConfigAtomically(configPath, (existing) => {
      if (existing === null) return `${block}\n`;
      const regions = findManagedRegions(configPath, existing);
      let next: string;
      if (regions.length > 0) {
        next = existing.slice(0, regions[0].start) + block;
        let after = regions[0].end;
        for (const region of regions.slice(1)) {
          next += existing.slice(after, region.start);
          after = region.end + (existing[region.end] === "\n" ? 1 : 0);
        }
        next += existing.slice(after);
      } else {
        // Exactly one leading newline: it terminates a non-empty file that lacks
        // a trailing one, and forms the blank line before the block otherwise. It
        // is also the single separator unregister removes, so the pre-existing
        // bytes come back either way.
        const separator = existing.length === 0 ? "" : "\n";
        next = `${existing}${separator}${block}\n`;
      }
      return next;
    }),
  };
}

/**
 * Remove every managed rolebox block from a Codex `config.toml`.
 *
 * Exactly the blocks and the single newline separator registration introduced
 * are removed, so a pre-existing file is restored byte for byte whether or not
 * it ended with a trailing newline. Duplicate blocks are all rolebox's own, so
 * all of them go. A file without a managed block (or a missing file) is a
 * no-op; a lone start marker is refused exactly as in registration, because an
 * unclosed block has no reliable extent to remove.
 */
export function unregisterCodexPlugin(configPath: string): { changed: boolean } {
  return {
    changed: updateConfigAtomically(configPath, (existing) => {
      if (existing === null) return undefined;
      const regions = findManagedRegions(configPath, existing);
      if (regions.length === 0) return undefined;

      // Remove from the end so the earlier regions' offsets stay valid.
      let next = existing;
      for (let i = regions.length - 1; i >= 0; i--) {
        let start = regions[i].start;
        let end = regions[i].end;
        if (next[end] === "\n") end++;
        // Drop the single separator newline the append introduced before the first
        // block, but never the LF half of a CRLF the block did not introduce: that
        // would leave a lone \r behind.
        if (
          i === 0 &&
          start > 0 &&
          next[start - 1] === "\n" &&
          (start === 1 || next[start - 2] !== "\r")
        ) {
          start -= 1;
        }

        next = next.slice(0, start) + next.slice(end);
      }
      return next;
    }),
  };
}
