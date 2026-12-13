import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency } from "../../src/session/async.ts";

describe("mapWithConcurrency", () => {
  it("preserves item order and values including undefined entries", async () => {
    const items = [undefined, "b", 3] as const;
    const result = await mapWithConcurrency(items, 2, async (item, index) => `${index}:${String(item)}`);
    expect(result).toEqual(["0:undefined", "1:b", "2:3"]);
  });

  it("rejects non-finite, non-positive concurrency without running the callback", async () => {
    const fn = vi.fn(async () => 1);
    for (const concurrency of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      await expect(mapWithConcurrency([1, 2], concurrency, fn)).rejects.toThrow(RangeError);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("stops starting new items after a worker fails", async () => {
    const started: number[] = [];
    const gates = new Map<number, { resolve: (value: number) => void; reject: (error: Error) => void }>();
    const pending = mapWithConcurrency([0, 1, 2, 3], 2, (item) => {
      started.push(item);
      return new Promise<number>((resolve, reject) => {
        gates.set(item, { resolve, reject });
      });
    });
    expect(started).toEqual([0, 1]);

    gates.get(0)!.reject(new Error("boom"));
    await expect(pending).rejects.toThrow("boom");
    gates.get(1)!.resolve(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1]);
  });
});
