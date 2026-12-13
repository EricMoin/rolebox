import { describe, it, expect, vi } from "vitest";
import { MAX_RESPONSE_BYTES, readBodyCapped } from "../../src/utils/http-body.ts";

function bytes(length: number, fill: number): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function streamResponse(chunks: Uint8Array[], init?: ResponseInit & { onCancel?: () => void }) {
  let pullCount = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount++;
      const chunk = chunks.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      init?.onCancel?.();
    },
  });
  const response = new Response(stream, init);
  return { response, pulls: () => pullCount };
}

function legacyResponse(body: unknown, init: ResponseInit = {}): Response {
  return {
    body,
    headers: new Headers(init.headers),
    arrayBuffer: () => Promise.reject(new Error("response.arrayBuffer must not be used")),
  } as unknown as Response;
}

describe("readBodyCapped streaming", () => {
  it("defaults to the 20 MiB cap and reports the declared length", async () => {
    expect(MAX_RESPONSE_BYTES).toBe(20 * 1024 * 1024);
    const { response } = streamResponse([bytes(5, 7)], {
      headers: { "content-length": "5" },
    });
    const result = await readBodyCapped(response);
    expect(result).toMatchObject({ truncated: false, received: 5, declaredLength: 5 });
    expect(Array.from(result.bytes)).toEqual([7, 7, 7, 7, 7]);
  });

  it("returns empty bytes for a null body without calling arrayBuffer", async () => {
    const arrayBuffer = vi.fn(() => Promise.resolve(new ArrayBuffer(4096)));
    const response = {
      body: null,
      headers: new Headers({ "content-length": "4096" }),
      arrayBuffer,
    } as unknown as Response;
    const result = await readBodyCapped(response, 10);
    expect(result).toEqual({ bytes: new Uint8Array(0), truncated: false, received: 0, declaredLength: 4096 });
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("truncates across chunks at an exact byte boundary and cancels the reader", async () => {
    let cancelled = 0;
    const { response } = streamResponse([bytes(400, 1), bytes(400, 2), bytes(400, 3)], {
      onCancel: () => { cancelled++; },
    });
    const result = await readBodyCapped(response, 1024);
    expect(result.truncated).toBe(true);
    expect(result.bytes).toHaveLength(1024);
    expect(result.received).toBe(1200);
    expect(result.bytes[0]).toBe(1);
    expect(result.bytes[399]).toBe(1);
    expect(result.bytes[400]).toBe(2);
    expect(result.bytes[799]).toBe(2);
    expect(result.bytes[800]).toBe(3);
    expect(result.bytes[1023]).toBe(3);
    expect(cancelled).toBe(1);
    // releaseLock ran: the body can be acquired again.
    expect(() => response.body!.getReader()).not.toThrow();
  });

  it("keeps only the cap from one huge chunk", async () => {
    let cancelled = 0;
    const { response } = streamResponse([bytes(1_000_000, 9)], {
      onCancel: () => { cancelled++; },
    });
    const result = await readBodyCapped(response, 128);
    expect(result.truncated).toBe(true);
    expect(result.received).toBe(1_000_000);
    expect(result.bytes).toHaveLength(128);
    expect(result.bytes.every((byte) => byte === 9)).toBe(true);
    expect(cancelled).toBe(1);
  });

  it("stops reading once a declared oversize body reaches the cap", async () => {
    let cancelled = 0;
    const chunks = Array.from({ length: 100 }, (_, i) => bytes(100, i));
    const { response, pulls } = streamResponse(chunks, {
      headers: { "content-length": "10000" },
      onCancel: () => { cancelled++; },
    });
    const result = await readBodyCapped(response, 250);
    expect(result.truncated).toBe(true);
    expect(result.bytes).toHaveLength(250);
    expect(result.declaredLength).toBe(10000);
    expect(cancelled).toBe(1);
    // Far fewer than all 100 chunks were pulled from the source.
    expect(pulls()).toBeLessThan(10);
  });

  it("does not flag truncated when a lying Content-Length body stays smaller", async () => {
    const { response } = streamResponse([bytes(10, 1)], {
      headers: { "content-length": "5000" },
    });
    const result = await readBodyCapped(response, 100);
    expect(result.truncated).toBe(false);
    expect(result.received).toBe(10);
    expect(result.bytes).toHaveLength(10);
  });

  it("reports cumulative accepted bytes and the declared total through onChunk", async () => {
    const declared = new Headers({ "content-length": "9" });
    const { response } = streamResponse(
      [bytes(2, 1), new Uint8Array(0), bytes(3, 2), bytes(4, 3)],
      { headers: declared },
    );
    const calls: Array<[number, number]> = [];
    const result = await readBodyCapped(response, {
      maxBytes: 100,
      onChunk: (received, total) => calls.push([received, total]),
    });
    expect(result.truncated).toBe(false);
    expect(result.received).toBe(9);
    expect(calls).toEqual([[2, 9], [5, 9], [9, 9]]);
  });

  it("reports the final accepted count when a chunk is cut by the cap", async () => {
    const { response } = streamResponse([bytes(4, 1), bytes(100, 2)]);
    const calls: number[] = [];
    const result = await readBodyCapped(response, {
      maxBytes: 10,
      onChunk: (received) => calls.push(received),
    });
    expect(result.truncated).toBe(true);
    expect(result.bytes).toHaveLength(10);
    expect(calls).toEqual([4, 10]);
  });

  it("does not mark truncated when a lying oversized Content-Length body ends exactly at the cap", async () => {
    const { response } = streamResponse([bytes(100, 1)], {
      headers: { "content-length": "5000" },
    });
    const result = await readBodyCapped(response, 100);
    expect(result.truncated).toBe(false);
    expect(result.received).toBe(100);
    expect(result.bytes).toHaveLength(100);
  });

  it("cancels and releases the reader when the stream fails", async () => {
    const cancel = vi.fn(async () => {});
    const releaseLock = vi.fn();
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ done: false, value: bytes(2, 1) })
        .mockRejectedValueOnce(new Error("socket reset")),
      cancel,
      releaseLock,
    };
    const response = {
      body: { getReader: () => reader },
      headers: new Headers(),
    } as unknown as Response;
    await expect(readBodyCapped(response, 100)).rejects.toThrow("socket reset");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("surfaces a reader error instead of returning partial bytes", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(3, 1));
      },
      pull() {
        throw new Error("socket reset");
      },
    });
    await expect(readBodyCapped(new Response(stream), 100)).rejects.toThrow("socket reset");
  });

  it("treats zero, negative, NaN and non-finite caps as zero", async () => {
    for (const cap of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { response } = streamResponse([bytes(4, 1)]);
      const result = await readBodyCapped(response, cap);
      expect(result.truncated).toBe(true);
      expect(result.bytes).toHaveLength(0);
      expect(result.received).toBe(4);
    }
  });

  it("accepts the numeric shorthand and floors fractional caps", async () => {
    const { response } = streamResponse([bytes(10, 4)]);
    const result = await readBodyCapped(response, 3.9);
    expect(result.bytes).toHaveLength(3);
    expect(result.truncated).toBe(true);
  });

  it("treats invalid declared lengths as unknown", async () => {
    for (const header of ["not-a-number", "-1", "0", "0x10", "1e3", "12abc", "+5", "5.0", ""]) {
      const { response } = streamResponse([bytes(2, 1)], {
        headers: { "content-length": header },
      });
      const result = await readBodyCapped(response, 10);
      expect(result.declaredLength).toBe(0);
    }
  });

  it("accepts surrounding whitespace around a decimal Content-Length", async () => {
    const { response } = streamResponse([bytes(2, 1)], {
      headers: { "content-length": " 2 " },
    });
    const result = await readBodyCapped(response, 10);
    expect(result.declaredLength).toBe(2);
  });

  it("handles a stream that closes with no chunks", async () => {
    const { response } = streamResponse([], { headers: { "content-length": "0" } });
    const result = await readBodyCapped(response, 10);
    expect(result).toEqual({ bytes: new Uint8Array(0), truncated: false, received: 0, declaredLength: 0 });
  });

  it("survives concurrent reads of independent responses", async () => {
    const a = streamResponse([bytes(10, 1), bytes(10, 1)]);
    const b = streamResponse([bytes(5, 2)]);
    const [ra, rb] = await Promise.all([
      readBodyCapped(a.response, 12),
      readBodyCapped(b.response, 12),
    ]);
    expect(ra.bytes).toHaveLength(12);
    expect(ra.truncated).toBe(true);
    expect(ra.bytes[0]).toBe(1);
    expect(rb.bytes).toHaveLength(5);
    expect(rb.truncated).toBe(false);
    expect(rb.bytes[0]).toBe(2);
  });
});

describe("readBodyCapped legacy no-stream fallback", () => {
  it("bounds a body exposing only arrayBuffer", async () => {
    const body = {
      arrayBuffer: () => Promise.resolve(bytes(100, 5).buffer),
    };
    const response = legacyResponse(body, { headers: { "content-length": "100" } });
    const result = await readBodyCapped(response, 8);
    expect(result.truncated).toBe(true);
    expect(result.received).toBe(100);
    expect(result.declaredLength).toBe(100);
    expect(result.bytes).toHaveLength(8);
    expect(Array.from(result.bytes)).toEqual(new Array(8).fill(5));
  });

  it("falls back to response.arrayBuffer when the body has no reader or arrayBuffer", async () => {
    const payload = bytes(20, 3);
    const response = {
      body: {},
      headers: new Headers(),
      arrayBuffer: vi.fn(() => Promise.resolve(payload.buffer)),
    } as unknown as Response;
    const result = await readBodyCapped(response, 20);
    expect(result.truncated).toBe(false);
    expect(result.received).toBe(20);
    expect(response.arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it("returns the full accepted view when the legacy body fits", async () => {
    const body = { arrayBuffer: () => Promise.resolve(bytes(6, 2).buffer) };
    const result = await readBodyCapped(legacyResponse(body), 10);
    expect(result).toMatchObject({ truncated: false, received: 6, declaredLength: 0 });
    expect(result.bytes).toHaveLength(6);
  });

  it("propagates a rejected legacy arrayBuffer", async () => {
    const body = { arrayBuffer: () => Promise.reject(new Error("legacy boom")) };
    await expect(readBodyCapped(legacyResponse(body), 10)).rejects.toThrow("legacy boom");
  });
});
