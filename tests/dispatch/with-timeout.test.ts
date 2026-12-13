import { describe, it, expect, vi } from "vitest";
import { withTimeout, TimeoutError } from "../../src/dispatch/core/with-timeout.ts";

describe("withTimeout", () => {
  it("resolves passthrough when inner promise wins", async () => {
    const result = await withTimeout(Promise.resolve(42), 1000);
    expect(result).toBe(42);
  });

  it("rejects with TimeoutError when inner never resolves", async () => {
    vi.useFakeTimers();
    try {
      const pending = withTimeout(new Promise<void>(() => {}), 20, "msg");
      const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(20);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles already-rejected promise", async () => {
    const err = new Error("boom");
    try {
      await withTimeout(Promise.reject(err), 1000);
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBe(err);
    }
  });

  it("TimeoutError is instanceof TimeoutError", () => {
    const err = new TimeoutError(100);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(err).toBeInstanceOf(Error);
  });

  it("label appears in error message", async () => {
    vi.useFakeTimers();
    try {
      const pending = withTimeout(new Promise<void>(() => {}), 20, "my-operation");
      const assertion = pending.catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(20);
      const err = await assertion;
      expect(err).toBeInstanceOf(TimeoutError);
      expect((err as TimeoutError).message).toContain("my-operation");
      expect((err as TimeoutError).message).toContain("20");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears its timer on resolution and after timeout", async () => {
    vi.useFakeTimers();
    try {
      await expect(withTimeout(Promise.resolve("done"), 1000)).resolves.toBe("done");
      expect(vi.getTimerCount()).toBe(0);

      const pending = withTimeout(new Promise<void>(() => {}), 50, "timeout");
      const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
