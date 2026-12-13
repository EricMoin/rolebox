import type { Position } from "./types.ts";

/**
 * Convert a UTF-16 code unit offset in file content to LSP Position (0-based
 * line/character). LSP counts characters in UTF-16 code units, so surrogate
 * pairs (codepoints > U+FFFF) count as 2.
 */
export function offsetToPosition(text: string, offset: number): Position {
  const clampedOffset = Math.max(0, Math.min(offset, text.length));

  let line = 0;
  let character = 0;

  for (let i = 0; i < clampedOffset; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      line++;
      character = 0;
    } else {
      character++;
    }
  }

  return { line, character };
}

/**
 * Convert an LSP Position (0-based line/character, UTF-16 code units) to a
 * UTF-16 code unit offset in `text`.
 *
 * A position past the last line, or a character past the end of its line,
 * clamps to the end of the text or line respectively. A trailing newline
 * therefore defines a valid empty final line starting at `text.length`.
 */
export function positionToOffset(text: string, position: Position): number {
  const line = normalizePositionNumber(position.line);
  const character = normalizePositionNumber(position.character);

  const lineStart = findLineStart(text, line);
  if (lineStart === undefined) return text.length;

  let offset = lineStart;
  let remaining = character;
  while (offset < text.length && remaining > 0) {
    if (text.charCodeAt(offset) === 0x0a) break;
    offset++;
    remaining--;
  }

  return offset;
}

function normalizePositionNumber(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function findLineStart(text: string, line: number): number | undefined {
  if (line === 0) return 0;
  let currentLine = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0a) continue;
    currentLine++;
    if (currentLine === line) return i + 1;
  }
  return undefined;
}
