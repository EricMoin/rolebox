/**
 * Error-path and boundary tests for the dispatch module.
 *
 * Covers: unrecoverable session errors, timeout cascading edge cases,
 * task ID conflicts — additive, no modifications to existing tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractSessionErrorMessage } from "../../src/dispatch/core/error-utils.ts";
import { withTimeout, TimeoutError } from "../../src/dispatch/core/with-timeout.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";

// ─── Unrecoverable session errors ────────────────────────────────────

describe("extractSessionErrorMessage — unrecoverable error shapes", () => {
  it("handles a deeply nested provider error with chain of causes", () => {
    const err = {
      name: "ProviderError",
      data: {
        message: "upstream 503",
        cause: {
          name: "HttpError",
          data: { message: "Service Unavailable", statusCode: 503 },
        },
      },
    };
    const msg = extractSessionErrorMessage(err);
    expect(msg).toContain("ProviderError");
    expect(msg).toContain("upstream 503");
    expect(msg).not.toContain("[object Object]");
  });

  it("handles a circular reference without throwing", () => {
    const a: Record<string, unknown> = { name: "Circular" };
    const b: Record<string, unknown> = { name: "Child", parent: a };
    a.child = b;
    expect(() => extractSessionErrorMessage(a)).not.toThrow();
    expect(extractSessionErrorMessage(a)).toBe("Circular");

    // An anonymous circular object reaches the JSON fallback without throwing
    // and still yields a non-empty string message.
    const anonymous: Record<string, unknown> = {};
    anonymous.self = anonymous;
    const msg = extractSessionErrorMessage(anonymous);
    expect(typeof msg).toBe("string");
    expect(msg.length).toBeGreaterThan(0);
  });

  it("maps null and undefined to the explicit unknown fallback", () => {
    // eslint-disable-next-line no-null/no-null
    expect(extractSessionErrorMessage(null)).toBe("Unknown session error");
    expect(extractSessionErrorMessage(undefined)).toBe("Unknown session error");
    expect(extractSessionErrorMessage("")).toBe("Unknown session error");
  });

  it("falls back to error name when data/error property is missing", () => {
    // The function looks for o.data.message or o.message, not o.error.
    // With only error name present, it returns the name.
    const err = {
      name: "RateLimitError",
    };
    const msg = extractSessionErrorMessage(err);
    expect(msg).toBe("RateLimitError");
  });

  it("does not surface [object Object] for an empty object", () => {
    expect(extractSessionErrorMessage({})).toBe("Unknown session error");
  });
});

// ─── Timeout cascading edge cases ────────────────────────────────────

describe("withTimeout — cascading and boundary edge cases", () => {
  it("rejects when timeout is 0 (instant timeout)", async () => {
    try {
      await withTimeout(
        new Promise<void>(() => {}),
        0,
        "instant-timeout",
      );
      expect.unreachable("should have thrown for zero timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).message).toContain("instant-timeout");
    }
  });

  it("rejects when timeout is negative (treated as instant)", async () => {
    try {
      await withTimeout(
        new Promise<void>(() => {}),
        -100,
        "negative-timeout",
      );
      expect.unreachable("should have thrown for negative timeout");
    } catch (err) {
      expect(err).toBeInstanceOf(TimeoutError);
    }
  });

  it("does not swallow inner promise rejection (reject beats timeout)", async () => {
    try {
      await withTimeout(
        Promise.reject(new Error("inner-failure")),
        10_000,
        "reject-should-win",
      );
      expect.unreachable("should have thrown inner error");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("inner-failure");
    }
  });

  it("resolves even when timeout is extremely large", async () => {
    const result = await withTimeout(Promise.resolve(42), 1_000_000, "large");
    expect(result).toBe(42);
  });

  it("nested timeouts — outer timeout fires before inner resolves", async () => {
    vi.useFakeTimers();
    try {
      const inner = withTimeout(new Promise<void>(() => {}), 10_000, "inner");
      const pending = withTimeout(inner, 10, "outer");
      const outcome = pending.catch((err: unknown) => err);
      let settled = false;
      void outcome.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(9);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const err = await outcome;
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).message).toContain("outer");
      expect(vi.getTimerCount()).toBe(1); // inner timer is still pending
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Task ID conflicts via TaskStateStore ────────────────────────────

describe("TaskStateStore — persistence edge cases", () => {
  let tempDir: string;
  let store: TaskStateStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "dispatch-error-edge-"));
    store = new TaskStateStore(tempDir);
  });

  afterEach(() => {
    store.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeTask(overrides: Partial<DispatchTask> = {}): DispatchTask {
    return {
      id: "test-task",
      sessionId: "ses_001",
      parentSessionId: "ses_parent",
      status: "running" as const,
      agent: "test-agent",
      prompt: "test",
      description: "test task",
      depth: 1,
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
      ...overrides,
    };
  }

  it("save with duplicate key overwrites (last write wins)", async () => {
    const map = new Map<string, DispatchTask>();
    map.set("dup-key", makeTask({ id: "dup-key", agent: "first" }));
    map.set("dup-key", makeTask({ id: "dup-key", agent: "second" }));

    await store.save(map);

    const loaded = store.load()!;
    expect(loaded.tasks.size).toBe(1);
    expect(loaded.tasks.get("dup-key")!.agent).toBe("second");
  });

  it("load returns null for non-existent state file", () => {
    const result = store.load();
    expect(result).toBeNull();
  });

  it("save with empty map produces valid state file", async () => {
    const map = new Map<string, DispatchTask>();
    await store.save(map);

    const loaded = store.load()!;
    expect(loaded.tasks.size).toBe(0);
    expect(Array.isArray(loaded.outbox)).toBe(true);
  });

  it("load after clear returns null", async () => {
    const singleStore = new TaskStateStore(tempDir);
    const map = new Map<string, DispatchTask>();
    map.set("temp", makeTask({ id: "temp" }));
    await singleStore.save(map);
    singleStore.clear();

    const result = singleStore.load();
    expect(result).toBeNull();
  });

  it("multiple saves persist latest state", async () => {
    const map1 = new Map<string, DispatchTask>();
    map1.set("multi", makeTask({ id: "multi", prompt: "v1" }));
    await store.save(map1);

    const map2 = new Map<string, DispatchTask>();
    map2.set("multi", makeTask({ id: "multi", prompt: "v2" }));
    await store.save(map2);

    const loaded = store.load()!;
    expect(loaded.tasks.get("multi")!.prompt).toBe("v2");
  });
});
