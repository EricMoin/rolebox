import { describe, expect, it } from "vitest";
import { addBoundedSet, setBoundedMap } from "../../src/platform/collections.ts";

describe("bounded collection helpers (M-4/M-5)", () => {
  it("evicts the oldest Map entries and refreshes recency on update", () => {
    const map = new Map<string, number>();
    setBoundedMap(map, "a", 1, 2);
    setBoundedMap(map, "b", 2, 2);
    setBoundedMap(map, "a", 10, 2); // refresh a
    const evicted = setBoundedMap(map, "c", 3, 2);
    expect(evicted).toEqual(["b"]);
    expect([...map.entries()]).toEqual([["a", 10], ["c", 3]]);
  });

  it("invokes onEvict and bounds a Set with recency refresh", () => {
    const evictedValues: number[] = [];
    const map = new Map<string, number>();
    setBoundedMap(map, "x", 1, 1, (_key, value) => evictedValues.push(value));
    setBoundedMap(map, "y", 2, 1, (_key, value) => evictedValues.push(value));
    expect(evictedValues).toEqual([1]);

    const set = new Set<string>();
    addBoundedSet(set, "a", 2);
    addBoundedSet(set, "b", 2);
    addBoundedSet(set, "a", 2);
    addBoundedSet(set, "c", 2);
    expect([...set]).toEqual(["a", "c"]);
  });
});
