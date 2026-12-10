import { createSubLogger } from "../logger.ts";

const log = createSubLogger("http-body");

/** Hard cap on how many bytes of a response body are read into memory (20 MiB). */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

export interface ReadBodyCappedOptions {
  /** Byte cap; defaults to {@link MAX_RESPONSE_BYTES}. Non-finite or <= 0 means 0. */
  maxBytes?: number;
  /**
   * Called after a chunk is accepted with the cumulative accepted byte count and
   * the parsed Content-Length (0 when absent/invalid). Progress consumers use it
   * to stream byte updates.
   */
  onChunk?: (received: number, declaredLength: number) => void;
}

export interface ReadBodyCappedResult {
  bytes: Uint8Array;
  truncated: boolean;
  /** Total bytes actually read from the stream, including bytes past the cap. */
  received: number;
  /** Parsed Content-Length header, 0 when absent or invalid. */
  declaredLength: number;
}

function normalizeCap(maxBytes: unknown): number {
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) return 0;
  return Math.floor(maxBytes);
}

function declaredLengthOf(response: Response): number {
  const parsed = Number(response.headers.get("content-length"));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Concatenate accepted chunks into one exact-length view. */
function joinChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]!.byteLength === total) return chunks[0]!;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read at most `maxBytes` from a response body.
 *
 * Reads through a stream reader and stops (cancelling the reader) as soon as
 * the cap is crossed, so a chunked or lying server cannot buffer an unbounded
 * body. A response without a streamable body is treated as empty: a real
 * `Response` with `body === null` has no content to read. A failing stream
 * propagates its error rather than silently returning partial bytes.
 *
 * The legacy no-stream fallback (a non-standard object with only
 * `arrayBuffer()`) necessarily allocates the whole body before it can be
 * truncated; real Fetch responses never take that path.
 */
export async function readBodyCapped(
  response: Response,
  options?: ReadBodyCappedOptions | number,
): Promise<ReadBodyCappedResult> {
  const opts: ReadBodyCappedOptions = typeof options === "number" ? { maxBytes: options } : options ?? {};
  const cap = normalizeCap(opts.maxBytes ?? MAX_RESPONSE_BYTES);
  const declaredLength = declaredLengthOf(response);
  const declaredOverCap = declaredLength > cap;

  const body = response.body;
  if (body === null || body === undefined) {
    return { bytes: new Uint8Array(0), truncated: false, received: 0, declaredLength };
  }

  if (typeof (body as ReadableStream<Uint8Array>).getReader !== "function") {
    // Legacy/mock object with no readable stream. The Fetch API cannot produce
    // this shape; keep a bounded fallback for callers/tests that construct one.
    const legacyBody = body as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> };
    const view = new Uint8Array(
      typeof legacyBody.arrayBuffer === "function"
        ? await legacyBody.arrayBuffer()
        : await response.arrayBuffer(),
    );
    if (view.byteLength > cap) {
      return { bytes: view.subarray(0, cap), truncated: true, received: view.byteLength, declaredLength };
    }
    return { bytes: view, truncated: false, received: view.byteLength, declaredLength };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let accepted = 0;
  let truncated = false;

  try {
    for (;;) {
      // A Content-Length above the cap already proves truncation; stop as soon
      // as the cap is reached instead of reading one chunk more.
      if (declaredOverCap && accepted >= cap) {
        truncated = true;
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      received += value.byteLength;
      const remaining = cap - accepted;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        accepted = cap;
        truncated = true;
        break;
      }
      chunks.push(value);
      accepted += value.byteLength;
      opts.onChunk?.(accepted, declaredLength);
    }
  } catch (error) {
    throw error;
  } finally {
    if (truncated) {
      try {
        await reader.cancel();
      } catch (error) {
        log.debug("Response body cancel failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      reader.releaseLock();
    } catch (error) {
      log.debug("Response body releaseLock failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (truncated && accepted < cap) {
    // The loop broke after a read that reached the cap? Keep the invariant: a
    // truncated result carries exactly min(received, cap) bytes.
    accepted = Math.min(accepted, cap);
  }
  if (!truncated && declaredOverCap && accepted >= cap) {
    truncated = true;
  }
  return { bytes: joinChunks(chunks, accepted), truncated, received, declaredLength };
}
