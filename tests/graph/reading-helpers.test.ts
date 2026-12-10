import { describe, expect, it } from "vitest";
import {
  compareText,
  describeValue,
  freezeDeep,
  hasExactKeys,
  isPlainRecord,
  isRecord,
  nonEmptyString,
} from "../../src/graph/domain/reading.ts";

describe("shared graph readers", () => {
  it("describes arbitrary values without throwing", () => {
    expect(describeValue(null)).toBe("null");
    expect(describeValue(undefined)).toBe("undefined");
    expect(describeValue("bad")).toBe('"bad"');
    expect(describeValue(12)).toBe("12");
    expect(describeValue(10n)).toBe("10n");
    expect(describeValue(["x"])).toBe("an array");
    expect(describeValue(Object.create(null))).toBe("an object");
    expect(describeValue(Symbol("x"))).toBe("a symbol");
    expect(describeValue({ toString: () => { throw new Error("hostile"); } })).toBe("an object");
  });

  it("keeps lenient and plain record predicates distinct", () => {
    class Payload { readonly value = 1; }
    const instance = new Payload();
    expect(isRecord(instance)).toBe(true);
    expect(isPlainRecord(instance)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(hasExactKeys({ a: 1 }, ["a"])).toBe(true);
    expect(hasExactKeys({ a: 1, b: 2 }, ["a"])).toBe(false);
  });

  it("normalizes small readers and freezes shared/cyclic values", () => {
    expect(nonEmptyString("x")).toBe("x");
    expect(nonEmptyString("")).toBeUndefined();
    expect(compareText("a", "b")).toBeLessThan(0);
    expect(compareText("b", "a")).toBeGreaterThan(0);
    expect(compareText("a", "a")).toBe(0);
    const shared = { a: 1 };
    const cyclic: Record<string, unknown> = { shared, again: shared };
    cyclic.self = cyclic;
    freezeDeep(cyclic);
    expect(Object.isFrozen(cyclic)).toBe(true);
    expect(Object.isFrozen(shared)).toBe(true);
  });
});
