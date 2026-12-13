import { describe, expectTypeOf, it } from "vitest";
import type { JoinConfig } from "../../src/graph/domain/join.ts";

/** Constraint check: instantiating with a non-assignable type is an error. */
type AssignableTo<To, From extends To> = From;

describe("type contract: JoinConfig quorum discriminant (C1/R3)", () => {
  it("accepts a quorum strategy that carries its required count", () => {
    const config = { strategy: "quorum", quorum: 2 } as const satisfies JoinConfig;
    expectTypeOf<typeof config>().toEqualTypeOf<{
      readonly strategy: "quorum";
      readonly quorum: 2;
    }>();
    expectTypeOf<{ strategy: "quorum"; quorum: number }>().toExtend<JoinConfig>();
  });

  it("types the quorum branch as exactly { strategy, quorum }", () => {
    type QuorumBranch = Extract<JoinConfig, { strategy: "quorum" }>;
    expectTypeOf<QuorumBranch>().toEqualTypeOf<{
      strategy: "quorum";
      quorum: number;
    }>();
    expectTypeOf<QuorumBranch["quorum"]>().toEqualTypeOf<number>();
  });

  it("keeps the all/any branches count-free", () => {
    expectTypeOf<Extract<JoinConfig, { strategy: "all" }>>().toEqualTypeOf<{
      strategy: "all";
    }>();
    expectTypeOf<Extract<JoinConfig, { strategy: "any" }>>().toEqualTypeOf<{
      strategy: "any";
    }>();
  });

  it("fails to compile a quorum strategy with no count", () => {
    // TS2578 fires here if `{ strategy: "quorum" }` ever becomes assignable
    // again — i.e. if the required `quorum: number` is re-widened to optional.
    // @ts-expect-error a quorum strategy must carry its required-answer count
    type MissingCountPin = AssignableTo<JoinConfig, { strategy: "quorum" }>;
  });

  it("rejects a legacy optional-count declaration at the type level", () => {
    type LegacyQuorum = { strategy: "quorum"; quorum?: number };
    // @ts-expect-error an optional count is not assignable to the required count
    type LegacyPin = AssignableTo<JoinConfig, LegacyQuorum>;
  });
});
