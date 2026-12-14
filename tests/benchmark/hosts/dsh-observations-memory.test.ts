import { describe, expect, it, vi } from "vitest";

// The mapper's memory section is fail-soft: an accessor/store failure must
// degrade only that section. Mock the store module before importing the mapper.
vi.mock("../../../src/memory/store.ts", () => ({
  MemoryStore: {
    open: () => {
      throw new Error("memory store unavailable");
    },
  },
}));

import { collectBenchmarkObservations } from "../../../src/benchmark/hosts/dsh-observations.ts";

describe("benchmark observation memory degradation", () => {
  it("reports memory unavailable instead of failing the whole observation", async () => {
    const observed = await collectBenchmarkObservations({
      context: { sessions: { list: () => [] } } as never,
      primarySessionId: "benchmark-primary",
      primaryRoleId: "coordinator",
      workspace: "/fixture/workspace",
      turns: { count: 1, completed: 1 },
      tools: { total: 0, errors: 0, byName: new Map() },
      skills: new Set(),
      references: new Set(),
    });
    expect(observed.memory).toEqual({ available: false, total: 0, byScope: {} });
    expect(observed.turns).toEqual({ count: 1, completed: 1 });
  });
});
