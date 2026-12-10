/**
 * UTF-8/display-safe truncation by byte budget.
 *
 * A byte cap must never slice a multi-byte character (which decodes to U+FFFD)
 * and the truncation marker itself counts against the budget.
 *
 * @module
 */

export type TruncateBoundary = "paragraph" | "newline" | "space" | "none";

export interface TruncateByBytesOptions {
  /** Marker appended when truncating; defaults to `"\n\n... (truncated)"`. */
  marker?: string;
  /** Preferred cut boundary; defaults to none. */
  boundary?: TruncateBoundary | TruncateBoundary[];
  /** Minimum share of the available bytes before a boundary is accepted. */
  minBoundaryRatio?: number;
}

export interface TruncateByBytesResult {
  text: string;
  truncated: boolean;
}

const DEFAULT_MARKER = "\n\n... (truncated)";

const DEFAULT_BOUNDARY_RATIO: Record<TruncateBoundary, number> = {
  paragraph: 0.5,
  newline: 0.3,
  space: 0,
  none: 0,
};

function normalizeMaxBytes(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Cut `buffer` at `length` without splitting a UTF-8 character. */
function utf8SafeLength(buffer: Buffer, length: number): number {
  let end = Math.min(Math.max(0, length), buffer.byteLength);
  // If the first excluded byte is a continuation byte, the character that owns
  // it started before the cut: walk back past its lead byte.
  while (end > 0 && end < buffer.byteLength && (buffer[end]! & 0xc0) === 0x80) {
    end--;
  }
  return end;
}

function safePrefix(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  return buffer.subarray(0, utf8SafeLength(buffer, maxBytes)).toString("utf8");
}

function boundaryIndex(prefix: string, boundary: TruncateBoundary): number {
  if (boundary === "paragraph") return prefix.lastIndexOf("\n\n");
  if (boundary === "newline") return prefix.lastIndexOf("\n");
  if (boundary === "space") return prefix.lastIndexOf(" ");
  return -1;
}

/**
 * Truncate `text` so the result (including an appended marker) is at most
 * `maxBytes` UTF-8 bytes and never ends with a character cut in half.
 */
export function truncateByBytes(
  text: string,
  maxBytes: number,
  options: TruncateByBytesOptions = {},
): TruncateByBytesResult {
  const cap = normalizeMaxBytes(maxBytes);
  if (Buffer.byteLength(text, "utf8") <= cap) return { text, truncated: false };

  const marker = options.marker ?? DEFAULT_MARKER;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (markerBytes > cap) {
    return { text: safePrefix(text, cap), truncated: true };
  }

  const budget = cap - markerBytes;
  let prefix = safePrefix(text, budget);
  const prefixBytes = Buffer.byteLength(prefix, "utf8");

  const boundaries = options.boundary === undefined
    ? (["none"] as TruncateBoundary[])
    : Array.isArray(options.boundary)
      ? options.boundary
      : [options.boundary];
  const explicitRatio = options.minBoundaryRatio;
  for (const boundary of boundaries) {
    if (boundary === "none") break;
    const index = boundaryIndex(prefix, boundary);
    if (index <= 0) continue;
    const candidate = prefix.slice(0, index);
    const candidateBytes = Buffer.byteLength(candidate, "utf8");
    const ratio = explicitRatio ?? DEFAULT_BOUNDARY_RATIO[boundary];
    if (prefixBytes > 0 && candidateBytes >= prefixBytes * ratio) {
      prefix = candidate;
      break;
    }
  }

  return { text: prefix + marker, truncated: true };
}
