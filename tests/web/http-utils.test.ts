import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { __configureSsrfResolverForTests } from "../../src/web/ssrf-guard.ts";
import {
  __configureHostPacing,
  __resetHostPacing,
  BROWSER_CHROME_MAJOR,
  BROWSER_USER_AGENT,
  DEFAULT_USER_AGENT,
  buildBrowserHeaders,
  fetchWithCloudflareRetry,
  fetchWithTimeout,
  WebRequestSecurityError,
  isRetryableStatus,
  parseRetryAfter,
  resolveDefaultUserAgent,
} from "../../src/web/http-utils.ts";

// The per-host pacing gate defaults to a 1000 ms gap between request starts to
// the same origin, so a real process does not look like a burst. This suite is
// offline and reuses a few origins, so disable the gate here; the "per-host
// pacing" describe below re-enables a small interval locally and restores this
// configuration in afterEach.
__configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });

function fetchDouble(
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return vi.fn(impl);
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  __configureSsrfResolverForTests(null);
});

// -----------------------------------------------------------------------
// TokenBucket
// -----------------------------------------------------------------------

describe("TokenBucket", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("provides tokens up to the rate limit immediately", async () => {
    const { TokenBucket } = await import("../../src/web/http-utils.ts");

    const bucket = new TokenBucket(5); // 5 tokens per minute
    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      await bucket.acquire();
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(50);
    }
  });

  it("exhaustion causes acquire to wait for token refill", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { TokenBucket } = await import("../../src/web/http-utils.ts");

    // Rate = 600/min = 10 per second, capacity = 600.
    const bucket = new TokenBucket(600);
    // Under fake time the drain is microtask-only: Date never moves, so the
    // bucket is left with EXACTLY zero tokens and the measured acquire below
    // has to wait a whole refill window instead of racing a slow runner.
    for (let i = 0; i < 600; i++) {
      await bucket.acquire();
    }

    const start = Date.now();
    let settled = false;
    const pending = bucket.acquire().then(() => {
      settled = true;
    });

    // At 600/min one token refills in 100 ms. One tick earlier the acquire is
    // still pending — the invariant the wall-clock version could not observe.
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);

    await vi.runAllTimersAsync();
    await pending;
    expect(settled).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(100);
  });

  it("tokens refill gradually over time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { TokenBucket } = await import("../../src/web/http-utils.ts");

    // Rate = 1200/min = 20 per second, capacity = 1200.
    const bucket = new TokenBucket(1200);
    for (let i = 0; i < 1200; i++) {
      await bucket.acquire();
    }

    const start = Date.now();
    let settled = false;
    const pending = bucket.acquire().then(() => {
      settled = true;
    });

    // 1200/min = 20/sec → one token in 50 ms; at 49 ms it must still wait.
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);

    await vi.runAllTimersAsync();
    await pending;
    expect(settled).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(50);
  });

  it("serializes concurrent acquires so each respects the refill window", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { TokenBucket } = await import("../../src/web/http-utils.ts");

    // Rate = 600/min = 10/sec: one token refills every ~100 ms, capacity 600.
    const bucket = new TokenBucket(600);
    for (let i = 0; i < 600; i++) {
      await bucket.acquire();
    }

    // Four concurrent callers must wait for their own refill window instead of
    // all waking at once and driving the bucket negative.
    const start = Date.now();
    const settled = [false, false, false, false];
    const pending = settled.map((_, index) =>
      bucket.acquire().then(() => {
        settled[index] = true;
      }),
    );

    // By 399 ms three callers have each taken one serialized 100 ms window and
    // the fourth is still waiting — they cannot all have woken together.
    await vi.advanceTimersByTimeAsync(399);
    expect(settled).toEqual([true, true, true, false]);

    await vi.runAllTimersAsync();
    await Promise.all(pending);
    expect(settled).toEqual([true, true, true, true]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(400);
  }, 10000);
});

// -----------------------------------------------------------------------
// fetchWithRetry
// -----------------------------------------------------------------------

describe("fetchWithRetry", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("resolves successfully on first try", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    globalThis.fetch = fetchDouble(() =>
      Promise.resolve(new Response("ok", { status: 200 })),
    );

    const response = await fetchWithRetry("https://example.com");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toBe("ok");
  });

  it("retries on 5xx server errors", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      if (attempts <= 2) {
        return Promise.resolve(new Response("server error", { status: 500 }));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const response = await fetchWithRetry(
      "https://example.com",
      {},
      3,  // maxRetries
      10, // baseDelayMs — small for test speed
    );
    expect(response.status).toBe(200);
    expect(attempts).toBe(3);
  });

  it("does not retry client errors other than 408/425/429", async () => {
    // A 403/404 will not become a success by repeating the request, and
    // retrying it only amplifies a block, so the error is thrown immediately.
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      return Promise.resolve(new Response("not found", { status: 404 }));
    });

    await expect(
      fetchWithRetry("https://example.com", {}, 3, 10),
    ).rejects.toThrow(/HTTP 404|Failed to fetch/);
    // The client error is thrown on the first attempt — no retries.
    expect(attempts).toBe(1);
  });

  it("retries 408 and 425 like other transient statuses", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(new Response("timeout", { status: 408 }));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const response = await fetchWithRetry("https://example.com", {}, 2, 10);
    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  it("retries on 429 and respects Retry-After header", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(
          new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0" },
          }),
        );
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const response = await fetchWithRetry(
      "https://example.com",
      {},
      3,
      10,
    );
    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  it("throws after max retries exhausted on 5xx", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      return Promise.resolve(new Response("server error", { status: 500 }));
    });

    await expect(
      fetchWithRetry("https://example.com", {}, 2, 10),
    ).rejects.toThrow(/Failed to fetch|HTTP 500/);
    // maxRetries=2 means attempts 0, 1, 2 = 3 total
    expect(attempts).toBe(3);
  });

  it("retries on network errors", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    let attempts = 0;
    globalThis.fetch = fetchDouble(() => {
      attempts++;
      if (attempts <= 2) {
        return Promise.reject(new Error("network failure"));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const response = await fetchWithRetry(
      "https://example.com",
      {},
      3,
      10,
    );
    expect(response.status).toBe(200);
    expect(attempts).toBe(3);
  });

  it("sleeps between 5xx retries instead of hammering the server", async () => {
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");

    globalThis.fetch = fetchDouble(() =>
      Promise.resolve(new Response("server error", { status: 500 })),
    );

    const start = Date.now();
    await expect(
      fetchWithRetry("https://example.com", {}, 3, 20),
    ).rejects.toThrow(/HTTP 500|Failed to fetch/);
    const elapsed = Date.now() - start;

    // Three status retries now sleep: 10..20 + 20..40 + 40..80 ms.
    expect(elapsed).toBeGreaterThanOrEqual(65);
  });
});

// -----------------------------------------------------------------------
// buildBrowserHeaders
// -----------------------------------------------------------------------

describe("buildBrowserHeaders", () => {
  it("returns an internally consistent browser profile", () => {
    const headers = buildBrowserHeaders();

    const major = /Chrome\/(\d+)/.exec(headers["User-Agent"])?.[1];
    expect(major).toBe(BROWSER_CHROME_MAJOR);
    expect(headers["User-Agent"]).toBe(BROWSER_USER_AGENT);
    expect(headers["sec-ch-ua"]).toContain(`v="${BROWSER_CHROME_MAJOR}"`);
    expect(headers["sec-ch-ua-mobile"]).toBe("?0");
    expect(headers["sec-ch-ua-platform"]).toBe('"macOS"');
    expect(headers["Accept"]).toBe("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
    expect(headers["Accept-Language"]).toBe("en-US,en;q=0.9");
    expect(headers["Sec-Fetch-Site"]).toBe("none");
    expect(headers["Sec-Fetch-Mode"]).toBe("navigate");
    expect(headers["Sec-Fetch-User"]).toBe("?1");
    expect(headers["Sec-Fetch-Dest"]).toBe("document");
    expect(headers["Upgrade-Insecure-Requests"]).toBe("1");
  });

  it("never sets Accept-Encoding", () => {
    const keys = Object.keys(buildBrowserHeaders()).map((key) => key.toLowerCase());
    expect(keys).not.toContain("accept-encoding");
  });

  it("returns a fresh object on every call", () => {
    const first = buildBrowserHeaders();
    const second = buildBrowserHeaders();

    expect(first).not.toBe(second);
    first["User-Agent"] = "mutated";
    expect(second["User-Agent"]).toBe(BROWSER_USER_AGENT);
  });

  it("honours Accept and Accept-Language overrides", () => {
    const headers = buildBrowserHeaders({ accept: "application/json", language: "de-DE,de;q=0.9" });
    expect(headers["Accept"]).toBe("application/json");
    expect(headers["Accept-Language"]).toBe("de-DE,de;q=0.9");
  });

  it("adds Referer and same-origin Sec-Fetch-Site when a referer is given", () => {
    const headers = buildBrowserHeaders({ referer: "https://example.com/from" });
    expect(headers["Referer"]).toBe("https://example.com/from");
    expect(headers["Sec-Fetch-Site"]).toBe("same-origin");
  });
});

// -----------------------------------------------------------------------
// resolveDefaultUserAgent
// -----------------------------------------------------------------------

describe("resolveDefaultUserAgent", () => {
  const NEUTRAL = "rolebox-web/1.0 (+https://www.npmjs.com/package/rolebox)";

  it("falls back to the neutral default when unset, empty or whitespace-only", () => {
    expect(resolveDefaultUserAgent(undefined)).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent("")).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent("   ")).toBe(NEUTRAL);
  });

  it("returns a valid configured value trimmed and unchanged", () => {
    expect(resolveDefaultUserAgent("rolebox-web/1.0 (+ops@example.com)")).toBe("rolebox-web/1.0 (+ops@example.com)");
    expect(resolveDefaultUserAgent("  rolebox-web/1.0 (+ops@example.com)  ")).toBe("rolebox-web/1.0 (+ops@example.com)");
  });

  it("rejects header injection, control characters and non-ASCII values", () => {
    expect(resolveDefaultUserAgent("rolebox-web/1.0\r\nX-Injected: 1")).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent("rolebox-web/1.0\tX-Injected: 1")).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent("rolebox-web/1.0\u0000")).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent("rolebox-web/1.0 (+ü@example.com)")).toBe(NEUTRAL);
  });

  it("rejects a value longer than 256 characters after trimming", () => {
    expect(resolveDefaultUserAgent("a".repeat(300))).toBe(NEUTRAL);
    expect(resolveDefaultUserAgent(`  ${"a".repeat(300)}  `)).toBe(NEUTRAL);
    // 256 characters after trimming is the boundary and is still accepted.
    const boundary = "a".repeat(256);
    expect(resolveDefaultUserAgent(boundary)).toBe(boundary);
  });

  it("keeps the neutral default free of personal data", () => {
    const neutral = resolveDefaultUserAgent(undefined);
    expect(neutral).not.toContain("@");
    expect(neutral).not.toMatch(/[\r\n\t]/);
    expect(/^[\x20-\x7e]+$/.test(neutral)).toBe(true);
  });
});

// -----------------------------------------------------------------------
// parseRetryAfter / isRetryableStatus
// -----------------------------------------------------------------------

describe("parseRetryAfter", () => {
  it("parses delta-seconds into milliseconds", () => {
    expect(parseRetryAfter("120", 1000, 180000)).toBe(120000);
    expect(parseRetryAfter("0", 1000, 60000)).toBe(0);
    expect(parseRetryAfter(" 1.5 ", 1000, 60000)).toBe(1500);
  });

  it("parses an HTTP-date in the future", () => {
    const header = new Date(Date.now() + 5000).toUTCString();
    const waitMs = parseRetryAfter(header, 1000, 60000);
    // HTTP-dates have one-second resolution, so allow for truncation.
    expect(waitMs).toBeGreaterThanOrEqual(3500);
    expect(waitMs).toBeLessThanOrEqual(5000);
  });

  it("ignores an HTTP-date in the past, NaN and negative values", () => {
    const past = new Date(Date.now() - 60000).toUTCString();
    expect(parseRetryAfter(past, 2500, 60000)).toBe(2500);
    expect(parseRetryAfter("not-a-delay", 2500, 60000)).toBe(2500);
    expect(parseRetryAfter("-5", 2500, 60000)).toBe(2500);
  });

  it("returns the fallback when the header is absent", () => {
    expect(parseRetryAfter(null, 3000, 10000)).toBe(3000);
  });

  it("clamps to [0, maxMs]", () => {
    expect(parseRetryAfter("3600", 1000, 10000)).toBe(10000);
    expect(parseRetryAfter("0", -100, 10000)).toBe(0);
  });
});

describe("isRetryableStatus", () => {
  it("retries only transient statuses", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504, 599]) {
      expect({ status, retryable: isRetryableStatus(status) }).toEqual({ status, retryable: true });
    }
    for (const status of [200, 201, 204, 301, 302, 400, 401, 403, 404, 418, 422, 499]) {
      expect({ status, retryable: isRetryableStatus(status) }).toEqual({ status, retryable: false });
    }
  });
});

// -----------------------------------------------------------------------
// Per-host pacing
// -----------------------------------------------------------------------

/**
 * Run `run` with `globalThis.setTimeout` instrumented, returning the delay of
 * every timer it schedules. The pacing gate's only wait primitive is `sleep`,
 * a `setTimeout` promise, so an empty list means the gate scheduled no delay.
 * This is deterministic, unlike a wall-clock upper bound, which also measures
 * scheduler preemption on a loaded runner.
 */
async function withRecordedTimerDelays<T>(
  run: () => Promise<T>,
): Promise<{ result: T; timerDelays: number[] }> {
  const realSetTimeout = globalThis.setTimeout;
  const timerDelays: number[] = [];
  globalThis.setTimeout = ((handler: () => void, timeout?: number) => {
    timerDelays.push(timeout ?? 0);
    return realSetTimeout(handler, timeout);
  }) as typeof globalThis.setTimeout;
  try {
    return { result: await run(), timerDelays };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

describe("per-host pacing", () => {
  afterEach(() => {
    delete process.env.ROLEBOX_WEB_HOST_MIN_INTERVAL_MS;
    __resetHostPacing();
    // Reset restores the 1000 ms environment default; disable the gate again
    // so later tests in this file are not delayed.
    __configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });
  });

  it("spaces two sequential same-origin request starts by the interval", async () => {
    __configureHostPacing({ minIntervalMs: 80, jitterMs: 0 });
    const starts: number[] = [];
    globalThis.fetch = fetchDouble(() => { starts.push(Date.now()); return Promise.resolve(new Response("ok", { status: 200 })); });

    await fetchWithTimeout("https://pacing-a.example.com/one", {}, 5000);
    await fetchWithTimeout("https://pacing-a.example.com/two", {}, 5000);

    // The gate stamps the origin's last start before the request runs, so
    // measure the gap between the two recorded request starts. Measuring from
    // the first call's completion deducted any preemption between that stamp
    // and the baseline. The >= 70 ms bound tolerates timer overshoot and clock
    // skew; the gate can only make the gap larger.
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(70);
  });

  it("serializes concurrent same-origin callers", async () => {
    __configureHostPacing({ minIntervalMs: 80, jitterMs: 0 });
    globalThis.fetch = fetchDouble(() => Promise.resolve(new Response("ok", { status: 200 })));

    const start = Date.now();
    await Promise.all([
      fetchWithTimeout("https://pacing-b.example.com/one", {}, 5000),
      fetchWithTimeout("https://pacing-b.example.com/two", {}, 5000),
      fetchWithTimeout("https://pacing-b.example.com/three", {}, 5000),
    ]);
    const elapsed = Date.now() - start;

    // Three starts, two gaps.
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });

  it("does not delay a different origin", async () => {
    __configureHostPacing({ minIntervalMs: 80, jitterMs: 0 });
    globalThis.fetch = fetchDouble(() => Promise.resolve(new Response("ok", { status: 200 })));

    await fetchWithTimeout("https://pacing-c.example.com/one", {}, 5000);

    // The first origin's slot was just stamped. A gate that keyed by anything
    // less specific than the origin would schedule a ~80 ms wait here; a
    // wall-clock bound could not tell that wait from runner preemption.
    const { timerDelays } = await withRecordedTimerDelays(() =>
      fetchWithTimeout("https://pacing-d.example.com/one", {}, 5000),
    );

    expect(timerDelays).toEqual([]);
  });

  it("removes the delay when the interval is configured to 0", async () => {
    __configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });
    globalThis.fetch = fetchDouble(() => Promise.resolve(new Response("ok", { status: 200 })));

    // With a zero interval and zero jitter, acquireHostSlot's waitMs is 0 for
    // both calls and it must not schedule a timer at all. Record the timer
    // delays instead of asserting elapsed wall time, which measures scheduler
    // preemption rather than the pacing gate.
    const { timerDelays } = await withRecordedTimerDelays(async () => {
      await fetchWithTimeout("https://pacing-e.example.com/one", {}, 5000);
      await fetchWithTimeout("https://pacing-e.example.com/two", {}, 5000);
    });

    expect(timerDelays).toEqual([]);
  });

  it("honours ROLEBOX_WEB_HOST_MIN_INTERVAL_MS after a reset", async () => {
    process.env.ROLEBOX_WEB_HOST_MIN_INTERVAL_MS = "0";
    __configureHostPacing({ minIntervalMs: 5000, jitterMs: 0 });
    __resetHostPacing();
    const starts: number[] = [];
    globalThis.fetch = fetchDouble(() => { starts.push(Date.now()); return Promise.resolve(new Response("ok", { status: 200 })); });

    await fetchWithTimeout("https://pacing-f.example.com/one", {}, 5000);
    await fetchWithTimeout("https://pacing-f.example.com/two", {}, 5000);

    // The env value (0) is honoured, so only the default jitter (up to 250 ms)
    // can separate the starts. An ignored env value would leave the 1000 ms
    // default (gap >= ~750 ms), and a missing reset would leave ~5000 ms.
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeLessThan(500);
  });

  it("keeps later same-origin callers moving when the wait fails", async () => {
    __configureHostPacing({ minIntervalMs: 80, jitterMs: 0 });
    globalThis.fetch = fetchDouble(() => Promise.resolve(new Response("ok", { status: 200 })));

    await fetchWithTimeout("https://pacing-g.example.com/one", {}, 5000);

    // Fail the pacing timer for exactly one request. The gate rejects, but it
    // must still release this origin's slot; before that guarantee the next
    // caller to the same origin waited on a chain that never settled.
    const realSetTimeout = globalThis.setTimeout;
    let timerCalls = 0;
    globalThis.setTimeout = ((handler: () => void, timeout?: number) => {
      timerCalls += 1;
      if (timerCalls === 1) throw new Error("timer unavailable");
      return realSetTimeout(handler, timeout);
    }) as typeof globalThis.setTimeout;

    try {
      await expect(fetchWithTimeout("https://pacing-g.example.com/two", {}, 5000)).rejects.toThrow(
        "timer unavailable",
      );
      expect(timerCalls).toBe(1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    const response = await fetchWithTimeout("https://pacing-g.example.com/three", {}, 5000);
    expect(response.status).toBe(200);
  }, 10000);

  it("rejects malformed and non-http URLs before pacing or fetch", async () => {
    __configureHostPacing({ minIntervalMs: 5000, jitterMs: 0 });
    let fetchCalls = 0;
    globalThis.fetch = fetchDouble(() => {
      fetchCalls++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const { timerDelays } = await withRecordedTimerDelays(async () => {
      await expect(fetchWithTimeout("not a url", {}, 5000)).rejects.toBeInstanceOf(
        WebRequestSecurityError,
      );
      await expect(fetchWithTimeout("ftp://example.com/file", {}, 5000)).rejects.toBeInstanceOf(
        WebRequestSecurityError,
      );
      await expect(fetchWithTimeout("not a url", {}, 5000)).rejects.toBeInstanceOf(
        WebRequestSecurityError,
      );
    });

    expect(timerDelays).toEqual([]);
    expect(fetchCalls).toBe(0);
  });
});

// -----------------------------------------------------------------------
// fetchWithTimeout
// -----------------------------------------------------------------------

describe("fetchWithTimeout", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("resolves normally when fetch completes in time", async () => {
    globalThis.fetch = fetchDouble(() =>
      Promise.resolve(new Response("ok", { status: 200 })),
    );

    const { fetchWithTimeout } = await import("../../src/web/http-utils.ts");
    const response = await fetchWithTimeout("https://example.com", {}, 5000);
    expect(response.status).toBe(200);
  });

  it("passes an AbortSignal to the fetch call", async () => {
    let passedSignal: AbortSignal | undefined;

    globalThis.fetch = fetchDouble((url: string | URL | Request, opts: RequestInit = {}) => {
      passedSignal = opts.signal as AbortSignal;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const { fetchWithTimeout } = await import("../../src/web/http-utils.ts");
    await fetchWithTimeout("https://example.com", {}, 5000);

    expect(passedSignal).toBeDefined();
    expect(passedSignal!.aborted).toBe(false);
  });

  it("defaults the User-Agent only when the caller did not set one", async () => {
    let captured: Record<string, string> | undefined;
    globalThis.fetch = fetchDouble((_url: string | URL | Request, opts: RequestInit = {}) => {
      captured = opts.headers as Record<string, string>;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    await fetchWithTimeout("https://ua-default.example.com/", {}, 5000);
    expect(captured?.["User-Agent"]).toBe(DEFAULT_USER_AGENT);

    await fetchWithTimeout("https://ua-custom.example.com/", { headers: { "User-Agent": "custom/1.0" } }, 5000);
    expect(captured?.["User-Agent"]).toBe("custom/1.0");
  });
});

// -----------------------------------------------------------------------
// fetchWithCloudflareRetry
// -----------------------------------------------------------------------

describe("fetchWithCloudflareRetry", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("makes one browser-profiled request and does not retry a challenge", async () => {
    let attempts = 0;
    let captured: Record<string, string> | undefined;

    globalThis.fetch = fetchDouble((_url: string | URL | Request, opts: RequestInit = {}) => {
      attempts++;
      captured = opts.headers as Record<string, string>;
      return Promise.resolve(
        new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
      );
    });

    const response = await fetchWithCloudflareRetry("https://cf.example.com/page", {}, 5000);

    expect(response.status).toBe(403);
    expect(attempts).toBe(1);
    expect(captured?.["User-Agent"]).toBe(BROWSER_USER_AGENT);
    expect(captured?.["Sec-Fetch-Mode"]).toBe("navigate");
  });

  it("lets caller headers win over the browser profile", async () => {
    let captured: Record<string, string> | undefined;

    globalThis.fetch = fetchDouble((_url: string | URL | Request, opts: RequestInit = {}) => {
      captured = opts.headers as Record<string, string>;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    await fetchWithCloudflareRetry(
      "https://cf-headers.example.com/",
      { headers: { "User-Agent": "custom-agent", Accept: "application/json" } },
      5000,
    );

    expect(captured?.["User-Agent"]).toBe("custom-agent");
    expect(captured?.["Accept"]).toBe("application/json");
    expect(captured?.["Accept-Language"]).toBe("en-US,en;q=0.9");
  });

  it("retries exactly once after a short Retry-After on 429", async () => {
    let attempts = 0;

    globalThis.fetch = fetchDouble(() => {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(new Response("slow down", { status: 429, headers: { "Retry-After": "0" } }));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const response = await fetchWithCloudflareRetry("https://cf-retry.example.com/", {}, 5000);

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });

  it("does not retry when Retry-After exceeds the 5s cap", async () => {
    let attempts = 0;

    globalThis.fetch = fetchDouble(() => {
      attempts++;
      return Promise.resolve(new Response("slow down", { status: 429, headers: { "Retry-After": "30" } }));
    });

    const response = await fetchWithCloudflareRetry("https://cf-capped.example.com/", {}, 5000);

    expect(response.status).toBe(429);
    expect(attempts).toBe(1);
  });

  it("returns a network error response instead of throwing", async () => {
    globalThis.fetch = fetchDouble(() => Promise.reject(new Error("socket closed")));

    const response = await fetchWithCloudflareRetry("https://cf-down.example.com/", {}, 5000);

    expect(response.status).toBe(0);
    expect(response.ok).toBe(false);
  });
});


// -----------------------------------------------------------------------
// H1: secure redirect handling / structured security failures
// -----------------------------------------------------------------------

/** Every hostname resolves public unless a test overrides the resolver. */
function publicResolver(): void {
  __configureSsrfResolverForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
}

function redirect(location: string, status = 302, init: ResponseInit = {}): Response {
  return new Response(null, { status, headers: { location, ...(init.headers as Record<string,string> | undefined) }, ...init });
}

function headerValue(init: RequestInit, name: string): string | undefined {
  const headers = init.headers as Record<string, string> | Headers | undefined;
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return undefined;
}

function hasHeader(init: RequestInit, name: string): boolean {
  const headers = init.headers as Record<string, string> | undefined;
  return headers !== undefined && Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

async function securityErrorOf(run: () => Promise<unknown>): Promise<InstanceType<typeof WebRequestSecurityError>> {
  const err = await run().then(
    () => { throw new Error("expected a WebRequestSecurityError"); },
    (caught: unknown) => caught,
  );
  expect(err).toBeInstanceOf(WebRequestSecurityError);
  return err as InstanceType<typeof WebRequestSecurityError>;
}

describe("fetchWithTimeout redirects", () => {
  beforeEach(() => {
    publicResolver();
  });

  it("refetches the request with redirect:manual on every hop", async () => {
    const inits: RequestInit[] = [];
    const urls: string[] = [];
    globalThis.fetch = fetchDouble((input, init = {}) => {
      urls.push(String(input));
      inits.push(init);
      if (inits.length === 1) return Promise.resolve(redirect("/step-two"));
      return Promise.resolve(new Response("done", { status: 200 }));
    });

    const response = await fetchWithTimeout("https://redirect.example.test/start", {}, 5000);

    expect(response.status).toBe(200);
    expect(urls).toEqual([
      "https://redirect.example.test/start",
      "https://redirect.example.test/step-two",
    ]);
    expect(inits.every((init) => init.redirect === "manual")).toBe(true);
  });

  it("resolves relative, parent-relative and query Location values", async () => {
    const cases: Array<[string, string, string]> = [
      ["/next", "https://rel.example.test/start", "https://rel.example.test/next"],
      ["../up", "https://rel.example.test/a/start", "https://rel.example.test/up"],
      ["?page=2", "https://rel.example.test/a/page", "https://rel.example.test/a/page?page=2"],
      ["//other.example.test/x", "https://rel.example.test/start", "https://other.example.test/x"],
    ];
    for (const [location, initial, expected] of cases) {
      const urls: string[] = [];
      globalThis.fetch = fetchDouble((input) => {
        urls.push(String(input));
        return Promise.resolve(
          urls.length === 1 ? redirect(location) : new Response("ok", { status: 200 }),
        );
      });
      await fetchWithTimeout(initial, {}, 5000);
      expect(urls).toEqual([initial, expected]);
    }
  });

  it("blocks a redirect to a private literal and never requests the target", async () => {
    const calls: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      calls.push(String(input));
      return Promise.resolve(redirect("http://127.0.0.1:8080/admin"));
    });

    const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/start", {}, 5000));

    expect(err.code).toBe("blocked-url");
    expect(err.message).toMatch(/redirect target/);
    expect(err.message).toContain("127.0.0.1");
    expect(calls).toEqual(["https://public.example.test/start"]);
  });

  it("blocks a redirect to a hostname that resolves private (DNS per hop)", async () => {
    __configureSsrfResolverForTests(async (hostname) =>
      hostname === "evil.example.test"
        ? [{ address: "10.1.2.3", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }],
    );
    const calls: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      calls.push(String(input));
      return Promise.resolve(redirect("https://evil.example.test/secret"));
    });

    const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/start", {}, 5000));
    expect(err.code).toBe("blocked-url");
    expect(err.message).toMatch(/redirect target/);
    expect(calls).toHaveLength(1);
  });

  it("validates the initial URL and resolved address before any fetch", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const literal = await securityErrorOf(() => fetchWithTimeout("http://169.254.169.254/latest/meta-data", {}, 5000));
    expect(literal.code).toBe("blocked-url");

    __configureSsrfResolverForTests(async () => [{ address: "fe80::1", family: 6 }]);
    const resolved = await securityErrorOf(() => fetchWithTimeout("https://metadata.example.test/", {}, 5000));
    expect(resolved.code).toBe("blocked-url");
    expect(calls).toBe(0);
  });

  it("does not echo URL credentials in security errors", async () => {
    globalThis.fetch = fetchDouble(() =>
      Promise.resolve(redirect("http://user:s3cr3t@127.0.0.1/private")),
    );
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(redirect("http://user:s3cr3t@127.0.0.1/private"));
    });
    const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/", {}, 5000));
    expect(err.message).not.toContain("s3cr3t");
    expect(err.message).not.toContain("user");
    expect(calls).toBe(1);

    const initial = await securityErrorOf(() =>
      fetchWithTimeout("http://user:s3cr3t@10.0.0.1/", {}, 5000),
    );
    expect(initial.message).not.toContain("s3cr3t");
  });

  it("rejects a malformed Location with invalid-redirect and discards the body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("redirect body"));
      },
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = fetchDouble(() =>
      Promise.resolve(new Response(body, { status: 302, headers: { location: "http://[" } })),
    );

    const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/", {}, 5000));
    expect(err.code).toBe("invalid-redirect");
    expect(cancelled).toBe(true);
  });

  it("rejects a redirect to a non-http scheme with unsupported-redirect-scheme", async () => {
    for (const location of ["file:///etc/passwd", "ftp://example.com/x", "data:text/plain,hi"]) {
      const calls: string[] = [];
      globalThis.fetch = fetchDouble((input) => {
        calls.push(String(input));
        return Promise.resolve(redirect(location));
      });
      const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/", {}, 5000));
      expect(err.code).toBe("unsupported-redirect-scheme");
      expect(calls).toHaveLength(1);
    }
  });

  it("throws redirect-limit after following the maximum chain", async () => {
    const { MAX_WEB_REDIRECTS } = await import("../../src/web/http-utils.ts");
    const calls: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      calls.push(String(input));
      return Promise.resolve(redirect(`/hop-${calls.length}`));
    });

    const err = await securityErrorOf(() => fetchWithTimeout("https://public.example.test/start", {}, 5000));
    expect(err.code).toBe("redirect-limit");
    expect(err.message).toContain(`more than ${MAX_WEB_REDIRECTS}`);
    expect(calls).toHaveLength(MAX_WEB_REDIRECTS + 1);
  });

  it("accepts a chain that ends exactly at the redirect limit", async () => {
    const { MAX_WEB_REDIRECTS } = await import("../../src/web/http-utils.ts");
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(
        calls <= MAX_WEB_REDIRECTS
          ? redirect(`/hop-${calls}`)
          : new Response("landed", { status: 200 }),
      );
    });

    const response = await fetchWithTimeout("https://public.example.test/start", {}, 5000);
    expect(response.status).toBe(200);
    expect(calls).toBe(MAX_WEB_REDIRECTS + 1);
  });

  it("returns a redirect response that has no Location header", async () => {
    globalThis.fetch = fetchDouble(() => Promise.resolve(new Response(null, { status: 302 })));
    const response = await fetchWithTimeout("https://public.example.test/", {}, 5000);
    expect(response.status).toBe(302);
  });

  it("drops credential headers across origins and keeps them same-origin", async () => {
    const seen: RequestInit[] = [];
    globalThis.fetch = fetchDouble((input, init = {}) => {
      seen.push({
        ...init,
        headers: init.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : { ...(init.headers as Record<string, string> | undefined) },
      });
      const url = String(input);
      if (url.includes("same.example.test/a")) return Promise.resolve(redirect("/b"));
      if (url.includes("same.example.test/b")) return Promise.resolve(redirect("https://cross.example.test/c"));
      if (url.includes("cross.example.test/c")) return Promise.resolve(redirect("https://third.example.test/d"));
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    const headers = {
      Authorization: "Bearer s3cret",
      "proxy-authorization": "Basic abc",
      Cookie: "session=1",
      "X-Trace": "keep",
    };
    const options: RequestInit = { headers };
    await fetchWithTimeout("https://same.example.test/a", options, 5000);

    expect(seen[0]).toBeDefined();
    expect(hasHeader(seen[0]!, "authorization")).toBe(true);
    expect(hasHeader(seen[0]!, "cookie")).toBe(true);
    // Same-origin hop still carries the credentials.
    expect(hasHeader(seen[1]!, "authorization")).toBe(true);
    expect(hasHeader(seen[1]!, "proxy-authorization")).toBe(true);
    expect(hasHeader(seen[1]!, "cookie")).toBe(true);
    // After the cross-origin hop all three are gone and stay gone.
    for (const init of seen.slice(2)) {
      expect(hasHeader(init, "authorization")).toBe(false);
      expect(hasHeader(init, "proxy-authorization")).toBe(false);
      expect(hasHeader(init, "cookie")).toBe(false);
      expect(headerValue(init, "x-trace")).toBe("keep");
    }
    // The caller's headers object is not mutated.
    expect(headers).toEqual({
      Authorization: "Bearer s3cret",
      "proxy-authorization": "Basic abc",
      Cookie: "session=1",
      "X-Trace": "keep",
    });
  });

  it("rewrites method/body on 303 and 301/302 but preserves it on 307/308", async () => {
    const table: Array<[number, string, string]> = [
      [301, "POST", "GET"],
      [302, "POST", "GET"],
      [302, "PUT", "GET"],
      [303, "POST", "GET"],
      [307, "POST", "POST"],
      [308, "POST", "POST"],
    ];
    for (const [status, method, expected] of table) {
      const seen: RequestInit[] = [];
      globalThis.fetch = fetchDouble((_input, init = {}) => {
        seen.push(init);
        return Promise.resolve(
          seen.length === 1
            ? redirect("/next", status)
            : new Response("ok", { status: 200 }),
        );
      });
      const headers = { "Content-Type": "application/json", "Content-Length": "7" };
      const options: RequestInit = { method, body: "{\"a\":1}", headers };
      await fetchWithTimeout("https://method.example.test/start", options, 5000);

      expect(seen).toHaveLength(2);
      expect(seen[1]!.method).toBe(expected);
      if (expected === "GET") {
        expect(seen[1]!.body).toBeNull();
        expect(hasHeader(seen[1]!, "content-type")).toBe(false);
        expect(hasHeader(seen[1]!, "content-length")).toBe(false);
      } else {
        expect(seen[1]!.body).toBe("{\"a\":1}");
        expect(hasHeader(seen[1]!, "content-type")).toBe(true);
      }
      // Caller's options remain untouched.
      expect(options.method).toBe(method);
      expect(options.body).toBe("{\"a\":1}");
      expect(headers["Content-Type"]).toBe("application/json");
    }
  });

  it("rejects a non-replayable stream body on 307 without re-requesting", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(redirect("/next", 307));
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const err = await securityErrorOf(() =>
      fetchWithTimeout("https://stream.example.test/start", { method: "POST", body, duplex: "half" } as RequestInit, 5000),
    );
    expect(err.code).toBe("invalid-redirect");
    expect(calls).toBe(1);
  });

  it("allows a 303 to downgrade a stream body to GET", async () => {
    let calls = 0;
    const seen: RequestInit[] = [];
    globalThis.fetch = fetchDouble((_input, init = {}) => {
      calls++;
      seen.push(init);
      return Promise.resolve(calls === 1 ? redirect("/next", 303) : new Response("ok", { status: 200 }));
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const response = await fetchWithTimeout(
      "https://stream303.example.test/start",
      { method: "POST", body, duplex: "half" } as RequestInit,
      5000,
    );
    expect(response.status).toBe(200);
    expect(seen[1]!.method).toBe("GET");
    expect(seen[1]!.body).toBeNull();
  });

  it("uses one abort signal for the whole redirect chain", async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = fetchDouble((_input, init = {}) => {
      signals.push(init.signal as AbortSignal);
      return Promise.resolve(
        signals.length < 3 ? redirect(`/hop-${signals.length}`) : new Response("ok", { status: 200 }),
      );
    });
    await fetchWithTimeout("https://budget.example.test/start", {}, 60_000);
    expect(signals).toHaveLength(3);
    expect(signals[1]).toBe(signals[0]);
    expect(signals[2]).toBe(signals[0]);
    expect(signals[0]!.aborted).toBe(false);
  });

  it("discards each redirect response body before following", async () => {
    const cancelled: number[] = [];
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      if (calls > 2) return Promise.resolve(new Response("ok", { status: 200 }));
      let index = calls;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([index]));
        },
        cancel() {
          cancelled.push(index);
        },
      });
      return Promise.resolve(new Response(body, { status: 302, headers: { location: `/next-${calls}` } }));
    });
    await fetchWithTimeout("https://discard.example.test/start", {}, 5000);
    expect(cancelled.sort()).toEqual([1, 2]);
  });
});

describe("retry helpers treat security refusals as terminal", () => {
  beforeEach(() => {
    publicResolver();
  });

  it("fetchWithRetry does not retry a blocked initial URL", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");
    const err = await securityErrorOf(() =>
      fetchWithRetry("http://127.0.0.1/secret", {}, 3, 1),
    );
    expect(err.code).toBe("blocked-url");
    expect(calls).toBe(0);
  });

  it("fetchWithRetry does not retry a blocked redirect hop", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(redirect("http://[fc00::1]/private"));
    });
    const { fetchWithRetry } = await import("../../src/web/http-utils.ts");
    const err = await securityErrorOf(() =>
      fetchWithRetry("https://public.example.test/start", {}, 3, 1),
    );
    expect(err.code).toBe("blocked-url");
    expect(calls).toBe(1);
  });

  it("fetchWithRetry does not retry redirect-limit", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(redirect(`/loop-${calls}`));
    });
    const { fetchWithRetry, MAX_WEB_REDIRECTS } = await import("../../src/web/http-utils.ts");
    const err = await securityErrorOf(() => fetchWithRetry("https://loop.example.test/start", {}, 3, 1));
    expect(err.code).toBe("redirect-limit");
    expect(calls).toBe(MAX_WEB_REDIRECTS + 1);
  });

  it("fetchWithCloudflareRetry rethrows security errors instead of status 0", async () => {
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    for (const url of ["http://localhost/", "ftp://example.test/", "not a url"]) {
      await expect(fetchWithCloudflareRetry(url, {}, 5000)).rejects.toBeInstanceOf(WebRequestSecurityError);
    }
    expect(calls).toBe(0);

    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(redirect("http://169.254.169.254/"));
    });
    const err = await securityErrorOf(() =>
      fetchWithCloudflareRetry("https://public.example.test/", {}, 5000),
    );
    expect(err.code).toBe("blocked-url");
    expect(calls).toBe(1);
  });

  it("fetchWithCloudflareRetry still maps ordinary network failures to status 0", async () => {
    globalThis.fetch = fetchDouble(() => Promise.reject(new Error("socket closed")));
    const response = await fetchWithCloudflareRetry("https://down.example.test/", {}, 5000);
    expect(response.status).toBe(0);
  });
});

describe("IT-04 cross-origin credential headers", () => {
  it("strips caller-supplied credential header spellings across origins and keeps non-credentials", async () => {
    publicResolver();
    const seen: RequestInit[] = [];
    globalThis.fetch = fetchDouble((input, init = {}) => {
      seen.push({
        ...init,
        headers: init.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : { ...(init.headers as Record<string, string> | undefined) },
      });
      const url = String(input);
      if (url.includes("origin.example.test/start")) return Promise.resolve(redirect("/same"));
      if (url.includes("origin.example.test/same")) return Promise.resolve(redirect("https://other.example.test/final"));
      return Promise.resolve(new Response("ok", { status: 200 }));
    });

    const headers = {
      Authorization: "Bearer s3cret",
      "proxy-authorization": "Basic abc",
      Cookie: "session=1",
      "X-API-Key": "api-key-secret",
      "api-key": "api-key-secret-2",
      "x-auth-token": "auth-token-secret",
      "private-token": "private-token-secret",
      "x-amz-security-token": "amz-secret",
      "x-goog-api-key": "goog-secret",
      "custom-bearer": "bearer-secret",
      "X-Trace": "keep-me",
    };
    await fetchWithTimeout("https://origin.example.test/start", { headers }, 5000);

    expect(seen).toHaveLength(3);
    // Same-origin hop keeps every credential.
    expect(headerValue(seen[1]!, "x-api-key")).toBe("api-key-secret");
    expect(headerValue(seen[1]!, "authorization")).toBe("Bearer s3cret");
    // Cross-origin hop strips all credential-shaped names and keeps X-Trace.
    const final = seen[2]!;
    for (const name of [
      "authorization",
      "proxy-authorization",
      "cookie",
      "x-api-key",
      "api-key",
      "x-auth-token",
      "private-token",
      "x-amz-security-token",
      "x-goog-api-key",
      "custom-bearer",
    ]) {
      expect(hasHeader(final, name), `${name} must be dropped cross-origin`).toBe(false);
    }
    expect(headerValue(final, "x-trace")).toBe("keep-me");
    // Caller's object is untouched.
    expect(headers.Authorization).toBe("Bearer s3cret");
    expect(headers["X-API-Key"]).toBe("api-key-secret");
  });
});
