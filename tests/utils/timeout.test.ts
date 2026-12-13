import { spawnProcess } from "../../scripts/node-process.ts";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { withTimeout } from "../../src/utils/timeout.ts";
import type { Logger } from "../../src/logger.ts";

// ── Mock Logger ──────────────────────────────────────────────────────
// Only warn() is called by withTimeout; the rest are filler for the type.
function fakeLogger(): Logger {
  return { warn: vi.fn(() => {}) } as unknown as Logger;
}

const childProcesses = new Set<ReturnType<typeof spawnProcess>>();
afterEach(() => {
  for (const child of childProcesses) child.kill();
  childProcesses.clear();
});

test("settled guards release their timers so a host process can exit", { timeout: 3_000 }, async () => {
  const source = `import { withTimeout } from ${JSON.stringify(import.meta.resolve("../../src/utils/timeout.ts"))};
    const log = { warn() {} };
    await withTimeout(Promise.resolve("done"), 10000, "success", log);
    await withTimeout(Promise.reject(new Error("failed")), 10000, "failure", log).catch(() => {});
    const leaked = process.getActiveResourcesInfo().filter(kind => kind === "Timeout");
    if (leaked.length > 0) {
      console.error("settled withTimeout left active timers", leaked);
      process.exit(1);
    }`;
  const child = spawnProcess([process.execPath, "-e", source], { stdout: "ignore", stderr: "pipe" });
  childProcesses.add(child);
  try {
    expect(await child.exited).toBe(0);
  } finally {
    child.kill();
    childProcesses.delete(child);
  }
});

// ── withTimeout ──────────────────────────────────────────────────────
describe("withTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("resolves with value when promise settles before timeout", async () => {
    const log = fakeLogger();
    const fast = Promise.resolve("early-result");
    const promise = withTimeout(fast, 1000, "fast-task", log);

    // No timer advancement needed — already resolved
    await expect(promise).resolves.toBe("early-result");
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("returns null when timeout fires first", async () => {
    const log = fakeLogger();
    const never = new Promise<string>(() => {}); // intentionally never settles
    const promise = withTimeout(never, 1000, "slow-task", log);

    vi.advanceTimersByTime(1000);

    const result = await promise;
    expect(result).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      "[timeout] slow-task timed out after 1000ms",
    );
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test("re-throws the underlying promise rejection unchanged", async () => {
    const log = fakeLogger();
    const err = new Error("UPSTREAM_FAILURE");
    const promise = withTimeout(Promise.reject(err), 500, "failing-task", log);

    await expect(promise).rejects.toBe(err);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("re-throws business errors whose message starts with TIMEOUT:", async () => {
    const log = fakeLogger();
    const err = new Error("TIMEOUT:upstream dependency exceeded its deadline");
    const bad = Promise.reject(err);
    const promise = withTimeout(bad, 1000, "wrapped-task", log);

    await expect(promise).rejects.toBe(err);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("clears the guard timer once the promise settles", async () => {
    const log = fakeLogger();
    const resolved = withTimeout(Promise.resolve("ok"), 10_000, "resolved-task", log);
    expect(vi.getTimerCount()).toBe(1);
    await expect(resolved).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);

    const rejected = withTimeout(Promise.reject(new Error("boom")), 10_000, "rejected-task", log);
    expect(vi.getTimerCount()).toBe(1);
    await expect(rejected).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

// ── DEFAULT_TIMEOUT_MS ───────────────────────────────────────────────
async function loadDefaultTimeoutWithEnv(value: string | undefined): Promise<number> {
  vi.resetModules();
  const previous = process.env.ROLEBOX_CLIENT_TIMEOUT_MS;
  try {
    if (value === undefined) delete process.env.ROLEBOX_CLIENT_TIMEOUT_MS;
    else process.env.ROLEBOX_CLIENT_TIMEOUT_MS = value;
    const module = await import("../../src/utils/timeout.ts");
    return module.DEFAULT_TIMEOUT_MS;
  } finally {
    if (previous === undefined) delete process.env.ROLEBOX_CLIENT_TIMEOUT_MS;
    else process.env.ROLEBOX_CLIENT_TIMEOUT_MS = previous;
  }
}

describe("DEFAULT_TIMEOUT_MS", () => {
  test("defaults to 30000 when env var is not set", async () => {
    expect(await loadDefaultTimeoutWithEnv(undefined)).toBe(30_000);
  });

  test.each([
    ["5000", 5000],
    ["0", 30_000],
    ["-1", 30_000],
    ["abc", 30_000],
  ])("parses ROLEBOX_CLIENT_TIMEOUT_MS=%s as %i", async (raw, expected) => {
    expect(await loadDefaultTimeoutWithEnv(raw)).toBe(expected);
  });
});
