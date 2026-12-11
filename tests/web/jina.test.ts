import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { __configureHostPacing } from "../../src/web/http-utils.ts";
import { __configureSsrfResolverForTests, WebRequestSecurityError } from "../../src/web/ssrf-guard.ts";
import { acquireJinaSlot, fetchJinaReader, jinaBucket } from "../../src/web/jina.ts";

__configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });

const originalFetch = globalThis.fetch;

beforeEach(() => {
  __configureSsrfResolverForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  __configureSsrfResolverForTests(null);
  vi.restoreAllMocks();
});

describe("fetchJinaReader request contract", () => {
  it("returns decoded text and sends the Reader headers", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    globalThis.fetch = vi.fn((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      seenUrl = String(input);
      seenHeaders = { ...(init?.headers as Record<string, string>) };
      return Promise.resolve(new Response("Title: Example\n\nBody 中文", {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      }));
    }) as typeof fetch;

    const result = await fetchJinaReader({
      targetUrl: "https://example.com/page?q=1",
      timeoutSec: 17,
      maxRetries: 0,
      baseDelayMs: 1,
      selector: "main .content",
      engine: "browser",
    });

    expect(result).toEqual({
      ok: true,
      text: "Title: Example\n\nBody 中文",
      status: 200,
      charset: "utf-8",
    });
    expect(seenUrl).toBe("https://r.jina.ai/https://example.com/page?q=1");
    expect(seenHeaders.Accept).toBe("text/markdown");
    expect(seenHeaders["X-Timeout"]).toBe("17");
    expect(seenHeaders["X-Target-Selector"]).toBe("main .content");
    expect(seenHeaders["X-Engine"]).toBe("browser");
  });

  it("omits selector and engine headers when not requested", async () => {
    let headers: Record<string, string> = {};
    globalThis.fetch = vi.fn((_input, init) => {
      headers = { ...(init?.headers as Record<string, string>) };
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as typeof fetch;
    await fetchJinaReader({
      targetUrl: "https://example.com/",
      timeoutSec: 5,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(headers["X-Target-Selector"]).toBeUndefined();
    expect(headers["X-Engine"]).toBeUndefined();
  });

  it("uses the shared jina TokenBucket instance", async () => {
    const acquire = vi.spyOn(jinaBucket, "acquire");
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response("ok", { status: 200 }))) as typeof fetch;

    await fetchJinaReader({
      targetUrl: "https://example.com/",
      timeoutSec: 5,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(acquire).toHaveBeenCalledTimes(1);

    await acquireJinaSlot();
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("classifies a 200 error body as error-body", async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(new Response("Warning: Target URL returned error 403: Forbidden", { status: 200 })),
    ) as typeof fetch;
    const result = await fetchJinaReader({
      targetUrl: "https://blocked.example/",
      timeoutSec: 5,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(result).toMatchObject({ ok: false, kind: "error-body" });
  });

  it("reports HTTP failures as request-failed without throwing", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(() => {
      calls++;
      return Promise.resolve(new Response("nope", { status: 404 }));
    }) as typeof fetch;
    const result = await fetchJinaReader({
      targetUrl: "https://missing.example/",
      timeoutSec: 5,
      maxRetries: 2,
      baseDelayMs: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("request-failed");
      expect(result.message).toMatch(/HTTP 404/);
    }
    // 404 is not retryable.
    expect(calls).toBe(1);
  });

  it("reports network and body-read failures as request-failed", async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error("socket closed"))) as typeof fetch;
    const network = await fetchJinaReader({
      targetUrl: "https://example.com/",
      timeoutSec: 5,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(network).toMatchObject({ ok: false, kind: "request-failed" });

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("body boom"));
      },
    });
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(stream, { status: 200 }))) as typeof fetch;
    const bodyError = await fetchJinaReader({
      targetUrl: "https://example.com/",
      timeoutSec: 5,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(bodyError).toMatchObject({ ok: false, kind: "request-failed" });
    if (!bodyError.ok) expect(bodyError.message).toContain("body boom");
  });

  it("rethrows WebRequestSecurityError instead of classifying it", async () => {
    __configureSsrfResolverForTests(async (hostname) =>
      hostname === "r.jina.ai"
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }],
    );
    let calls = 0;
    globalThis.fetch = vi.fn(() => {
      calls++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as typeof fetch;

    await expect(fetchJinaReader({
      targetUrl: "https://example.com/",
      timeoutSec: 5,
      maxRetries: 2,
      baseDelayMs: 1,
    })).rejects.toBeInstanceOf(WebRequestSecurityError);
    expect(calls).toBe(0);
  });

  it("fails a capped response instead of returning partial content", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(65);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 1000) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(stream, { status: 200 }))) as typeof fetch;

    const result = await fetchJinaReader({
      targetUrl: "https://example.com/large",
      timeoutSec: 15,
      maxRetries: 0,
      baseDelayMs: 1,
    });
    expect(result).toEqual({
      ok: false,
      kind: "request-failed",
      message: "Jina Reader response exceeded the size limit",
    });
    expect(cancelled).toBe(true);
  }, 20000);
});

describe("IT-15 Jina credential protection", () => {
  it("refuses to forward a target URL with userinfo or credential query params", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn((input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input));
      return Promise.reject(new Error("third-party request must not happen"));
    }) as typeof fetch;
    const acquire = vi.spyOn(jinaBucket, "acquire");

    for (const targetUrl of [
      "https://user:pass@example.com/private",
      "https://example.com/file?access_token=SECRET123",
      "https://example.com/file?api_key=SECRET123",
      "https://bucket.example/file?X-Amz-Signature=SIG&X-Amz-Credential=CRED",
    ]) {
      const result = await fetchJinaReader({
        targetUrl,
        timeoutSec: 5,
        maxRetries: 0,
        baseDelayMs: 1,
      });
      expect(result).toMatchObject({ ok: false, kind: "request-failed" });
      if (!result.ok) expect(result.message).toMatch(/contains credentials|refused/i);
    }
    expect(calls).toEqual([]);
    expect(acquire).not.toHaveBeenCalled();
  });
});
