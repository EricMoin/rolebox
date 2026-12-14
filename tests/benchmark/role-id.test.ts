import { describe, expect, it } from "vitest";
import { BENCHMARK_ROLE_ID_PATTERN, isBenchmarkRoleId } from "../../src/benchmark/role-id.ts";

describe("benchmark role identifier rule", () => {
  it("accepts ordinary directory basenames used by the loader, snapshotter and record validator", () => {
    for (const id of ["a", "judge", "strict-judge", "team_2", "A1", "x".repeat(128)]) {
      expect(isBenchmarkRoleId(id), id).toBe(true);
      expect(BENCHMARK_ROLE_ID_PATTERN.test(id), id).toBe(true);
    }
  });

  it("rejects ids the real role loader would skip or that collide with subagent ids", () => {
    for (const id of [
      "", "-leading", "_leading", "has space", "has/slash", "has.dot", "has:colon",
      "bad--id", "trailing--", "x".repeat(129), "ümlaut", "角色", "a b",
    ]) {
      expect(isBenchmarkRoleId(id), id).toBe(false);
    }
  });

  it("reserves the subagent separator even inside an otherwise legal basename", () => {
    expect(isBenchmarkRoleId("worker--sub")).toBe(false);
    expect(isBenchmarkRoleId("worker-sub")).toBe(true);
  });
});
