import { describe, expect, it } from "vitest";

import {
  readQuorum,
  resolveJoinStrategy,
  type JoinConfig,
} from "../../src/graph/domain/join.ts";

describe("resolveJoinStrategy — defensive quorum normalization", () => {
  it("resolves all, any and a declared quorum", () => {
    expect(resolveJoinStrategy()).toBe("all");
    expect(resolveJoinStrategy({ strategy: "all" })).toBe("all");
    expect(resolveJoinStrategy({ strategy: "any" })).toBe("any");
    expect(resolveJoinStrategy({ strategy: "quorum", quorum: 2 })).toEqual({ quorum: 2 });
    expect(readQuorum(resolveJoinStrategy({ strategy: "quorum", quorum: 3 }))).toBe(3);
    expect(readQuorum("all")).toBeUndefined();
  });

  it("clamps every non-positive-safe-integer quorum (fraction, Infinity, zero, missing) to 1", () => {
    const malformed: readonly unknown[] = [
      { strategy: "quorum", quorum: 0 },
      { strategy: "quorum", quorum: -2 },
      { strategy: "quorum", quorum: 1.5 },
      { strategy: "quorum", quorum: Number.POSITIVE_INFINITY },
      { strategy: "quorum", quorum: Number.NaN },
      { strategy: "quorum", quorum: Number.MAX_SAFE_INTEGER + 1 },
      { strategy: "quorum" },
    ];
    for (const input of malformed) {
      expect(resolveJoinStrategy(input as JoinConfig)).toEqual({ quorum: 1 });
    }
  });
});
