/**
 * Bounded stat-invalidated cache for Pi v3 session headers.
 *
 * `findSessionFile` verifies candidate files by reading their leading header
 * line. Session files are immutable snapshots for lookup purposes until their
 * stat signature changes, so caching the parsed header avoids re-opening every
 * candidate on repeated lookups while preserving freshness: any size, mtime,
 * ctime or inode change drops the entry and re-reads from disk. Callers get a
 * defensive copy so mutating a returned header cannot poison the cache.
 *
 * @module
 */

import { statSync } from "node:fs";
import {
  readPiSessionHeader,
  type PiNativeSessionHeader,
} from "./native-session.ts";

interface CachedHeader {
  readonly header: PiNativeSessionHeader;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: number;
}

/** Default upper bound on cached headers (bounds long-lived host memory). */
export const DEFAULT_SESSION_HEADER_CACHE_LIMIT = 256;

export class SessionHeaderCache {
  private readonly entries = new Map<string, CachedHeader>();

  constructor(private readonly limit: number = DEFAULT_SESSION_HEADER_CACHE_LIMIT) {}

  /** Read a header through the cache; always reflects the current file state. */
  read(filePath: string): PiNativeSessionHeader | null {
    let stats;
    try {
      stats = statSync(filePath);
    } catch {
      this.entries.delete(filePath);
      return readPiSessionHeader(filePath);
    }
    const cached = this.entries.get(filePath);
    if (
      cached !== undefined &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.ctimeMs === stats.ctimeMs &&
      cached.size === stats.size &&
      cached.ino === stats.ino
    ) {
      return { ...cached.header };
    }

    const header = readPiSessionHeader(filePath);
    if (header === null) {
      this.entries.delete(filePath);
      return null;
    }
    this.entries.delete(filePath);
    this.entries.set(filePath, {
      header: { ...header },
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      size: stats.size,
      ino: stats.ino,
    });
    while (this.entries.size > Math.max(this.limit, 1)) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return header;
  }

  /** Number of currently cached entries (diagnostics/tests). */
  get size(): number {
    return this.entries.size;
  }

  /** Drop all cached entries. */
  clear(): void {
    this.entries.clear();
  }
}
